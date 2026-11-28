/**
 * C5 duck then commit (docs/VOICE-UX.md L17): the shipped capture worklet's onset detector on the
 * recorded PCM fixtures (20 ms windows, floor learned during playback), and the duck controller.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadProcessor(root) {
  const source = fs.readFileSync(path.join(root, 'public/voice/capture-worklet.js'), 'utf8');
  const registered = {};
  const posted = [];
  class AudioWorkletProcessor {
    constructor() {
      this.port = { postMessage: (m) => posted.push(m), onmessage: null };
    }
  }
  vm.runInNewContext(source, { AudioWorkletProcessor, sampleRate: 16000, registerProcessor: (n, c) => (registered[n] = c), Float32Array, Int16Array, Math });
  const p = new registered['flomail-capture']();
  const say = (m) => p.port.onmessage({ data: m });
  return { p, posted, say };
}

/** Deterministic noise (LCG), `ms` long at `rms`. */
function noise(ms, rms, seed = 1) {
  const n = Math.round((ms / 1000) * 16000);
  const out = new Float32Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = ((x / 0x7fffffff) * 2 - 1) * rms * Math.sqrt(3);
  }
  return out;
}

function pcmFixture(root, name, gain = 1) {
  const buf = fs.readFileSync(path.join(root, 'scripts/voice/fixtures', name));
  const out = new Float32Array(buf.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = (buf.readInt16LE(i * 2) / 32768) * gain;
  return out;
}

function mix(a, b) {
  const out = new Float32Array(Math.max(a.length, b.length));
  for (let i = 0; i < out.length; i++) out[i] = (a[i] ?? 0) + (b[i] ?? 0);
  return out;
}

/** Feeds samples in 128-sample quanta; returns the onsets with their time (ms into `samples`). */
function feed(proc, samples) {
  const onsets = [];
  for (let at = 0; at < samples.length; at += 128) {
    const before = proc.posted.length;
    proc.p.process([[samples.subarray(at, at + 128)]]);
    for (const m of proc.posted.slice(before)) if (m.type === 'onset') onsets.push({ ...m, ms: ((at + 128) / 16000) * 1000 });
  }
  return onsets;
}

/** First 20 ms window of the fixture above `level` (ms). */
function speechStart(samples, level = 0.03) {
  for (let w = 0; w + 320 <= samples.length; w += 320) {
    let sum = 0;
    for (let i = w; i < w + 320; i++) sum += samples[i] * samples[i];
    if (Math.sqrt(sum / 320) > level) return (w / 16000) * 1000;
  }
  return null;
}

export async function run({ test, load, assert, root }) {
  const { DuckController, DUCK_RESTORE_MS } = await load('src/lib/voice/duck.ts');

  await test('onset: the user starting to talk over the agent is reported within 2 windows (≈ 40 ms) of speech energy', () => {
    const proc = loadProcessor(root);
    proc.say({ type: 'playback', value: true });
    feed(proc, noise(1000, 0.004));
    const speech = mix(pcmFixture(root, 'short16k.pcm'), noise(2300, 0.004, 7));
    const onsets = feed(proc, speech);
    const start = speechStart(speech);
    assert.ok(onsets.length >= 1, 'an onset');
    assert.ok(onsets[0].ms - start <= 60 && onsets[0].ms >= start, `onset ${Math.round(onsets[0].ms - start)} ms after speech energy`);
  });

  await test('onset: steady street-like noise (learned as the floor) and the echo residue do not trigger it; louder speech over it does', () => {
    const proc = loadProcessor(root);
    feed(proc, noise(2000, 0.02, 3)); // the room before the agent talks
    proc.say({ type: 'playback', value: true });
    assert.deepEqual(feed(proc, noise(3000, 0.022, 5)), [], 'noise at the floor');
    const onsets = feed(proc, mix(pcmFixture(root, 'stop16k.pcm', 1.0), noise(2400, 0.02, 9)));
    assert.ok(onsets.length >= 1, 'speech over the noise');
  });

  await test('onset: nothing while the agent is silent, nothing while muted; one per burst (refractory)', () => {
    const a = loadProcessor(root);
    assert.deepEqual(feed(a, pcmFixture(root, 'short16k.pcm')), [], 'no playback: no onset (an utterance is the recogniser\'s business)');
    const b = loadProcessor(root);
    b.say({ type: 'playback', value: true });
    b.say({ type: 'mute', value: true });
    assert.deepEqual(feed(b, pcmFixture(root, 'short16k.pcm')), []);
    const c = loadProcessor(root);
    c.say({ type: 'playback', value: true });
    const onsets = feed(c, pcmFixture(root, 'short16k.pcm'));
    assert.equal(onsets.length, 1, 'one onset for one short utterance');
  });

  await test('duck controller: onset while audible ducks; interim text keeps it down; nothing admitted for 1.5 s → restore; off without voice interrupt', () => {
    const d = new DuckController();
    assert.equal(d.onset(0, { audible: false, enabled: true }), null, 'agent silent: nothing to duck');
    assert.equal(d.onset(0, { audible: true, enabled: false }), null, '"Interrupt by voice" off');
    assert.equal(d.onset(100, { audible: true, enabled: true }), 'duck');
    assert.equal(d.onset(150, { audible: true, enabled: true }), null, 'already ducked');
    assert.equal(d.tick(100 + DUCK_RESTORE_MS - 1), null);
    d.interim(1000); // "yeah okay" keeps arriving
    assert.equal(d.tick(100 + DUCK_RESTORE_MS), null, 'extended while interim text arrives');
    assert.equal(d.tick(1000 + DUCK_RESTORE_MS), 'restore');
    assert.equal(d.active, false);
    d.onset(5000, { audible: true, enabled: true });
    assert.equal(d.settled(), 'restore', 'the barge-in stopped the audio');
    assert.equal(d.tick(9999), null);
  });
}
