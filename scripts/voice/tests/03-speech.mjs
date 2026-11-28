/** timeline.ts, speech-queue.ts, playback.ts (ledger): sentence feeding, caption pacing, truncation. */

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
  const { SpeechQueue, LOOKAHEAD_CHARS } = await load('src/lib/voice/speech-queue.ts');
  const { UtteranceTimeline } = await load('src/lib/voice/timeline.ts');
  const { PlaybackLedger, JITTER_LEAD_S } = await load('src/lib/voice/playback.ts');

  function rig({ hasAlignment = true, speak = voice() } = {}) {
    const tts = fakeTts({ hasAlignment });
    const state = { now: 0, played: new Map(), truth: new Map() };
    const queue = new SpeechQueue({ tts: () => (state.noTts ? null : tts), playedMs: (id) => state.played.get(id) ?? 0, now: () => state.now });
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
    assert.deepEqual(tts.spoken(), ["I didn't catch that — say it again?", "Klarna: see there's a link for details."]);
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

  await test('queue: long read-aloud is fed a few seconds ahead of playback, with a sync checkpoint per paragraph', () => {
    const { tts, queue, deliver, play } = rig();
    queue.beginTurn();
    const paragraph = 'This paragraph is exactly long enough to matter for the test of pacing. ';
    for (let i = 0; i < 12; i++) queue.pushSpeak(`r1#${i}`, paragraph.repeat(2));
    queue.endTurn();
    const fedBefore = tts.spoken().join(' ').length;
    assert.ok(fedBefore <= LOOKAHEAD_CHARS + paragraph.length * 2, `fed ${fedBefore} chars up front`);
    assert.ok(tts.spoken().length < 24);
    assert.equal(tts.calls.some((c) => c[0] === 'end'), false);
    const a = deliver('u1');
    play('u1', a.totalMs); // playback catches up → more text is released
    queue.tick();
    assert.ok(tts.spoken().join(' ').length > fedBefore);
    assert.ok(tts.calls.some((c) => c[0] === 'checkpoint'));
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
    assert.deepEqual(r, { spokenText: '', cut: true, cancelled: ['u1'] });
    assert.deepEqual(a.queue.revealed('c1'), { chars: 0, status: 'interrupted' });

    const b = rig();
    b.queue.beginTurn();
    b.queue.pushSpeak('c1', 'Archived — Klarna promo.');
    b.queue.endTurn();
    const audio = b.deliver('u1');
    b.play('u1', audio.totalMs);
    b.queue.tick();
    assert.deepEqual(b.queue.interrupt(), { spokenText: 'Archived — Klarna promo.', cut: false, cancelled: [] });
    assert.equal(b.tts.calls.some((c) => c[0] === 'cancel'), false);
  });

  await test('provider lost mid-utterance: text that had not started goes to the next adapter; silent mode shows everything', () => {
    const { queue, tts, deliver, play } = rig();
    queue.beginTurn();
    queue.pushSpeak('c1', 'First sentence here. Second sentence here.');
    const a = deliver('u1'); // the turn is still open: the vendor has not finished this utterance
    play('u1', a.startMs[5]);
    queue.onTtsLost();
    queue.tick();
    assert.deepEqual(tts.spoken(), ['First sentence here.', 'Second sentence here.', 'Second sentence here.']);
    assert.equal(tts.calls.filter((c) => c[0] === 'begin').length, 2);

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
  });

  await test('voice that never produces audio: after 4 s the reply is shown as text and the stall is reported', () => {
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

  await test('echo window: words the agent spoke in the last 6 s, by the playback clock', () => {
    const { queue, state, deliver, play } = rig();
    queue.beginTurn();
    queue.pushSpeak('c1', 'Archived the Klarna promo. Next up is Parth.');
    queue.endTurn();
    const a = deliver('u1');
    play('u1', a.startMs['Archived the Klarna'.length]);
    state.now = 1000;
    queue.tick();
    assert.deepEqual(queue.recentWords(), ['archived', 'the', 'klarna']);
    play('u1', a.totalMs);
    state.now = 3000;
    queue.tick();
    assert.ok(queue.recentWords().includes('parth'));
    state.now = 7500; // "archived the klarna" is now older than the window
    queue.tick();
    assert.equal(queue.recentWords().includes('klarna'), false);
    assert.ok(queue.recentWords().includes('parth'));
    state.now = 10000;
    queue.tick();
    assert.deepEqual(queue.recentWords(), []);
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

  await test('playback ledger: playback rate shortens wall time, not audio time', () => {
    const p = new PlaybackLedger();
    p.setRate(1.25);
    const s = p.schedule('u1', 1000, 0);
    assert.ok(Math.abs(p.playedMs('u1', s + 0.4) - 500) < 1e-6);
    assert.equal(p.playedMs('u1', s + 0.8), 1000);
  });
}
