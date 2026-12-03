/**
 * STT/TTS adapters against the exact wire shapes recorded in docs/VOICE-V3.md and the
 * probe scripts (scripts/voice/probe-*.mjs): URLs, client messages, server messages.
 */
import { mock } from 'node:test';

class FakeSocket {
  static all = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.binaryType = 'blob';
    this.sent = [];
    FakeSocket.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  message(data) {
    this.onmessage?.({ data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data) });
  }
  serverClose(code, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  send(data) {
    this.sent.push(data);
  }
  close(code) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: '' });
  }
  json() {
    return this.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d));
  }
}
const factory = (url, protocols) => new FakeSocket(url, protocols);
const last = () => FakeSocket.all.at(-1);
const collect = (adapter, types) => {
  const events = [];
  for (const type of types) adapter.on(type, (payload) => events.push([type, payload]));
  return events;
};
const frame = (fill = 1000) => new Int16Array(1280).fill(fill);
const b64pcm = (samples, value = 500) => Buffer.from(new Int16Array(samples).fill(value).buffer).toString('base64');

export async function run({ test, load, assert }) {
  const flux = await load('src/lib/voice/stt/deepgram-flux.ts');
  const scribe = await load('src/lib/voice/stt/elevenlabs-scribe.ts');
  const webStt = await load('src/lib/voice/stt/webspeech.ts');
  const eleven = await load('src/lib/voice/tts/elevenlabs-ws.ts');
  const aura = await load('src/lib/voice/tts/deepgram-aura.ts');
  const webTts = await load('src/lib/voice/tts/webspeech.ts');
  const pcm = await load('src/lib/voice/pcm.ts');

  const fluxGrant = { provider: 'deepgram-flux', token: 'jwt.abc', expiresAt: 0, url: 'wss://api.deepgram.com/v2/listen', model: 'flux-general-en', eotThreshold: 0.6, eotTimeoutMs: 3000, keyterms: ['Parth Nikumbh', 'FloMail'] };
  const scribeGrant = { provider: 'elevenlabs-scribe', token: 'sutkn_x', expiresAt: 0, url: 'wss://api.elevenlabs.io/v1/speech-to-text/realtime', model: 'scribe_v3_live', vadSilenceSecs: 0.6, keyterms: ['Parth Nikumbh', 'FloMail'] };
  const elevenGrant = { provider: 'elevenlabs', token: 'sutkn_t', expiresAt: 0, url: 'wss://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM/multi-stream-input', model: 'eleven_flash_v2_5', voiceId: '21m00Tcm4TlvDq8ikWAM', sampleRate: 24000, speed: 1.1 };
  const auraGrant = { provider: 'deepgram-aura', token: 'jwt.tts', expiresAt: 0, url: 'wss://api.deepgram.com/v1/speak', model: 'aura-2-thalia-en', sampleRate: 24000 };

  // ── Deepgram Flux ─────────────────────────────────────────────────────────
  await test('Flux: URL, bearer subprotocol, binary PCM frames (audio captured while connecting is not lost)', async () => {
    assert.equal(
      flux.buildFluxUrl(fluxGrant),
      'wss://api.deepgram.com/v2/listen?model=flux-general-en&encoding=linear16&sample_rate=16000&eot_threshold=0.6&eot_timeout_ms=3000&keyterm=Parth+Nikumbh&keyterm=FloMail',
    );
    const stt = new flux.DeepgramFluxStt(factory);
    const connecting = stt.connect(fluxGrant);
    const ws = last();
    assert.deepEqual(ws.protocols, ['bearer', 'jwt.abc']);
    assert.equal(ws.binaryType, 'arraybuffer');
    stt.sendAudio(frame(7));
    ws.open();
    await connecting;
    stt.sendAudio(frame(9));
    assert.equal(ws.sent.length, 2);
    assert.ok(ws.sent[0] instanceof ArrayBuffer);
    assert.equal(ws.sent[0].byteLength, 2560);
    assert.equal(new Int16Array(ws.sent[0])[0], 7);
    assert.equal(new Int16Array(ws.sent[1])[0], 9);
    stt.close();
    assert.deepEqual(ws.json(), [{ type: 'CloseStream' }]);
  });

  await test('Flux: TurnInfo events → speechStart / interim / endOfTurn; empty Updates ignored; first letter capitalized', async () => {
    const stt = new flux.DeepgramFluxStt(factory);
    const events = collect(stt, ['open', 'speechStart', 'interim', 'endOfTurn', 'hint', 'error', 'close']);
    const connecting = stt.connect(fluxGrant);
    const ws = last();
    ws.open();
    await connecting;
    const info = (event, transcript, extra = {}) => ws.message({ type: 'TurnInfo', event, turn_index: 0, audio_window_start: 0, audio_window_end: 1.2, transcript, words: [], end_of_turn_confidence: 0.1, sequence_id: 3, ...extra });
    ws.message({ type: 'Connected', request_id: 'r', sequence_id: 0 });
    info('Update', '');
    info('StartOfTurn', 'archive');
    info('Update', 'archive it');
    info('EagerEndOfTurn', 'archive it');
    info('TurnResumed', 'archive it');
    info('EndOfTurn', 'archive it.', { end_of_turn_confidence: 0.64, trigger: 'model' });
    assert.deepEqual(events, [
      ['open', undefined],
      ['speechStart', undefined],
      ['interim', { text: 'Archive', turnProbability: 0.1 }],
      ['interim', { text: 'Archive it', turnProbability: 0.1 }],
      ['hint', { kind: 'eager_end' }],
      ['hint', { kind: 'resumed' }],
      ['endOfTurn', { text: 'Archive it.', reason: 'model', turnProbability: 0.64 }],
    ]);
  });

  await test('Flux: refused connection rejects as unavailable; policy close mid-session is reported', async () => {
    const a = new flux.DeepgramFluxStt(factory);
    const connecting = a.connect(fluxGrant);
    last().serverClose(1006);
    await assert.rejects(connecting, (e) => e.kind === 'unavailable');

    const b = new flux.DeepgramFluxStt(factory);
    const events = collect(b, ['error', 'close']);
    const ok = b.connect(fluxGrant);
    last().open();
    await ok;
    last().serverClose(1008, 'policy');
    assert.equal(events[0][0], 'error');
    assert.equal(events[0][1].kind, 'unavailable');
    assert.deepEqual(events[1], ['close', { code: 1008, reason: 'policy', expected: false }]);
  });

  // ── ElevenLabs Scribe ─────────────────────────────────────────────────────
  await test('Scribe: URL, JSON+base64 chunks (two 80 ms frames per message), ready on session_started', async () => {
    assert.equal(
      scribe.buildScribeUrl(scribeGrant),
      'wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&token=sutkn_x&audio_format=pcm_16000&commit_strategy=vad&vad_silence_threshold_secs=0.6&language_code=en&keyterms=Parth+Nikumbh&keyterms=FloMail',
    );
    const stt = new scribe.ElevenLabsScribeStt(factory);
    let ready = false;
    const connecting = stt.connect(scribeGrant).then(() => (ready = true));
    const ws = last();
    ws.open();
    await Promise.resolve();
    assert.equal(ready, false);
    stt.sendAudio(frame(11));
    ws.message({ message_type: 'session_started', session_id: 's', config: {} });
    await connecting;
    stt.sendAudio(frame(12));
    const sent = ws.json();
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(sent[0]), ['message_type', 'audio_base_64', 'commit', 'sample_rate']);
    assert.equal(sent[0].message_type, 'input_audio_chunk');
    assert.equal(sent[0].commit, false);
    assert.equal(sent[0].sample_rate, 16000);
    const audio = pcm.base64ToInt16(sent[0].audio_base_64);
    assert.equal(audio.length, 2560);
    assert.equal(audio[0], 11);
    assert.equal(audio[1280], 12);
    stt.forceEndOfTurn();
    assert.equal(ws.json().at(-1).commit, true);
  });

  await test('Scribe: partials (revised, with turn_probability) and commits; error message types', async () => {
    const stt = new scribe.ElevenLabsScribeStt(factory);
    const events = collect(stt, ['speechStart', 'interim', 'endOfTurn', 'error']);
    const connecting = stt.connect(scribeGrant);
    const ws = last();
    ws.open();
    ws.message({ message_type: 'session_started' });
    await connecting;
    ws.message({ message_type: 'partial_transcript', text: '', turn_probability: 0.01 });
    ws.message({ message_type: 'partial_transcript', text: 'All right.', turn_probability: 0.2 });
    ws.message({ message_type: 'partial_transcript', text: 'archive it.', turn_probability: 0.72 });
    ws.message({ message_type: 'committed_transcript', text: 'Archive it.' });
    ws.message({ message_type: 'input_error', error: 'bad chunk' });
    ws.message({ message_type: 'quota_exceeded', error: 'quota exceeded' });
    assert.deepEqual(events, [
      ['speechStart', undefined],
      ['interim', { text: 'All right.', turnProbability: 0.2 }],
      ['interim', { text: 'Archive it.', turnProbability: 0.72 }],
      ['endOfTurn', { text: 'Archive it.', reason: 'commit', turnProbability: 0.72 }],
      ['error', { kind: 'transient', message: 'bad chunk' }],
      ['error', { kind: 'unavailable', message: 'quota exceeded' }],
    ]);
    const refused = new scribe.ElevenLabsScribeStt(factory);
    const failing = refused.connect(scribeGrant);
    last().open();
    last().message({ message_type: 'auth_error', error: 'invalid token' });
    await assert.rejects(failing, (e) => e.kind === 'unavailable');
  });

  // ── Web Speech STT ────────────────────────────────────────────────────────
  await test('Web Speech STT: interim + final results, restart on end, half-duplex pause', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const rec = { starts: 0, aborts: 0, start() { this.starts += 1; this.onstart?.(); }, stop() {}, abort() { this.aborts += 1; this.onend?.(); } };
      const stt = new webStt.WebSpeechStt(() => rec);
      const events = collect(stt, ['speechStart', 'interim', 'endOfTurn']);
      await stt.connect({ provider: 'webspeech', lang: 'en-US' });
      assert.equal(rec.continuous && rec.interimResults, true);
      rec.onresult({ resultIndex: 0, results: { length: 1, 0: { isFinal: false, 0: { transcript: 'archive' } } } });
      rec.onresult({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, 0: { transcript: 'archive it' } } } });
      assert.deepEqual(events, [['speechStart', undefined], ['interim', { text: 'Archive' }], ['endOfTurn', { text: 'Archive it', reason: 'final' }]]);
      rec.onend(); // Chrome stops after silence
      mock.timers.tick(200);
      assert.equal(rec.starts, 2);
      stt.setListening(false); // the agent speaks
      assert.equal(rec.aborts, 1);
      mock.timers.tick(500);
      assert.equal(rec.starts, 2);
      stt.setListening(true);
      mock.timers.tick(200);
      assert.equal(rec.starts, 3);
    } finally {
      mock.timers.reset();
    }
  });

  // ── ElevenLabs TTS ────────────────────────────────────────────────────────
  await test('ElevenLabs TTS: multi-stream URL; voice settings on the first message; whole sentences; flush at the end', async () => {
    assert.equal(
      eleven.buildElevenLabsTtsUrl(elevenGrant),
      'wss://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM/multi-stream-input?model_id=eleven_flash_v2_5&output_format=pcm_24000&sync_alignment=true&auto_mode=true&inactivity_timeout=180&single_use_token=sutkn_t',
    );
    const tts = new eleven.ElevenLabsTts(factory);
    const connecting = tts.connect(elevenGrant);
    const ws = last();
    assert.equal(tts.ready, false);
    ws.open();
    await connecting;
    assert.equal(tts.ready, true);
    tts.beginUtterance('u1');
    tts.speak('Archived.');
    tts.speak('Next up is Parth.');
    tts.endUtterance();
    assert.deepEqual(ws.json(), [
      { text: ' ', context_id: 'u1', voice_settings: { stability: 0.5, similarity_boost: 0.8, speed: 1.1 } },
      { text: 'Archived. ', context_id: 'u1' },
      { text: 'Next up is Parth. ', context_id: 'u1' },
      { context_id: 'u1', flush: true },
    ]);
  });

  await test('ElevenLabs TTS: camelCase chunks with per-chunk alignment → utterance-relative times; snake_case tolerated; done when all text is aligned', async () => {
    const tts = new eleven.ElevenLabsTts(factory);
    const events = collect(tts, ['audio', 'utteranceDone']);
    const connecting = tts.connect(elevenGrant);
    const ws = last();
    ws.open();
    await connecting;
    tts.beginUtterance('u1');
    tts.speak('Hi yo');
    ws.message({ audio: b64pcm(480), isFinal: null, alignment: { chars: ['H', 'i', ' '], charStartTimesMs: [0, 8, 16], charDurationsMs: [8, 8, 4] }, normalizedAlignment: { chars: ['H', 'i', ' '], charStartTimesMs: [0, 8, 16], charDurationsMs: [8, 8, 4] }, contextId: 'u1' });
    ws.message({ audio: b64pcm(240), is_final: null, alignment: { chars: ['y', 'o'], char_start_times_ms: [20, 25], char_durations_ms: [5, 5] }, context_id: 'u1' }); // cumulative per context, as the real API sends
    assert.equal(events.length, 2);
    const [first, second] = events.map((e) => e[1]);
    assert.equal(first.utteranceId, 'u1');
    assert.equal(first.sampleRate, 24000);
    assert.equal(first.pcm.length, 480);
    assert.deepEqual(first.alignment, { chars: ['H', 'i', ' '], startMs: [0, 8, 16], durMs: [8, 8, 4] });
    assert.deepEqual(second.alignment, { chars: ['y', 'o'], startMs: [20, 25], durMs: [5, 5] }); // passed through untouched
    tts.endUtterance(); // everything we sent has been aligned → done now, context closed
    assert.deepEqual(events.at(-1), ['utteranceDone', 'u1']);
    assert.deepEqual(ws.json().slice(-2), [{ context_id: 'u1', flush: true }, { context_id: 'u1', close_context: true }]);
  });

  await test('ElevenLabs TTS: cancel closes the context and drops audio that still arrives; isFinal ends an utterance', async () => {
    const tts = new eleven.ElevenLabsTts(factory);
    const events = collect(tts, ['audio', 'utteranceDone']);
    const connecting = tts.connect(elevenGrant);
    const ws = last();
    ws.open();
    await connecting;
    tts.beginUtterance('u1');
    tts.speak('A long sentence that will be interrupted.');
    tts.cancel();
    assert.deepEqual(ws.json().at(-1), { context_id: 'u1', close_context: true });
    ws.message({ audio: b64pcm(480), isFinal: null, contextId: 'u1' });
    assert.deepEqual(events, [['utteranceDone', 'u1']]);
    tts.beginUtterance('u2');
    tts.speak('After.');
    ws.message({ audio: b64pcm(480), isFinal: null, contextId: 'u2' });
    ws.message({ audio: null, isFinal: true, contextId: 'u2' });
    assert.deepEqual(events.slice(1).map((e) => e[0]), ['audio', 'utteranceDone']);
  });

  await test('ElevenLabs TTS: payment_required / quota_exceeded / close 1008 mean "unavailable"', async () => {
    for (const payload of [{ error: 'payment_required', code: 1008 }, { error: 'quota_exceeded', message: 'Quota exceeded' }]) {
      const tts = new eleven.ElevenLabsTts(factory);
      const events = collect(tts, ['error']);
      const connecting = tts.connect(elevenGrant);
      last().open();
      await connecting;
      last().message(payload);
      assert.equal(events[0][1].kind, 'unavailable', JSON.stringify(payload));
    }
    const tts = new eleven.ElevenLabsTts(factory);
    const events = collect(tts, ['error', 'close']);
    const connecting = tts.connect(elevenGrant);
    last().open();
    await connecting;
    last().serverClose(1008, 'payment_required');
    assert.deepEqual(events.map((e) => [e[0], e[1].kind ?? e[1].expected]), [['error', 'unavailable'], ['close', false]]);
    const refused = new eleven.ElevenLabsTts(factory);
    const failing = refused.connect(elevenGrant);
    last().serverClose(1008, 'payment_required');
    await assert.rejects(failing, (e) => e.kind === 'unavailable');
  });

  // Reviewer finding 4: a dying socket must not report its unfinished utterance as "done" before it reports the loss.
  await test('ElevenLabs TTS: socket lost mid-utterance → close (unexpected), and NO utteranceDone for what it never finished', async () => {
    const tts = new eleven.ElevenLabsTts(factory);
    const events = collect(tts, ['utteranceDone', 'close', 'error']);
    const connecting = tts.connect(elevenGrant);
    const ws = last();
    ws.open();
    await connecting;
    tts.beginUtterance('u1');
    tts.speak('First sentence here.');
    tts.speak('Second sentence here.');
    ws.message({ audio: b64pcm(2400), contextId: 'u1', alignment: { chars: [...'First '], charStartTimesMs: [0, 20, 40, 60, 80, 100], charDurationsMs: [20, 20, 20, 20, 20, 20] } });
    ws.serverClose(1006, '');
    assert.deepEqual(events.map((e) => [e[0], e[1].expected ?? e[1]]), [['close', false]]);
    assert.equal(tts.ready, false);
    // closing it ourselves is expected, and equally not a "done"
    const own = new eleven.ElevenLabsTts(factory);
    const seen = collect(own, ['utteranceDone', 'close']);
    const opening = own.connect(elevenGrant);
    last().open();
    await opening;
    own.beginUtterance('u1');
    own.speak('Never finished.');
    own.close();
    assert.deepEqual(seen.map((e) => [e[0], e[1].expected ?? e[1]]), [['close', true]]);
  });

  // ── Deepgram Aura ─────────────────────────────────────────────────────────
  await test('Aura: socket lost mid-utterance → close (unexpected), and NO utteranceDone for what it never finished', async () => {
    const tts = new aura.DeepgramAuraTts(factory);
    const events = collect(tts, ['utteranceDone', 'close', 'mark']);
    const connecting = tts.connect(auraGrant);
    const ws = last();
    ws.open();
    await connecting;
    tts.beginUtterance('u1');
    tts.speak('First sentence here. Second sentence here.');
    tts.endUtterance();
    ws.message(new Int16Array(960).buffer);
    ws.serverClose(1011, 'upstream failure');
    assert.deepEqual(events.map((e) => [e[0], e[1].expected ?? e[1]]), [['close', false]]);
  });

  await test('Aura: URL + bearer subprotocol; Speak as text comes, ONE Flush per utterance; long text split under the 2,000-char limit', async () => {
    assert.equal(aura.buildAuraUrl(auraGrant), 'wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000');
    assert.equal(aura.buildAuraUrl({ ...auraGrant, speed: 1.2 }).endsWith('&speed=1.2'), true);
    const tts = new aura.DeepgramAuraTts(factory);
    const connecting = tts.connect(auraGrant);
    const ws = last();
    assert.deepEqual(ws.protocols, ['bearer', 'jwt.tts']);
    assert.equal(ws.binaryType, 'arraybuffer');
    ws.open();
    await connecting;
    tts.beginUtterance('u1');
    tts.speak('Archived.');
    tts.speak('Next up is Parth.');
    tts.endUtterance();
    assert.deepEqual(ws.json(), [{ type: 'Speak', text: 'Archived. ' }, { type: 'Speak', text: 'Next up is Parth. ' }, { type: 'Flush' }]);
    tts.beginUtterance('u2');
    tts.speak(`${'word '.repeat(700)}end.`);
    const speaks = ws.json().slice(3);
    assert.ok(speaks.length >= 2);
    assert.ok(speaks.every((m) => m.type === 'Speak' && m.text.length <= aura.AURA_MAX_SPEAK_CHARS && m.text.length < 2000));
    assert.equal(speaks.map((m) => m.text).join(''), `${'word '.repeat(700)}end. `);
  });

  await test('Aura: binary frames → PCM (odd splits carried); Flushed → sync mark + done; Metadata / Warning ignored', async () => {
    const tts = new aura.DeepgramAuraTts(factory);
    const events = collect(tts, ['audio', 'mark', 'utteranceDone', 'error']);
    const connecting = tts.connect(auraGrant);
    const ws = last();
    ws.open();
    await connecting;
    ws.message({ type: 'Metadata', request_id: 'r', model_name: 'aura-2-thalia-en' });
    tts.beginUtterance('u1');
    tts.speak('Archived.');
    tts.endUtterance();
    const bytes = new Uint8Array(new Int16Array(960).fill(300).buffer);
    ws.message(bytes.slice(0, 1001).buffer); // a frame split at an odd byte
    ws.message(bytes.slice(1001).buffer);
    ws.message(new Int16Array(960).fill(300).buffer);
    ws.message({ type: 'Warning', code: 'TEXT_LENGTH_WARNING', description: 'long' });
    ws.message({ type: 'Flushed', sequence_id: 0 });
    const audio = events.filter((e) => e[0] === 'audio').map((e) => e[1]);
    assert.equal(audio.reduce((n, a) => n + a.pcm.length, 0), 1920);
    assert.ok(audio.every((a) => a.utteranceId === 'u1' && a.sampleRate === 24000 && a.alignment === undefined));
    assert.ok(audio.every((a) => a.pcm.every((v) => v === 300)));
    assert.deepEqual(events.slice(-2), [['mark', { utteranceId: 'u1', chars: 10, audioMs: 80 }], ['utteranceDone', 'u1']]);
  });

  await test('Aura: Clear on cancel, stale audio and Flushed are dropped until Cleared; the socket keeps working', async () => {
    const tts = new aura.DeepgramAuraTts(factory);
    const events = collect(tts, ['audio', 'mark', 'utteranceDone']);
    const connecting = tts.connect(auraGrant);
    const ws = last();
    ws.open();
    await connecting;
    tts.beginUtterance('u1');
    tts.speak('This one is interrupted.');
    tts.endUtterance();
    tts.cancel();
    assert.deepEqual(ws.json().at(-1), { type: 'Clear' });
    ws.message(new Int16Array(960).buffer); // still in flight
    ws.message({ type: 'Flushed', sequence_id: 0 });
    assert.deepEqual(events, [['utteranceDone', 'u1']]);
    tts.beginUtterance('u2');
    tts.speak('After the interruption.');
    tts.endUtterance();
    ws.message({ type: 'Cleared', sequence_id: 1 });
    ws.message(new Int16Array(960).buffer);
    ws.message({ type: 'Flushed', sequence_id: 2 });
    assert.deepEqual(events.slice(1).map((e) => [e[0], e[1].utteranceId ?? e[1]]), [['audio', 'u2'], ['mark', 'u2'], ['utteranceDone', 'u2']]);
  });

  await test('Aura: flush budget — checkpoints are spaced, a dangling clause is flushed by the watchdog, an unconfirmed flush still ends', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let now = 100_000;
      const tts = new aura.DeepgramAuraTts(factory, () => now);
      const events = collect(tts, ['utteranceDone']);
      const connecting = tts.connect(auraGrant);
      const ws = last();
      ws.open();
      await connecting;
      const flushes = () => ws.json().filter((m) => m.type === 'Flush').length;
      tts.beginUtterance('u1');
      tts.speak('First paragraph.');
      tts.checkpoint();
      tts.checkpoint();
      tts.speak('Second paragraph.');
      now += 1000;
      tts.checkpoint();
      assert.equal(flushes(), 1); // at most one sync flush every 4 s
      now += 4000;
      tts.checkpoint();
      assert.equal(flushes(), 2);
      tts.speak('and a clause with no end');
      mock.timers.tick(1400);
      assert.equal(flushes(), 2);
      now += 5000;
      mock.timers.tick(200); // 1.5 s with unspoken text → watchdog flush
      assert.equal(flushes(), 3);
      tts.endUtterance();
      assert.equal(flushes(), 4);
      ws.message({ type: 'Warning', code: 'EXCESSIVE_FLUSH', description: 'Flush rate limit' });
      ws.message({ type: 'Warning', code: 'EXCESSIVE_FLUSH', description: 'Flush rate limit' });
      ws.message({ type: 'Warning', code: 'EXCESSIVE_FLUSH', description: 'Flush rate limit' });
      ws.message({ type: 'Warning', code: 'EXCESSIVE_FLUSH', description: 'Flush rate limit' });
      assert.deepEqual(events, []);
      mock.timers.tick(4100); // no Flushed will come: audio silence ends the utterance
      assert.deepEqual(events, [['utteranceDone', 'u1']]);
      assert.ok(aura.AURA_MAX_FLUSHES_PER_MINUTE < 20);
    } finally {
      mock.timers.reset();
    }
  });

  // ── Web Speech TTS ────────────────────────────────────────────────────────
  await test('Web Speech TTS: one utterance per sentence, word boundaries become sync marks, cancel stops', async () => {
    let now = 0;
    const spoken = [];
    const synth = { speak: (u) => spoken.push(u), cancel: () => spoken.push('cancel') };
    const tts = new webTts.WebSpeechTts({ synth, createUtterance: (text) => ({ text, lang: '', rate: 1 }), now: () => now });
    const events = collect(tts, ['mark', 'utteranceDone']);
    await tts.connect({ provider: 'webspeech', lang: 'en-GB', rate: 1.2 });
    tts.beginUtterance('u1');
    tts.speak('Hello there.');
    tts.speak('Bye.');
    tts.endUtterance();
    assert.deepEqual(spoken.map((u) => [u.text, u.lang, u.rate]), [['Hello there.', 'en-GB', 1.2], ['Bye.', 'en-GB', 1.2]]);
    spoken[0].onstart();
    now = 400;
    spoken[0].onboundary({ charIndex: 6, name: 'word' });
    assert.equal(tts.clock.playedMs('u1'), 400);
    assert.equal(tts.clock.isPlaying(), true);
    now = 900;
    spoken[0].onend();
    spoken[1].onstart();
    now = 1300;
    spoken[1].onend();
    assert.deepEqual(events, [
      ['mark', { utteranceId: 'u1', chars: 0, audioMs: 0 }],
      ['mark', { utteranceId: 'u1', chars: 6, audioMs: 400 }],
      ['mark', { utteranceId: 'u1', chars: 13, audioMs: 900 }],
      ['mark', { utteranceId: 'u1', chars: 13, audioMs: 900 }],
      ['mark', { utteranceId: 'u1', chars: 18, audioMs: 1300 }],
      ['utteranceDone', 'u1'],
    ]);
    assert.equal(tts.clock.isPlaying(), false);
    tts.beginUtterance('u2');
    tts.speak('Interrupted.');
    tts.cancel();
    assert.equal(spoken.at(-1), 'cancel');
    assert.deepEqual(events.at(-1), ['utteranceDone', 'u2']);
  });

  await test('Web Speech TTS (Dec 2026): still playing in the gap between two sentences; error+end, or an error before start, count once', async () => {
    let now = 0;
    const spoken = [];
    const synth = { speak: (u) => spoken.push(u), cancel: () => undefined };
    const tts = new webTts.WebSpeechTts({ synth, createUtterance: (text) => ({ text, lang: '', rate: 1 }), now: () => now });
    await tts.connect({ provider: 'webspeech', lang: 'en-US', rate: 1 });
    tts.beginUtterance('u1');
    tts.speak('One.');
    tts.speak('Two.');
    tts.speak('Three.');
    tts.endUtterance();
    assert.equal(tts.clock.isPlaying(), false, 'nothing heard before the browser starts');
    spoken[0].onstart();
    now = 500;
    spoken[0].onend();
    // between "One." ending and "Two." starting the voice has not stopped (the state must not flip to thinking)
    assert.equal(tts.clock.isPlaying(), true);
    spoken[1].onstart();
    spoken[1].onerror({ error: 'synthesis-failed' });
    spoken[1].onend();
    assert.equal(tts.clock.isPlaying(), true, 'one sentence left');
    spoken[2].onerror({ error: 'interrupted' }); // never started
    assert.equal(tts.clock.isPlaying(), false);
    // a new read starts clean
    tts.beginUtterance('u2');
    tts.speak('Again.');
    spoken[3].onstart();
    assert.equal(tts.clock.isPlaying(), true);
    tts.cancel();
    assert.equal(tts.clock.isPlaying(), false);
    spoken[3].onend(); // late event of a cancelled sentence
    assert.equal(tts.clock.isPlaying(), false);
  });

  await test('pcm: base64 round trip and levels', () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768, 1234]);
    assert.deepEqual([...pcm.base64ToInt16(pcm.int16ToBase64(samples))], [...samples]);
    assert.equal(pcm.rmsLevel(new Int16Array(100)), 0);
    assert.ok(Math.abs(pcm.rmsLevel(new Int16Array(100).fill(16384)) - 0.5) < 1e-6);
    assert.equal(pcm.pcmDurationMs(1920, 24000), 80);
  });
}
