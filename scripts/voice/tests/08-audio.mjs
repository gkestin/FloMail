/**
 * C1 audio primitives (docs/VOICE-UX.md L17–L20, §7.1, §8.2–8.3): master gain + duck, reserved
 * silence (ITEM_GAP), earcons scheduled in the playback graph, utterance breaks at ack / thread
 * changes, boundary callbacks from scheduled start + output latency + late bias, read audio never
 * counted as "heard", playbackRate pinned to 1, output interruptions.
 */
import { mock } from 'node:test';

/** A fake AudioContext: records the graph, sources and gain automation. */
function mockCtx({ outputLatency, baseLatency, sampleRate = 48000 } = {}) {
  const listeners = {};
  const sources = [];
  const node = (kind) => ({
    kind,
    connections: [],
    connect(n) { this.connections.push(n); },
    disconnect() {},
    gain: {
      value: 1,
      calls: [],
      cancelScheduledValues(t) { this.calls.push(['cancel', t]); },
      setValueAtTime(v, t) { this.calls.push(['set', v, t]); },
      linearRampToValueAtTime(v, t) { this.calls.push(['ramp', v, t]); },
      setTargetAtTime(v, t, tau) { this.calls.push(['target', v, t, tau]); },
    },
  });
  return {
    currentTime: 10,
    sampleRate,
    state: 'running',
    outputLatency,
    baseLatency,
    destination: node('destination'),
    createGain: () => node('gain'),
    createBuffer: (_channels, length, rate) => ({ length, rate, getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => {
      const s = { ...node('source'), buffer: null, playbackRate: { value: 1 }, onended: null, start(at) { this.at = at; }, stop() { this.stopped = true; } };
      sources.push(s);
      return s;
    },
    createMediaStreamDestination: () => ({ ...node('stream-dest'), stream: {} }),
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    removeEventListener() {},
    emit(type) { (listeners[type] ?? []).forEach((fn) => fn()); },
    sources,
  };
}

/** Scripted TTS (as in 03-speech): records utterances; the test delivers audio. */
function fakeTts() {
  const calls = [];
  const utterances = new Map();
  let current = null;
  return {
    provider: 'elevenlabs',
    ready: true,
    hasAlignment: false,
    calls,
    utterances,
    beginUtterance(id) { current = { id, texts: [], ended: false }; utterances.set(id, current); calls.push(['begin', id]); },
    speak(text) { current.texts.push(text); calls.push(['speak', text]); },
    checkpoint() {},
    endUtterance() { if (current) current.ended = true; calls.push(['end']); current = null; },
    cancel() { calls.push(['cancel']); current = null; },
    close() {},
    connect: async () => {},
    on: () => () => {},
  };
}

const sec = (pcmSamples, rate) => pcmSamples / rate;

export async function run({ test, load, assert }) {
  const { PcmPlayback, PlaybackLedger, JITTER_LEAD_S, BOUNDARY_BIAS_MS, DUCK_LEVEL, DUCK_TAU_S } = await load('src/lib/voice/playback.ts');
  const { SpeechQueue, ITEM_GAP_MS, SKIP_GAP_MS } = await load('src/lib/voice/speech-queue.ts');
  const { renderEarcon, earconDurationMs, EARCON_NAMES, EARCON_MAX_MS } = await load('src/lib/voice/earcons.ts');

  /** Queue + real PcmPlayback on a fake context; the engine's wiring in miniature. */
  function rig({ latencyMs = 0 } = {}) {
    const ctx = mockCtx({ outputLatency: latencyMs / 1000 });
    const playback = new PcmPlayback(ctx, { elementRoute: false, fallbackLatencyMs: latencyMs });
    const tts = fakeTts();
    const state = { now: 0 };
    const cues = [];
    const queue = new SpeechQueue({
      tts: () => tts,
      playedMs: (id) => playback.playedMs(id),
      now: () => state.now,
      cue: (cue) => {
        cues.push(cue);
        playback.cue(`cue:${cue.id}`, { earcon: cue.earcon, gapMs: cue.gapMs });
      },
    });
    /** Vendor audio for utterance `id`: `ms` of PCM arrives now. */
    const audio = (id, ms) => {
      playback.enqueue(id, new Int16Array(Math.round((24000 * ms) / 1000)).fill(1000), 24000);
      queue.onAudio({ pcm: new Int16Array(0), sampleRate: 24000, utteranceId: id }, ms);
    };
    const done = (id) => queue.onUtteranceDone(id);
    const speechSources = () => ctx.sources.filter((s) => s.connections[0]?.kind === 'gain' && s.connections[0] !== playback.earconBus);
    return { ctx, playback, tts, state, queue, cues, audio, done, speechSources };
  }

  await test('earcons: every one ≤ 250 ms, peak-normalized, deterministic, all distinct', () => {
    const seen = new Set();
    for (const name of EARCON_NAMES) {
      const pcm = renderEarcon(name, 48000);
      assert.ok(earconDurationMs(name) <= EARCON_MAX_MS, `${name} is ${earconDurationMs(name)} ms`);
      assert.ok(pcm.length <= (48000 * EARCON_MAX_MS) / 1000 + 1);
      const peak = pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      assert.ok(Math.abs(peak - 1) < 1e-6, `${name} peak ${peak}`);
      assert.ok(Math.abs(pcm[0]) < 0.05 && Math.abs(pcm[pcm.length - 1]) < 0.05, `${name} starts and ends near zero (no click)`);
      assert.deepEqual([...renderEarcon(name, 48000).slice(0, 64)], [...pcm.slice(0, 64)]);
      seen.add(pcm.slice(0, 2000).join(','));
    }
    assert.equal(seen.size, EARCON_NAMES.length);
  });

  await test('ledger: a track may ask for silence before its first sample — measured from the end of what is scheduled, even when that is in the past', () => {
    const p = new PlaybackLedger();
    const s1 = p.schedule('ack', 200, 10, { cue: true });
    p.gapBefore('intro', ITEM_GAP_MS);
    // the intro's audio arrives while the ack still plays …
    const s2 = p.schedule('intro', 1000, 10.1);
    assert.ok(Math.abs(s2 - (s1 + 0.2 + 0.45)) < 1e-9);
    // … or long after: it still starts at least ITEM_GAP after the ack, and never before now + lead
    const q = new PlaybackLedger();
    const a = q.schedule('ack', 200, 10, { cue: true });
    q.gapBefore('intro', ITEM_GAP_MS);
    assert.ok(Math.abs(q.schedule('intro', 500, a + 0.3) - (a + 0.2 + 0.45)) < 1e-9);
    const r = new PlaybackLedger();
    const b = r.schedule('ack', 200, 10, { cue: true });
    r.gapBefore('intro', ITEM_GAP_MS);
    assert.ok(Math.abs(r.schedule('intro', 500, b + 3) - (b + 3 + JITTER_LEAD_S)) < 1e-9);
    // only the FIRST sample waits: later chunks of the same track go back to back
    assert.ok(Math.abs(p.schedule('intro', 300, 10.2) - (s2 + 1)) < 1e-9);
  });

  await test('ledger: a zero-length mark holds a place (after its gap); earcons and marks do not make the agent "audible"', () => {
    const p = new PlaybackLedger();
    const e = p.schedule('earcon', 200, 5, { cue: true });
    assert.equal(p.isPlaying(e + 0.1), false, 'an earcon alone is not speech');
    p.gapBefore('m', 300);
    const m = p.mark('m', 5.05);
    assert.ok(Math.abs(m - (e + 0.2 + 0.3)) < 1e-9);
    const s = p.schedule('u', 400, 5.06);
    assert.ok(Math.abs(s - m) < 1e-9, 'speech after a mark starts at the mark');
    assert.equal(p.isPlaying(s + 0.1), true);
    assert.equal(p.firstStart('u'), s);
  });

  await test('archive: earcon at the ack\'s start, then ≥ 450 ms of silence, then the next intro — one utterance each, never one TTS utterance', () => {
    const r = rig();
    r.queue.beginTurn();
    r.queue.pushSpeak('ack', '', { kind: 'ack', threadId: 'A', earcon: 'done' });
    r.queue.pushSpeak('intro', 'From Maya Chen — the Thursday section moves to SC 304.', { kind: 'intro', threadId: 'B' });
    r.queue.endTurn();
    assert.deepEqual(r.cues.map((c) => [c.key, c.earcon ?? null, c.gapMs]), [['ack', 'done', 0], ['intro', null, ITEM_GAP_MS]]);
    const earcon = r.ctx.sources.find((s) => s.connections[0] === r.playback.earconBus);
    assert.ok(earcon, 'the earcon is a source in the playback graph (earcon bus → master), not ctx.destination');
    assert.equal(r.playback.firstStart('cue:c1'), earcon.at);
    const earconEnd = earcon.at + sec(earcon.buffer.length, 48000);
    // the vendor answers the intro 300 ms later
    r.ctx.currentTime = 10.3;
    r.audio('u1', 2400);
    const intro = r.speechSources()[0];
    assert.ok(intro.at - earconEnd >= ITEM_GAP_MS / 1000 - 1e-9, `silence ${Math.round((intro.at - earconEnd) * 1000)} ms`);
    assert.ok(intro.at - earconEnd >= 0.35, 'acceptance: ≥ 350 ms of silence between ack and intro');
    assert.deepEqual(r.tts.calls.filter((c) => c[0] === 'begin').length, 1, 'only the intro needs a voice');
  });

  await test('ack with words (audio-only): earcon first, the ack after it, then the gap; ack and intro are separate TTS utterances', () => {
    const r = rig();
    r.queue.beginTurn();
    r.queue.pushSpeak('ack', 'Archived.', { kind: 'ack', threadId: 'A', earcon: 'done' });
    r.queue.pushSpeak('intro', 'Next, from Maya Chen — lab schedule.', { kind: 'intro', threadId: 'B' });
    r.queue.endTurn();
    // the intro's cue waits until the ack utterance's audio has arrived (so the gap lands after it)
    assert.deepEqual(r.tts.calls.map((c) => c[0]), ['begin', 'speak', 'end']);
    assert.equal(r.cues.length, 1);
    r.ctx.currentTime = 10.25;
    r.audio('u1', 600);
    r.done('u1');
    r.queue.tick();
    assert.deepEqual(r.tts.calls.map((c) => c[0]), ['begin', 'speak', 'end', 'begin', 'speak', 'end'], 'two utterances');
    assert.deepEqual(r.cues.map((c) => c.gapMs), [0, ITEM_GAP_MS]);
    const earcon = r.ctx.sources.find((s) => s.connections[0] === r.playback.earconBus);
    const [ack] = r.speechSources();
    assert.ok(ack.at >= earcon.at + sec(earcon.buffer.length, 48000) - 1e-9, 'the word follows the earcon, never on top of it');
    r.ctx.currentTime = 10.6;
    r.audio('u2', 1500);
    const [, intro] = r.speechSources();
    assert.ok(intro.at - (ack.at + 0.6) >= ITEM_GAP_MS / 1000 - 1e-9);
  });

  await test('m10: no voice connected (idle-closed socket reopening): the ack\'s earcon and card change go out at once; its words wait for the voice', () => {
    const r = rig();
    r.tts.ready = false;
    r.queue.beginTurn();
    r.queue.pushSpeak('ack', 'Archived.', { kind: 'ack', threadId: 'A', earcon: 'done' });
    r.queue.pushSpeak('intro', 'Next, from Maya Chen — lab schedule.', { kind: 'intro', threadId: 'B' });
    r.queue.endTurn();
    assert.deepEqual(r.cues.map((c) => [c.key, c.earcon ?? null]), [['ack', 'done']], 'the head cue went out without a voice');
    assert.ok(r.ctx.sources.some((s) => s.connections[0] === r.playback.earconBus), 'the earcon is scheduled now');
    assert.deepEqual(r.tts.calls, [], 'no words without a voice');
    r.queue.tick();
    assert.equal(r.cues.length, 1, 'the intro cue waits behind the ack words');
    // the voice is back: the ack words, then (after their audio) the intro's gap and words
    r.tts.ready = true;
    r.queue.tick();
    assert.deepEqual(r.tts.calls.map((c) => c[0]), ['begin', 'speak', 'end']);
    assert.equal(r.cues.length, 1, 'the ack cue is not sent twice');
    r.ctx.currentTime = 10.25;
    r.audio('u1', 600);
    r.done('u1');
    r.queue.tick();
    assert.deepEqual(r.cues.map((c) => c.key), ['ack', 'intro']);
  });

  await test('skip: a change of email without an ack breaks the utterance with 300 ms of silence; same email, no break', () => {
    const r = rig();
    r.queue.beginTurn();
    r.queue.pushSpeak('i1', 'From Parth — office hours.', { kind: 'intro', threadId: 'A' });
    r.queue.pushSpeak('n1', 'He asked twice.', { kind: 'canned', threadId: 'A' });
    r.queue.pushSpeak('i2', 'From Maya — lab schedule.', { kind: 'intro', threadId: 'B' });
    r.queue.endTurn();
    assert.deepEqual(r.cues, [], 'the cue waits for the first email\'s audio');
    r.audio('u1', 2000);
    r.done('u1');
    r.queue.tick();
    assert.deepEqual(r.cues.map((c) => [c.key, c.gapMs]), [['i2', SKIP_GAP_MS]]);
    assert.deepEqual(r.tts.calls.filter((c) => c[0] !== 'speak').map((c) => c[0]), ['begin', 'end', 'begin', 'end']);
    r.ctx.currentTime = 10.2;
    r.audio('u2', 900);
    const [first, second] = r.speechSources();
    assert.ok(second.at - (first.at + 2) >= SKIP_GAP_MS / 1000 - 1e-9);
    // unattributed model text inherits the email before it (no break)
    const q = rig();
    q.queue.beginTurn();
    q.queue.pushSpeak('i1', 'From Parth.', { kind: 'intro', threadId: 'A' });
    q.queue.pushFinal('m1', 'He wants Tuesday.', { kind: 'model' });
    q.queue.endTurn();
    assert.equal(q.cues.length, 0);
  });

  await test('boundary callbacks fire from the scheduled start + output latency + 40 ms late bias (never early)', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const ctx = mockCtx({ outputLatency: 0.02, baseLatency: 0.005 });
      const playback = new PcmPlayback(ctx, { elementRoute: false });
      assert.equal(Math.round(playback.latencyMs()), 25);
      const fired = [];
      playback.at(10.5, (cut) => fired.push(cut));
      mock.timers.tick(500 + 25 + BOUNDARY_BIAS_MS - 1);
      assert.deepEqual(fired, [], 'not before the audio is heard');
      mock.timers.tick(1);
      assert.deepEqual(fired, [false]);
      // a track start is announced the same way
      const starts = [];
      playback.onTrackStart((s) => starts.push(s));
      const at = playback.cue('cue:x', { earcon: 'done' });
      assert.equal(at, 10 + JITTER_LEAD_S);
      mock.timers.tick(JITTER_LEAD_S * 1000 + 25 + BOUNDARY_BIAS_MS - 2);
      assert.deepEqual(starts, []);
      mock.timers.tick(3);
      assert.deepEqual(starts.map((s) => [s.trackId, s.cut]), [['cue:x', false]]);
      // no outputLatency (Safari) → the platform constant
      const ctx2 = mockCtx();
      assert.equal(new PcmPlayback(ctx2, { elementRoute: false, fallbackLatencyMs: 77 }).latencyMs(), 77);
      // stop(): what was waiting to be heard is delivered at once, flagged cut
      const p3 = new PcmPlayback(mockCtx(), { elementRoute: false, fallbackLatencyMs: 0 });
      const got = [];
      p3.at(12, (cut) => got.push(cut));
      p3.stop();
      assert.deepEqual(got, [true]);
      mock.timers.tick(5000);
      assert.deepEqual(got, [true], 'once');
    } finally {
      mock.timers.reset();
    }
  });

  await test('the <audio> route ignores the context latency (its pipeline is not in it) and uses the platform constant', () => {
    const saved = globalThis.Audio;
    globalThis.Audio = class { constructor() { this.paused = true; this.l = {}; } setAttribute() {} play() { return Promise.resolve(); } addEventListener(t, f) { (this.l[t] ??= []).push(f); } removeEventListener() {} };
    try {
      const ctx = mockCtx({ outputLatency: 0.01 });
      const playback = new PcmPlayback(ctx, { elementRoute: true, fallbackLatencyMs: 120 });
      assert.equal(playback.latencyMs(), 120);
      const why = [];
      playback.onInterrupted((w) => why.push(w));
      // the element iOS pauses on a route change / call, and Safari's 'interrupted' context
      playback.element.l.pause.forEach((f) => f());
      ctx.state = 'interrupted';
      ctx.emit('statechange');
      assert.deepEqual(why, ['element_paused', 'context_interrupted']);
    } finally {
      globalThis.Audio = saved;
    }
  });

  await test('master gain: speech and earcons both go through it; duck to 25 % with setTargetAtTime (≤ 150 ms), restore', () => {
    const r = rig();
    const master = r.playback.master;
    assert.ok(r.playback.earconBus.connections.includes(master));
    r.audio('u9', 400);
    const gain = r.speechSources()[0].connections[0];
    assert.ok(gain.connections.includes(master), 'per-utterance gain → master');
    assert.ok(!gain.connections.includes(r.ctx.destination));
    r.playback.duck();
    const target = master.gain.calls.find((c) => c[0] === 'target');
    assert.deepEqual([target[1], target[3]], [DUCK_LEVEL, DUCK_TAU_S]);
    assert.ok(3 * DUCK_TAU_S <= 0.15, '95 % of the way within 150 ms');
    assert.equal(r.playback.isDucked, true);
    r.playback.restore();
    assert.equal(master.gain.calls.filter((c) => c[0] === 'target').at(-1)[1], 1);
    assert.equal(r.playback.isDucked, false);
  });

  await test('playbackRate is pinned to 1 on every source (speed is the vendor\'s)', () => {
    const r = rig();
    r.audio('u1', 500);
    r.playback.cue('cue:z', { earcon: 'sent' });
    assert.ok(r.ctx.sources.length >= 2);
    for (const s of r.ctx.sources) assert.equal(s.playbackRate.value, 1);
    assert.equal(typeof r.playback.setRate, 'undefined');
  });

  await test('interruption: read-aloud is never what the agent "said" — no spokenText, no cut (pendingInterrupted stays empty)', () => {
    const r = rig();
    r.queue.beginTurn();
    r.queue.pushSpeak('p0', 'Hi all, a few updates before the last stretch of the term.', { kind: 'email', threadId: 'B' });
    r.queue.endTurn();
    r.audio('u1', 4000);
    r.ctx.currentTime = 11.5;
    r.queue.tick();
    const result = r.queue.interrupt();
    assert.equal(result.spokenText, '');
    assert.equal(result.cut, false);
    assert.equal(result.readCut, true);
    assert.deepEqual(result.cancelled, ['u1']);
    // the agent's own words in the same turn still count
    const q = rig();
    q.queue.beginTurn();
    q.queue.pushSpeak('a1', 'Here it is.', { kind: 'canned', threadId: 'B' });
    q.queue.pushSpeak('p0', 'Hi all, a few updates.', { kind: 'email', threadId: 'B' });
    q.queue.endTurn();
    assert.equal(q.queue.interrupt().cut, true, 'the canned line was cut before it played');
  });

  await test('heard position is corrected for output latency (captions never lead the ear)', () => {
    const r = rig({ latencyMs: 100 });
    r.audio('u1', 1000);
    const start = r.speechSources()[0].at;
    r.ctx.currentTime = start + 0.3;
    assert.ok(Math.abs(r.playback.playedMs('u1') - 200) < 1e-6);
  });
}
