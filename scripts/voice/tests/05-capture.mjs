/**
 * public/voice/capture-worklet.js — the file the browser loads — evaluated here with a
 * stand-in AudioWorklet scope: device-rate Float32 in, 16 kHz PCM16 frames of 80 ms + RMS out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import vm from 'node:vm';

/**
 * A stand-in browser for MicCapture (capture.ts): getUserMedia that resolves when the
 * test says so, tracks that record `stop()`, and just enough of the audio graph.
 */
function fakeBrowser() {
  const streams = [];
  const pending = [];
  const makeStream = () => {
    const track = {
      readyState: 'live',
      listeners: new Map(),
      addEventListener(type, fn) { this.listeners.set(type, fn); },
      removeEventListener(type) { this.listeners.delete(type); },
      stop() { this.readyState = 'ended'; },
    };
    const stream = { track, getTracks: () => [track], getAudioTracks: () => [track] };
    streams.push(stream);
    return stream;
  };
  const saved = { navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), AudioWorkletNode: globalThis.AudioWorkletNode, document: globalThis.document };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: { mediaDevices: { getUserMedia: () => new Promise((resolve) => pending.push(() => resolve(makeStream()))), addEventListener() {}, removeEventListener() {} } },
  });
  globalThis.AudioWorkletNode = class {
    constructor() { this.port = { postMessage() {}, onmessage: null }; }
    connect() {}
    disconnect() {}
  };
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  const ctx = {
    state: 'running',
    destination: {},
    resume: async () => {},
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    ctx,
    streams,
    settle,
    /** The browser hands over the stream of the oldest open getUserMedia call. */
    async grantMic() {
      await settle();
      pending.shift()();
      await settle();
    },
    restore() {
      if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator);
      globalThis.AudioWorkletNode = saved.AudioWorkletNode;
      globalThis.document = saved.document;
    },
  };
}

function loadProcessor(root, sampleRate) {
  const source = fs.readFileSync(path.join(root, 'public/voice/capture-worklet.js'), 'utf8');
  const registered = {};
  const posted = [];
  class AudioWorkletProcessor {
    constructor() {
      this.port = { postMessage: (message) => posted.push(message), onmessage: null };
    }
  }
  vm.runInNewContext(source, { AudioWorkletProcessor, sampleRate, registerProcessor: (name, cls) => (registered[name] = cls), Float32Array, Int16Array, Math });
  const processor = new registered['flomail-capture']();
  return { processor, posted };
}

/** Feeds `seconds` of a sine through the processor in 128-sample render quanta. */
function feedTone(processor, sampleRate, hz, seconds, amplitude = 0.5, channels = 1) {
  const total = Math.round(sampleRate * seconds);
  for (let at = 0; at < total; at += 128) {
    const block = new Float32Array(128);
    for (let i = 0; i < 128; i++) block[i] = amplitude * Math.sin((2 * Math.PI * hz * (at + i)) / sampleRate);
    processor.process([Array.from({ length: channels }, () => block)]);
  }
}

/** Amplitude of `hz` in PCM16 at 16 kHz (single-bin DFT), 0..1. */
function toneAmplitude(pcm, hz) {
  let re = 0;
  let im = 0;
  for (let i = 0; i < pcm.length; i++) {
    const phase = (2 * Math.PI * hz * i) / 16000;
    re += (pcm[i] / 32768) * Math.cos(phase);
    im += (pcm[i] / 32768) * Math.sin(phase);
  }
  return (2 * Math.hypot(re, im)) / pcm.length;
}

const joined = (posted) => Int16Array.from(posted.flatMap((m) => [...new Int16Array(m.pcm)]));

export async function run({ test, load, assert, root }) {
  for (const rate of [48000, 44100]) {
    await test(`capture worklet @ ${rate} Hz: 80 ms frames of 16 kHz PCM16 with an RMS level; a 1 kHz tone passes unchanged`, () => {
      const { processor, posted } = loadProcessor(root, rate);
      feedTone(processor, rate, 1000, 1.0);
      assert.ok(posted.length === 12 || posted.length === 13, `frames: ${posted.length}`); // 1 s ≈ 12.5 frames
      for (const m of posted) {
        assert.equal(m.type, 'frame');
        assert.equal(new Int16Array(m.pcm).length, 1280);
      }
      const steady = joined(posted.slice(2));
      const amplitude = toneAmplitude(steady, 1000);
      assert.ok(Math.abs(amplitude - 0.5) < 0.02, `1 kHz amplitude ${amplitude}`);
      assert.ok(Math.abs(posted.at(-1).rms - 0.5 / Math.SQRT2) < 0.01, `rms ${posted.at(-1).rms}`);
    });

    await test(`capture worklet @ ${rate} Hz: energy above 8 kHz is filtered out instead of aliasing into speech`, () => {
      const { processor, posted } = loadProcessor(root, rate);
      feedTone(processor, rate, 11000, 1.0); // would alias to 5 kHz without the low-pass
      const steady = joined(posted.slice(2));
      const alias = toneAmplitude(steady, 5000);
      assert.ok(alias < 0.005, `alias amplitude ${alias}`);
      assert.ok(posted.at(-1).rms < 0.01, `rms ${posted.at(-1).rms}`);
    });
  }

  await test('capture worklet: 16 kHz devices pass through; stereo is mixed down; mute sends silence but keeps frames flowing', () => {
    const native = loadProcessor(root, 16000);
    feedTone(native.processor, 16000, 440, 0.5);
    assert.ok(native.posted.length >= 6);
    assert.ok(Math.abs(toneAmplitude(joined(native.posted), 440) - 0.5) < 0.01);

    const stereo = loadProcessor(root, 48000);
    feedTone(stereo.processor, 48000, 1000, 0.5, 0.5, 2);
    assert.ok(Math.abs(toneAmplitude(joined(stereo.posted.slice(2)), 1000) - 0.5) < 0.02);

    const muted = loadProcessor(root, 48000);
    muted.processor.port.onmessage({ data: { type: 'mute', value: true } });
    feedTone(muted.processor, 48000, 1000, 0.5);
    assert.ok(muted.posted.length >= 6);
    assert.ok(muted.posted.every((m) => m.rms === 0 && new Int16Array(m.pcm).every((v) => v === 0)));
    muted.processor.port.onmessage({ data: { type: 'mute', value: false } });
    feedTone(muted.processor, 48000, 1000, 0.3);
    assert.ok(muted.posted.at(-1).rms > 0.3);
  });

  await test('capture worklet: no input (device gone) does not throw or post', () => {
    const { processor, posted } = loadProcessor(root, 48000);
    assert.equal(processor.process([[]]), true);
    assert.equal(processor.process([]), true);
    assert.equal(posted.length, 0);
  });

  // ── MicCapture (reviewer finding 11) ───────────────────────────────────────
  const capture = await load('src/lib/voice/capture.ts');

  await test('mic capture: paused while a device-change rebuild is opening the mic → the new stream is stopped, no track stays live', async () => {
    const browser = fakeBrowser();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const mic = new capture.MicCapture(browser.ctx, '/worklet.js');
      const errors = [];
      mic.onError((e) => errors.push(e));
      const starting = mic.start();
      await browser.grantMic();
      await starting;
      assert.equal(mic.active, true);
      assert.equal(capture.liveMicTracks(), 1);
      // The headset is unplugged: the track ends and the mic is reopened after a debounce…
      browser.streams[0].track.listeners.get('ended')();
      mock.timers.tick(400);
      await browser.settle();
      assert.equal(browser.streams[0].track.readyState, 'ended');
      // …and while the browser is still opening the new device, the user pauses.
      mic.stop();
      assert.equal(capture.liveMicTracks(), 0);
      await browser.grantMic(); // getUserMedia resolves AFTER stop()
      assert.equal(browser.streams.length, 2);
      assert.equal(browser.streams[1].track.readyState, 'ended', 'the late stream must be closed again');
      assert.equal(capture.liveMicTracks(), 0, 'the recording indicator must go out');
      assert.deepEqual(errors, []);
      assert.equal(mic.active, false);
    } finally {
      mock.timers.reset();
      browser.restore();
    }
  });

  await test('mic capture: stopped while the permission prompt is up → nothing stays open; the invariant check counts and closes leaks', async () => {
    const browser = fakeBrowser();
    try {
      const mic = new capture.MicCapture(browser.ctx, '/worklet.js');
      const starting = mic.start();
      await browser.settle();
      mic.stop(); // End tapped before the user answered the prompt
      await browser.grantMic();
      await starting;
      assert.equal(mic.active, false);
      assert.equal(browser.streams[0].track.readyState, 'ended');
      assert.equal(capture.liveMicTracks(), 0);

      // a normal session: one live track while it runs, none after stop()
      const again = new capture.MicCapture(browser.ctx, '/worklet.js');
      const opening = again.start();
      await browser.grantMic();
      await opening;
      assert.equal(capture.liveMicTracks(), 1);
      // the engine's last resort on pause / end if anything is still open
      assert.equal(capture.stopAllMicTracks(), 1);
      assert.equal(browser.streams[1].track.readyState, 'ended');
      assert.equal(capture.liveMicTracks(), 0);
      again.stop();
    } finally {
      browser.restore();
    }
  });
}
