/** timeline.ts, speech-queue.ts, playback.ts (ledger): sentence feeding, caption pacing, truncation. */
import { mock } from 'node:test';

/** Scripted TTS: records what it was asked to say; the test delivers the audio. */
function fakeTts({ hasAlignment }) {
  const calls = [];
  const utterances = new Map();
  let current = null;
  return {
    provider: hasAlignment ? 'elevenlabs' : 'deepgram-aura',
    ready: true,
    hasAlignment,
    calls,
    utterances,
    beginUtterance(id) { current = { id, texts: [], ended: false }; utterances.set(id, current); calls.push(['begin', id]); },
    speak(text) { current.texts.push(text); calls.push(['speak', text]); },
    checkpoint() { calls.push(['checkpoint']); },
    endUtterance() { if (current) current.ended = true; calls.push(['end']); current = null; },
    cancel() { calls.push(['cancel']); current = null; },
    close() {},
    connect: async () => {},
    on: () => () => {},
    spoken: () => calls.filter((c) => c[0] === 'speak').map((c) => c[1]),
  };
}

/** A "voice": per-character timing for text, like a vendor would produce. */
function voice({ msPerChar = 60, sentencePause = 300, commaPause = 120 } = {}) {
  return (text) => {
    const startMs = [];
    const durMs = [];
    let t = 0;
    for (const ch of text) {
      startMs.push(t);
      durMs.push(msPerChar);
      t += msPerChar;
      if ('.!?'.includes(ch)) t += sentencePause;
      else if (',;:'.includes(ch)) t += commaPause;
    }
    return { chars: [...text], startMs, durMs, totalMs: t };
  };
}

export async function run({ test, load, assert }) {
  const { SpeechQueue, BUFFER_AHEAD_MS, PENDING_CHARS, STARVE_NUDGE_MS, STARVE_FAIL_MS } = await load('src/lib/voice/speech-queue.ts');
  const barge = await load('src/lib/voice/barge.ts');
  const { words } = await load('src/lib/voice/text.ts');
  const { UtteranceTimeline } = await load('src/lib/voice/timeline.ts');
  const { PlaybackLedger, PcmPlayback, JITTER_LEAD_S } = await load('src/lib/voice/playback.ts');

  function rig({ hasAlignment = true, speak = voice() } = {}) {
    const tts = fakeTts({ hasAlignment });
    const state = { now: 0, played: new Map(), truth: new Map(), stalls: [] };
    const queue = new SpeechQueue({ tts: () => (state.noTts ? null : tts), playedMs: (id) => state.played.get(id) ?? 0, now: () => state.now, onStall: (id) => state.stalls.push(id) });
    /** Vendor delivers all audio for what was fed so far (faster than real time). */
    const deliver = (id) => {
      const u = tts.utterances.get(id);
      const text = u.texts.map((s) => `${s} `).join('');
      const a = speak(text);
      const prev = state.truth.get(id);
      const from = prev ? prev.chars.length : 0;
      if (a.chars.length > from) {
        const ms = a.totalMs - (prev ? prev.totalMs : 0);
        const alignment = hasAlignment ? { chars: a.chars.slice(from), startMs: a.startMs.slice(from), durMs: a.durMs.slice(from) } : undefined;
        queue.onAudio({ pcm: new Int16Array(0), sampleRate: 24000, utteranceId: id, alignment }, ms);
      }
      state.truth.set(id, a);
      if (u.ended) {
        if (!hasAlignment) queue.onMark({ utteranceId: id, chars: text.length, audioMs: a.totalMs });
        queue.onUtteranceDone(id);
      }
      return a;
    };
    const play = (id, ms) => state.played.set(id, ms);
    /** True number of utterance characters whose audio has started at `ms`. */
    const truthStarted = (id, ms) => state.truth.get(id).startMs.filter((s) => s <= ms).length;
    return { tts, queue, state, deliver, play, truthStarted };
  }

  // ── feeding ───────────────────────────────────────────────────────────────
  await test('queue: model deltas are spoken as whole sentences, in order; final:true is not spoken twice', () => {
    const { tts, queue } = rig();
    queue.beginTurn();
    for (const piece of ['Arch', 'ived. Next up is ', 'Parth about Thanks', 'giving. Want me to ', 'read it?']) queue.pushDelta('a1', piece);
    assert.deepEqual(tts.spoken(), ['Archived.', 'Next up is Parth about Thanksgiving.']);
    queue.pushFinal('a1', 'Archived. Next up is Parth about Thanksgiving. Want me to read it?');
    assert.deepEqual(tts.spoken(), ['Archived.', 'Next up is Parth about Thanksgiving.', 'Want me to read it?']);
    assert.deepEqual(tts.calls.at(-1), ['speak', 'Want me to read it?']);
    queue.endTurn();
    assert.deepEqual(tts.calls.at(-1), ['end']);
    assert.equal(tts.calls.filter((c) => c[0] === 'begin').length, 1);
  });

  await test('queue: a final with no deltas before it is spoken once; speech is sanitized, display is not', () => {
    const { tts, queue } = rig();
    queue.beginTurn();
    queue.pushFinal('a1', "I didn't catch that — say it again?");
    queue.pushSpeak('a2', '**Klarna**: see https://klarna.example/offer for details.');
    queue.endTurn();
    assert.deepEqual(tts.spoken(), ["I didn't catch that — say it again?", "Klarna: see a link to klarna.example for details."]);
  });

  await test('queue: a model step with no final:true is finished by a tool start or by the next caption', () => {
    const a = rig();
    a.queue.beginTurn();
    a.queue.pushDelta('a1', 'Let me check.');
    assert.deepEqual(a.tts.spoken(), []); // could still be "Let me check. And…"
    a.queue.closeOpen(); // tool_started
    assert.deepEqual(a.tts.spoken(), ['Let me check.']);
    a.queue.pushDelta('a2', 'Found three emails.');
    a.queue.pushSpeak('c1', 'Archived — Klarna promo.'); // a new caption closes a2
    assert.deepEqual(a.tts.spoken(), ['Let me check.', 'Found three emails.', 'Archived — Klarna promo.']);
  });

  await test('queue: waits for the adapter, then feeds everything in arrival order', () => {
    const { tts, queue, state } = rig();
    state.noTts = true;
    queue.beginTurn();
    queue.pushSpeak('c1', 'Archived — Klarna promo.');
    queue.pushDelta('a1', 'Next is Parth. ');
    queue.endTurn();
    assert.deepEqual(tts.spoken(), []);
    assert.equal(queue.pending, true);
    state.noTts = false;
    queue.tick();
    assert.deepEqual(tts.spoken(), ['Archived — Klarna promo.', 'Next is Parth.']);
  });

  await test('queue: a model tail with no sentence end is spoken after 1.5 s (watchdog)', () => {
    const { tts, queue, state } = rig();
    queue.beginTurn();
    queue.pushDelta('a1', 'Let me look that up for y');
    state.now = 1000;
    queue.tick();
    assert.deepEqual(tts.spoken(), []);
    state.now = 1600;
    queue.tick();
    assert.deepEqual(tts.spoken(), ['Let me look that up for']);
  });

  // Reviewer finding 7: the gate is real audio (received − played) and text nobody has answered yet — never the caption estimate.
  await test('queue: long read-aloud is fed a few seconds ahead of playback (buffered audio / unanswered text), with a sync checkpoint per paragraph', () => {
    const { tts, queue, deliver, play } = rig();
    queue.beginTurn();
    const paragraph = 'This paragraph is exactly long enough to matter for the test of pacing. ';
    for (let i = 0; i < 12; i++) queue.pushSpeak(`r1#${i}`, paragraph.repeat(2));
    queue.endTurn();
    // No audio has come back yet: a couple of sentences are out (about 4 s worth), however much text is waiting.
    const fedBefore = tts.spoken().join(' ').length;
    assert.ok(fedBefore >= 100 && fedBefore <= PENDING_CHARS, `fed ${fedBefore} chars up front`);
    assert.ok(tts.spoken().length >= 2 && tts.spoken().length <= 4);
    assert.equal(tts.calls.some((c) => c[0] === 'end'), false);
    // The vendor answers (far faster than real time) but nothing has played: > 4 s is buffered, so feeding waits.
    const a = deliver('u1');
    assert.ok(a.totalMs > BUFFER_AHEAD_MS);
    queue.tick();
    assert.equal(tts.spoken().join(' ').length, fedBefore);
    // Playback moves on → the next sentences go out, and never more than the buffer allows.
    play('u1', a.totalMs - 1000);
    queue.tick();
    assert.ok(tts.spoken().join(' ').length > fedBefore);
    assert.ok(tts.calls.some((c) => c[0] === 'checkpoint'));
  });

  await test('queue: a 3,950-character paragraph is spoken to the end — pacing never depends on the caption estimate (no timestamps, slow estimate)', () => {
    // A vendor without timestamps whose voice is much FASTER than the caption estimate assumes.
    const { tts, queue, state, deliver, play } = rig({ hasAlignment: false, speak: voice({ msPerChar: 38, sentencePause: 120, commaPause: 40 }) });
    const sentence = 'The committee reviewed the proposal in detail and asked for two changes before the next meeting, which is on Thursday. ';
    const text = sentence.repeat(Math.ceil(3950 / sentence.length)).slice(0, 3950).trim();
    queue.beginTurn();
    queue.pushSpeak('r1#0', text);
    queue.endTurn();
    let played = 0;
    let maxAhead = 0;
    for (let step = 0; step < 4000 && queue.pending; step++) {
      state.now += 60;
      const audio = deliver('u1'); // the vendor has answered everything fed so far
      played = Math.min(audio.totalMs, played + 60);
      play('u1', played);
      queue.tick();
      maxAhead = Math.max(maxAhead, audio.totalMs - played);
    }
    assert.equal(queue.pending, false, 'the read-aloud stalled');
    assert.equal(tts.spoken().join(' '), text);
    assert.equal(tts.calls.filter((c) => c[0] === 'end').length, 1);
    assert.deepEqual(state.stalls, []);
    assert.deepEqual(queue.revealed('r1#0'), { chars: text.length, status: 'done' });
    // never more than the buffer plus the one sentence a gate opening adds
    assert.ok(maxAhead <= BUFFER_AHEAD_MS + sentence.length * 38 + 1000, `buffered ${maxAhead} ms ahead`);
  });

  await test('queue watchdog: text owed, nothing buffered, nothing playing — 1.5 s → nudge (next sentence + flush), 4 s → the provider is reported', () => {
    // The vendor swallowed the first 250 characters and never answered.
    const { tts, queue, state } = rig();
    queue.beginTurn();
    const paragraph = 'This paragraph is exactly long enough to matter for the test of pacing. ';
    for (let i = 0; i < 8; i++) queue.pushSpeak(`r1#${i}`, paragraph.repeat(2));
    queue.endTurn();
    const fed = tts.spoken().length;
    state.now = STARVE_NUDGE_MS - 100;
    queue.tick();
    assert.equal(tts.spoken().length, fed);
    state.now = STARVE_NUDGE_MS + 60;
    queue.tick();
    assert.equal(tts.spoken().length, fed + 1, 'the nudge pushes one more sentence past the gate');
    assert.equal(tts.calls[tts.calls.length - 1][0], 'checkpoint'); // …and asks the vendor to flush
    assert.deepEqual(state.stalls, []);
    state.now = STARVE_FAIL_MS - 100;
    queue.tick();
    assert.deepEqual(state.stalls, []);
    state.now = STARVE_FAIL_MS + 60;
    queue.tick();
    assert.deepEqual(state.stalls, ['u1']);

    // Audio that keeps flowing is never a stall, however long the reply.
    const ok = rig();
    ok.queue.beginTurn();
    ok.queue.pushSpeak('c1', 'One sentence. Another sentence. And a third one here.');
    ok.queue.endTurn();
    const audio = ok.deliver('u1');
    for (let t = 0; t <= audio.totalMs + 6000; t += 60) {
      ok.state.now = t;
      ok.play('u1', Math.min(t, audio.totalMs));
      ok.queue.tick();
    }
    assert.deepEqual(ok.state.stalls, []);
    assert.equal(ok.queue.pending, false);

    // No voice connected at all while text waits: reported with no utterance (the engine opens a connection).
    const none = rig();
    none.state.noTts = true;
    none.queue.beginTurn();
    none.queue.pushSpeak('c1', 'Archived — Klarna promo.');
    none.queue.endTurn();
    none.queue.tick();
    none.state.now = STARVE_FAIL_MS + 60;
    none.queue.tick();
    assert.deepEqual(none.state.stalls, [null]);
    assert.equal(none.queue.pending, true); // still owed: it is spoken as soon as a voice connects
    none.state.noTts = false;
    none.queue.tick();
    assert.deepEqual(none.tts.spoken(), ['Archived — Klarna promo.']);
  });

  // ── caption pacing ────────────────────────────────────────────────────────
  await test('captions (alignment): nothing is shown before audio plays, never ahead of the audio, all shown at the end', () => {
    const { queue, deliver, play, truthStarted } = rig({ hasAlignment: true });
    const text = 'Archived the Klarna promo. Next up is a note from Parth Nikumbh about Thanksgiving, and it is short.';
    queue.beginTurn();
    queue.pushDelta('a1', text);
    queue.pushFinal('a1', text);
    queue.endTurn();
    assert.deepEqual(queue.revealed('a1'), { chars: 0, status: 'pending' }); // all text is here, no audio yet
    const a = deliver('u1');
    assert.deepEqual(queue.revealed('a1'), { chars: 0, status: 'pending' }); // audio received but not played
    let last = 0;
    for (let ms = 0; ms <= a.totalMs + 100; ms += 37) {
      play('u1', ms);
      const r = queue.revealed('a1');
      const started = truthStarted('u1', ms);
      // The caption may complete the word that is being spoken, never more.
      const allowed = started === 0 ? 0 : text.indexOf(' ', started - 1) === -1 ? text.length : text.indexOf(' ', started - 1);
      const shown = text.slice(0, r.chars).trimEnd().length;
      assert.ok(shown <= Math.max(allowed, started), `at ${ms} ms: shown ${shown}, audio allows ${allowed}`);
      assert.ok(r.chars >= last, 'captions never shrink');
      assert.ok(started - r.chars <= 1, `at ${ms} ms the caption lags: shown ${r.chars}, started ${started}`);
      last = r.chars;
    }
    assert.deepEqual(queue.revealed('a1'), { chars: text.length, status: 'done' });
    assert.equal(queue.pending, false);
  });

  await test('captions (no alignment): paced by a conservative estimate, exact once the duration is known', () => {
    const { queue, tts, play } = rig({ hasAlignment: false });
    const text = 'Archived the Klarna promo. Next up is a note from Parth Nikumbh about Thanksgiving, and it is short.';
    queue.beginTurn();
    queue.pushSpeak('c1', text);
    queue.endTurn();
    const u = tts.utterances.get('u1');
    const speech = `${u.texts.join(' ')} `;
    const a = voice()(speech);
    // Audio arrives ~1.9x faster than real time; the terminal mark comes when the last byte does.
    let received = 0;
    let marked = false;
    for (let ms = 0; ms <= a.totalMs + 80; ms += 40) {
      const want = Math.min(a.totalMs, ms * 1.9);
      if (want > received) {
        queue.onAudio({ pcm: new Int16Array(0), sampleRate: 24000, utteranceId: 'u1' }, want - received);
        received = want;
      }
      if (!marked && received >= a.totalMs) {
        marked = true;
        queue.onMark({ utteranceId: 'u1', chars: speech.length, audioMs: a.totalMs });
        queue.onUtteranceDone('u1');
      }
      play('u1', ms);
      const r = queue.revealed('c1');
      // No timestamps: the bound is "the word being spoken within the next 150 ms of audio", never further.
      const started = a.startMs.filter((s) => s <= ms + 150).length;
      const wordEnd = started === 0 ? 0 : text.indexOf(' ', started - 1) === -1 ? text.length : text.indexOf(' ', started - 1);
      const shown = text.slice(0, r.chars).trimEnd().length;
      assert.ok(shown <= wordEnd, `at ${ms} ms: shown ${shown}, audio allows ${wordEnd}`);
      if (ms > 1000) assert.ok(shown > 0, 'the caption follows the audio');
    }
    assert.deepEqual(queue.revealed('c1'), { chars: text.length, status: 'done' });
  });

  await test('captions (no alignment): the speaking rate learned from one utterance paces the next', () => {
    const slow = voice({ msPerChar: 95, sentencePause: 350, commaPause: 150 });
    const { queue, tts, state } = rig({ hasAlignment: false, speak: slow });
    const say = (key, id, text) => {
      queue.beginTurn();
      queue.pushSpeak(key, text);
      queue.endTurn();
      const speech = `${tts.utterances.get(id).texts.join(' ')} `;
      return { speech, a: slow(speech) };
    };
    // Utterance 1 teaches the rate (played to the end).
    const first = say('c1', 'u1', 'This first reply is here so the engine can measure how fast this voice really speaks.');
    queue.onAudio({ pcm: new Int16Array(0), sampleRate: 24000, utteranceId: 'u1' }, first.a.totalMs);
    queue.onMark({ utteranceId: 'u1', chars: first.speech.length, audioMs: first.a.totalMs });
    queue.onUtteranceDone('u1');
    state.played.set('u1', first.a.totalMs);
    queue.tick();
    // Utterance 2: no duration known yet (audio still arriving) — the estimate must not lead by more than a word.
    const text = 'Now the second reply is paced with the measured rate, so the caption stays with the voice.';
    const second = say('c2', 'u2', text);
    queue.onAudio({ pcm: new Int16Array(0), sampleRate: 24000, utteranceId: 'u2' }, second.a.totalMs * 0.9);
    for (let ms = 0; ms <= second.a.totalMs * 0.85; ms += 50) {
      state.played.set('u2', ms);
      const r = queue.revealed('c2');
      const started = second.a.startMs.filter((s) => s <= ms).length;
      assert.ok(r.chars <= started + 12, `at ${ms} ms: shown ${r.chars}, started ${started}`);
    }
  });

  await test('captions: read-aloud paragraphs appear one after the other, each when its audio starts', () => {
    const { queue, deliver, play } = rig();
    queue.beginTurn();
    queue.pushSpeak('r1#0', 'First paragraph of the email.');
    queue.pushSpeak('r1#1', 'Second paragraph, which comes later.');
    queue.endTurn();
    const a = deliver('u1');
    play('u1', 200);
    assert.equal(queue.revealed('r1#0').status, 'speaking');
    assert.deepEqual(queue.revealed('r1#1'), { chars: 0, status: 'pending' });
    play('u1', a.totalMs);
    assert.equal(queue.revealed('r1#0').status, 'done');
    assert.equal(queue.revealed('r1#1').status, 'done');
    const changed = queue.collectReveals().map(([k, r]) => `${k}:${r.status}`);
    assert.deepEqual(changed, ['r1#0:done', 'r1#1:done']);
    assert.deepEqual(queue.collectReveals(), []); // only changes are reported
  });

  // ── barge-in ──────────────────────────────────────────────────────────────
  await test('barge-in: captions are cut to the words actually heard, the rest is dropped, the TTS is cancelled', () => {
    const { queue, tts, deliver, play } = rig();
    const one = 'Archived the Klarna promo.';
    const two = 'Next up is a note from Parth about Thanksgiving.';
    queue.beginTurn();
    queue.pushSpeak('c1', one);
    queue.pushDelta('a1', `${two} Want`); // the next word releases the sentence
    const a = deliver('u1');
    // Stop in the middle of "Parth": c1 was heard in full, a1 up to "from".
    const speech = `${one} ${two} `;
    const at = a.startMs[speech.indexOf('Parth') + 2];
    play('u1', at);
    assert.equal(queue.revealed('a1').status, 'speaking');
    assert.equal(queue.spokenSoFar(), 'Archived the Klarna promo. Next up is a note from');
    const result = queue.interrupt();
    assert.equal(result.spokenText, 'Archived the Klarna promo. Next up is a note from');
    assert.equal(result.cut, true);
    assert.deepEqual(result.cancelled, ['u1']);
    assert.deepEqual(tts.calls.at(-1), ['cancel']);
    assert.deepEqual(queue.revealed('c1'), { chars: one.length, status: 'done' });
    assert.deepEqual(queue.revealed('a1'), { chars: 'Next up is a note from'.length, status: 'interrupted' });
    // Text of the aborted turn that still arrives is not spoken.
    queue.pushDelta('a1', ' me to read it?');
    queue.pushFinal('a1', `${two} Want me to read it?`);
    assert.equal(tts.spoken().includes('Want me to read it?'), false);
    assert.equal(queue.pending, false);
    assert.deepEqual(queue.revealed('a1'), { chars: 'Next up is a note from'.length, status: 'interrupted' });
  });

  await test('barge-in before any audio: the reply is cut to nothing; a finished reply is not "interrupted"', () => {
    const a = rig();
    a.queue.beginTurn();
    a.queue.pushSpeak('c1', 'Archived — Klarna promo.');
    const r = a.queue.interrupt();
    assert.deepEqual(r, { spokenText: '', cut: true, readCut: false, cancelled: ['u1'] });
    assert.deepEqual(a.queue.revealed('c1'), { chars: 0, status: 'interrupted' });

    const b = rig();
    b.queue.beginTurn();
    b.queue.pushSpeak('c1', 'Archived — Klarna promo.');
    b.queue.endTurn();
    const audio = b.deliver('u1');
    b.play('u1', audio.totalMs);
    b.queue.tick();
    assert.deepEqual(b.queue.interrupt(), { spokenText: 'Archived — Klarna promo.', cut: false, readCut: false, cancelled: [] });
    assert.equal(b.tts.calls.some((c) => c[0] === 'cancel'), false);
  });

  // Reviewer finding 4: a lost voice connection — nothing spoken twice, nothing claimed that was not spoken.
  await test('provider lost mid-utterance: fully played sentences stay; the rest is re-fed from the first sentence not played to its end', () => {
    const { queue, tts, state, deliver, play } = rig();
    const s1 = 'First sentence here.';
    const s2 = 'Second sentence here.';
    const s3 = 'Third sentence here.';
    queue.beginTurn();
    queue.pushSpeak('c1', `${s1} ${s2} ${s3}`);
    const a = deliver('u1'); // all three sentences are synthesized and buffered (6 s of audio)
    // The socket dies while the SECOND sentence is half played.
    play('u1', a.startMs[s1.length + 1 + 10]);
    queue.tick();
    assert.equal(queue.spokenSoFar(), 'First sentence here. Second');
    const lost = queue.onTtsLost();
    assert.deepEqual(lost, ['u1']); // the engine stops this audio now: otherwise s2 and s3 play on and are then spoken again
    // What was heard: the first sentence. The half-played one is NOT claimed — it will be spoken again from its start.
    assert.equal(queue.spokenSoFar(), s1);
    assert.equal(queue.revealed('c1').chars <= s1.length + 1, true);
    assert.equal(queue.pending, true);
    queue.tick(); // the next connection is ready
    assert.deepEqual(tts.spoken(), [s1, s2, s3, s2, s3]);
    assert.equal(tts.calls.filter((c) => c[0] === 'begin').length, 2);
    // The old utterance's clock no longer moves anything (its audio was cancelled, late chunks are ignored).
    queue.onAudio({ pcm: new Int16Array(0), sampleRate: 24000, utteranceId: 'u1' }, 500);
    play('u1', a.totalMs);
    queue.tick();
    assert.equal(queue.spokenSoFar(), s1);
    // The new connection speaks the rest; the caption completes; an interruption reports exactly what was heard.
    queue.endTurn();
    const b = deliver('u2');
    play('u2', b.startMs[s2.length + 1 + 5]);
    state.now += 60;
    queue.tick();
    assert.equal(queue.interrupt().spokenText, `${s1} ${s2} Third`);
  });

  await test('provider lost before a sentence finished: everything is re-fed once; lost after all audio played: nothing is', () => {
    const a = rig();
    a.queue.beginTurn();
    a.queue.pushSpeak('c1', 'First sentence here. Second sentence here.');
    const audio = a.deliver('u1');
    a.play('u1', audio.startMs[5]);
    assert.deepEqual(a.queue.onTtsLost(), ['u1']);
    assert.equal(a.queue.spokenSoFar(), '');
    a.queue.tick();
    assert.deepEqual(a.tts.spoken(), ['First sentence here.', 'Second sentence here.', 'First sentence here.', 'Second sentence here.']);

    const b = rig();
    b.queue.beginTurn();
    b.queue.pushSpeak('c1', 'First sentence here.');
    b.queue.endTurn();
    const done = b.deliver('u1'); // the vendor finished the utterance
    b.play('u1', done.totalMs);
    b.queue.tick();
    assert.deepEqual(b.queue.onTtsLost(), []); // idle-closed socket after the reply: nothing to redo
    b.queue.tick();
    assert.deepEqual(b.tts.spoken(), ['First sentence here.']);
    assert.equal(b.queue.pending, false);
  });

  await test('silent mode shows everything as text and speaks none of it later', () => {
    const s = rig();
    s.queue.setSilent(true);
    s.queue.beginTurn();
    s.queue.pushDelta('a1', 'No voice available. ');
    s.queue.pushFinal('a1', 'No voice available. Shown as text.');
    s.queue.endTurn();
    assert.deepEqual(s.queue.revealed('a1'), { chars: 'No voice available. Shown as text.'.length, status: 'done' });
    assert.equal(s.queue.pending, false);
    // The voice comes back (Resume): what was shown as text is not spoken after the fact, and stays shown.
    s.queue.setSilent(false);
    s.queue.tick();
    assert.deepEqual(s.tts.spoken(), []);
    assert.deepEqual(s.queue.revealed('a1'), { chars: 'No voice available. Shown as text.'.length, status: 'done' });
    // Going silent mid-reply hands back the utterances whose audio must stop (their text is on screen now).
    const m = rig();
    m.queue.beginTurn();
    m.queue.pushSpeak('c1', 'First sentence here. Second sentence here.');
    const audio = m.deliver('u1');
    m.play('u1', audio.startMs[30]);
    assert.deepEqual(m.queue.setSilent(true), ['u1']);
    assert.equal(m.queue.revealed('c1').chars, 'First sentence here. Second sentence here.'.length);
  });

  await test('voice that never produces audio: after 4 s the stall is reported; if nobody takes over, the reply is shown as text', () => {
    const tts = fakeTts({ hasAlignment: true });
    const state = { now: 0, stalls: [] };
    const queue = new SpeechQueue({ tts: () => tts, playedMs: () => 0, now: () => state.now, onStall: (id) => state.stalls.push(id) });
    queue.beginTurn();
    queue.pushSpeak('c1', 'Archived — Klarna promo.');
    queue.endTurn();
    state.now = 3900;
    queue.tick();
    assert.deepEqual(queue.revealed('c1'), { chars: 0, status: 'pending' });
    state.now = 4100;
    queue.tick();
    assert.deepEqual(state.stalls, ['u1']);
    assert.deepEqual(queue.revealed('c1'), { chars: 'Archived — Klarna promo.'.length, status: 'done' });
    assert.equal(queue.pending, false);
    queue.tick();
    assert.deepEqual(state.stalls, ['u1']); // reported once
  });

  await test('stall → failover: the engine drops the provider inside onStall and the unspoken text goes to the next voice', () => {
    const first = fakeTts({ hasAlignment: true });
    const second = fakeTts({ hasAlignment: false });
    const state = { now: 0, tts: first, stalls: 0 };
    const queue = new SpeechQueue({
      tts: () => state.tts,
      playedMs: () => 0,
      now: () => state.now,
      onStall: () => {
        state.stalls += 1;
        queue.onTtsLost(); // links.ttsStalled() → dropTts → handlers.ttsLost()
        state.tts = second;
      },
    });
    queue.beginTurn();
    queue.pushSpeak('c1', 'Archived — Klarna promo.');
    queue.endTurn();
    state.now = STARVE_FAIL_MS + 100;
    queue.tick();
    assert.equal(state.stalls, 1);
    assert.deepEqual(queue.revealed('c1'), { chars: 0, status: 'pending' }); // not shown as text: a voice is about to say it
    queue.tick();
    assert.deepEqual(second.spoken(), ['Archived — Klarna promo.']);
    assert.equal(queue.pending, true);
  });

  // Reviewer finding 1: the echo reference is what is audibly playing, in order, with the time each word was played.
  await test('echo reference: words in play order with their play time; active only while audible (+1.2 s); nothing once the agent is silent', () => {
    const { queue, state, deliver, play } = rig();
    assert.equal(queue.echoReference(), null);
    queue.beginTurn();
    queue.pushSpeak('c1', 'Archived the Klarna promo. Next up is Parth.');
    queue.endTurn();
    const a = deliver('u1');
    assert.equal(queue.echoReference(), null); // synthesized, but nothing has been played
    state.now = 1000;
    play('u1', a.startMs['Archived the Klarna'.length]);
    queue.tick();
    let ref = queue.echoReference();
    assert.equal(ref.active, true);
    assert.deepEqual(ref.words.filter((w) => w.at <= state.now).map((w) => w.word), ['archived', 'the', 'klarna']);
    assert.ok(ref.words.every((w, i) => i === 0 || w.at >= ref.words[i - 1].at)); // play order
    assert.equal(barge.isEcho(words('archived the Klarna'), ref), true);
    assert.equal(barge.isEcho(words('Klarna the archived'), ref), false); // a bag of the same words is not an echo
    // the rest plays out
    state.now = 3000;
    play('u1', a.totalMs);
    queue.tick();
    ref = queue.echoReference();
    assert.deepEqual(ref.words.map((w) => w.word), ['archived', 'the', 'klarna', 'promo', 'next', 'up', 'is', 'parth']);
    assert.equal(barge.isEcho(words('next up is Parth'), ref), true);
    assert.equal(barge.isEcho(words('Archive it'), ref, { strict: true }), false); // "Archived" was 2 s ago: this is the user
    // audio stopped: active for the 1.2 s tail, then the filter is off
    state.now = 3000 + barge.ECHO_TAIL_MS - 100;
    queue.tick();
    assert.equal(queue.echoReference().active, true);
    state.now = 3000 + barge.ECHO_TAIL_MS + 200;
    queue.tick();
    assert.equal(queue.echoReference().active, false);
    // a late final of the echoed turn can still be matched for a while (sticky), then the stretch is forgotten
    state.now = 3000 + 9000;
    queue.tick();
    assert.equal(queue.echoReference(), null);
  });

  await test('echo reference: a provider without timestamps is given a few words of look-ahead (its estimate can lag the real voice)', () => {
    const { queue, state, deliver, play } = rig({ hasAlignment: false });
    queue.beginTurn();
    queue.pushSpeak('c1', 'Archived the Klarna promo. Next up is a note from Parth Nikumbh about Thanksgiving dinner on Thursday.');
    queue.endTurn();
    const a = deliver('u1');
    state.now = 1500;
    play('u1', a.totalMs / 3);
    queue.tick();
    const ref = queue.echoReference();
    const played = ref.words.filter((w) => w.at <= state.now).length;
    assert.ok(played >= 2);
    assert.ok(ref.words.length > played, 'upcoming words are part of the reference');
    assert.ok(ref.words.length < words('Archived the Klarna promo. Next up is a note from Parth Nikumbh about Thanksgiving dinner on Thursday.').length, 'but not the whole reply');
  });

  // ── timeline ──────────────────────────────────────────────────────────────
  await test('timeline: alignment that drops or re-spaces characters still maps in order', () => {
    const tl = new UtteranceTimeline('u', 16, true);
    tl.feed('Hi  there, Parth. ');
    // vendor collapsed the double space and dropped the comma
    const chars = [...'Hi there Parth.'];
    tl.addAlignment({ chars, startMs: chars.map((_, i) => i * 50), durMs: chars.map(() => 50) });
    tl.addAudio(chars.length * 50);
    assert.equal(tl.startedBy(0), 0);
    assert.equal(tl.startedBy(1), 1);
    assert.ok(tl.startedBy(8 * 50) >= 'Hi  there'.length);
    tl.finish();
    assert.equal(tl.startedBy(chars.length * 50), tl.speech.length); // everything shows once the audio is over
  });

  await test('timeline: a stray leading space, rewritten characters and case changes do not shift the mapping', () => {
    const tl = new UtteranceTimeline('u', 16, true);
    tl.feed('Archived. Next up is a note. ');
    // The context-opening " " comes back first; "A" was lower-cased; "note" came back as "n0te".
    const chars = [' ', ...'archived. Next up is a n0te.'];
    tl.addAlignment({ chars, startMs: chars.map((_, i) => i * 50), durMs: chars.map(() => 50) });
    tl.addAudio(chars.length * 50);
    const at = (word) => tl.speech.indexOf(word);
    const startedAt = (ms) => tl.startedBy(ms);
    assert.equal(startedAt(50 + 1), 1); // "a" of "archived" is our "A" (the stray space consumed nothing)
    assert.equal(startedAt(50 * (1 + at('Next')) + 1), at('Next') + 1);
    assert.equal(startedAt(50 * (1 + at('note')) + 1), at('note') + 1);
    assert.equal(startedAt(50 * (1 + at('note') + 3) + 1), at('note') + 4); // "n0te" stayed in step
  });

  await test('timeline: sync marks are exact anchors; between them time follows the weights', () => {
    const tl = new UtteranceTimeline('u', 16, false);
    tl.feed('aaaaaaaaaa');
    tl.feed('bbbbbbbbbb');
    tl.addAnchor(10, 2000); // first ten characters took two seconds
    tl.addAudio(2500);
    assert.equal(tl.startedBy(1000), 6);
    assert.equal(tl.startedBy(2000), 11);
    tl.addAnchor(20, 2500);
    assert.equal(tl.startedBy(2250), 16);
    assert.equal(tl.endedBy(2250), 15);
  });

  // ── playback ledger ───────────────────────────────────────────────────────
  await test('playback ledger: buffers go back-to-back after a jitter lead; playedMs is exact', () => {
    const p = new PlaybackLedger();
    const s1 = p.schedule('u1', 400, 10);
    assert.equal(s1, 10 + JITTER_LEAD_S);
    assert.ok(Math.abs(p.schedule('u1', 200, 10.01) - (s1 + 0.4)) < 1e-9);
    assert.equal(p.playedMs('u1', 10), 0);
    assert.ok(Math.abs(p.playedMs('u1', s1 + 0.1) - 100) < 1e-6);
    assert.ok(Math.abs(p.playedMs('u1', s1 + 0.5) - 500) < 1e-6);
    assert.equal(p.playedMs('u1', s1 + 5), 600);
    assert.ok(Math.abs(p.bufferedMs(s1 + 0.1) - 500) < 1e-6);
    assert.equal(p.isPlaying(s1 + 0.61), false);
    // underrun: the next buffer starts after a fresh lead, and a second utterance has its own clock
    const s3 = p.schedule('u2', 100, s1 + 2);
    assert.ok(Math.abs(s3 - (s1 + 2 + JITTER_LEAD_S)) < 1e-9);
    assert.ok(Math.abs(p.playedMs('u2', s3 + 0.05) - 50) < 1e-6);
    assert.equal(p.receivedMs('u1'), 600);
  });

  await test('playback ledger: stop freezes the position and drops what was queued; cancelled utterances stay muted', () => {
    const p = new PlaybackLedger();
    const s1 = p.schedule('u1', 1000, 0);
    p.schedule('u1', 1000, 0);
    p.stop(s1 + 0.25, ['u1', 'u9']);
    assert.ok(Math.abs(p.playedMs('u1', s1 + 0.25) - 250) < 1e-6);
    assert.ok(Math.abs(p.playedMs('u1', s1 + 9) - 250) < 1e-6);
    assert.equal(p.bufferedMs(s1 + 0.25), 0);
    assert.equal(p.schedule('u1', 500, s1 + 0.3), null);
    assert.equal(p.schedule('u9', 500, s1 + 0.3), null); // audio that arrives late for a cancelled utterance
    assert.notEqual(p.schedule('u2', 500, s1 + 0.3), null);
  });

  await test('playback ledger: cancel(ids) stops only those utterances — the next one starts right away, late audio for them is dropped', () => {
    const p = new PlaybackLedger();
    const s1 = p.schedule('u1', 3000, 0);
    p.schedule('u1', 3000, 0); // 6 s buffered for an utterance whose connection then dies
    p.cancel(['u1'], s1 + 1.2);
    assert.ok(Math.abs(p.playedMs('u1', s1 + 5) - 1200) < 1e-6); // frozen where it was heard
    assert.equal(p.schedule('u1', 500, s1 + 1.3), null);
    const s2 = p.schedule('u2', 800, s1 + 1.3);
    assert.ok(Math.abs(s2 - (s1 + 1.3 + JITTER_LEAD_S)) < 1e-9, 'the re-fed sentence does not wait for the cancelled audio');
    // an utterance that was NOT cancelled keeps its queue position
    const q = new PlaybackLedger();
    const a1 = q.schedule('a', 1000, 0);
    q.schedule('b', 1000, 0);
    q.cancel(['a'], a1 + 0.2);
    assert.ok(Math.abs(q.playedMs('b', a1 + 1.5) - 500) < 1e-6);
    assert.ok(Math.abs(q.schedule('b', 400, a1 + 0.3) - (a1 + 2)) < 1e-9);
  });

  // Found by the echo E2E run: the page's clock can trail the audio thread when the last source ends.
  await test('playback: the last source ending a few ms "early" by the page clock still ends the speaking state', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const sources = [];
      const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} } });
      const ctx = {
        currentTime: 10,
        destination: {},
        createGain: node,
        createBuffer: (_channels, length) => ({ getChannelData: () => new Float32Array(length) }),
        createBufferSource: () => {
          const source = { ...node(), playbackRate: { value: 1 }, onended: null, start(at) { this.at = at; }, stop() {} };
          sources.push(source);
          return source;
        },
      };
      const playback = new PcmPlayback(ctx, { elementRoute: false });
      const seen = [];
      playback.onStarted(() => seen.push('started'));
      playback.onDrained(() => seen.push('drained'));
      playback.enqueue('u1', new Int16Array(24000), 24000); // 1 s of audio
      assert.equal(sources.length, 1);
      mock.timers.tick(JITTER_LEAD_S * 1000 + 1);
      ctx.currentTime = sources[0].at + 0.001;
      mock.timers.tick(1);
      assert.deepEqual(seen, ['started']);
      assert.equal(playback.isPlaying(), true);
      // The audio thread reports the end while the page still reads a time 3 ms before it.
      ctx.currentTime = sources[0].at + 1 - 0.003;
      sources[0].onended();
      assert.equal(playback.isPlaying(), true); // not yet…
      ctx.currentTime = sources[0].at + 1 + 0.005;
      mock.timers.tick(10);
      assert.equal(playback.isPlaying(), false, 'stuck in "speaking": no audio_stopped would ever come');
      assert.deepEqual(seen, ['started', 'drained']);
    } finally {
      mock.timers.reset();
    }
  });

  await test('playback ledger: wall time equals audio time — no client-side rate (speed is the vendor\'s, pitch-safe)', () => {
    const p = new PlaybackLedger();
    assert.equal(typeof p.setRate, 'undefined');
    const s = p.schedule('u1', 1000, 0);
    assert.ok(Math.abs(p.playedMs('u1', s + 0.4) - 400) < 1e-6);
    assert.equal(p.playedMs('u1', s + 1), 1000);
  });
}
