/** assembler.ts, barge.ts, send-guard.ts, turn-manager.ts: end of turn, holds, merge, barge-in, echo, stop words, undo-send, garbage. */
export async function run({ test, load, assert }) {
  const { UtteranceAssembler, profileFor } = await load('src/lib/voice/assembler.ts');
  const barge = await load('src/lib/voice/barge.ts');
  const { TurnManager, deriveState } = await load('src/lib/voice/turn-manager.ts');

  // ── assembler ─────────────────────────────────────────────────────────────
  await test('assembler (Flux): a complete command is sent immediately', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    assert.deepEqual(a.onInterim('Archive', 0), { display: 'Archive', holdCancelled: false });
    assert.equal(a.onInterim('Archive it', 240).display, 'Archive it');
    assert.deepEqual(a.onFinal('Archive it.', {}, 500), { commit: 'Archive it.' });
    assert.equal(a.active, false);
    assert.equal(a.deadline, null);
  });

  await test('assembler (Flux): "archive it, and" is held 700 ms, then sent as is', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    const out = a.onFinal('Archive it, and', {}, 1000);
    assert.equal(out.commit, undefined);
    assert.equal(out.display, 'Archive it, and');
    assert.equal(a.deadline, 1700);
    assert.deepEqual(a.tick(1699), {});
    assert.deepEqual(a.tick(1700), { commit: 'Archive it, and' });
  });

  await test('assembler: a new interim cancels the hold and the next final is merged', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    a.onFinal('Archive it, and', {}, 1000);
    const interim = a.onInterim('snooze the', 1300);
    assert.equal(interim.holdCancelled, true);
    assert.equal(interim.display, 'Archive it, and snooze the');
    assert.deepEqual(a.tick(1800), {}); // hold is gone: nothing is sent while the user keeps talking
    assert.deepEqual(a.onFinal('snooze the next one until Monday.', {}, 2600), { commit: 'Archive it, and snooze the next one until Monday.' });
  });

  await test('assembler (Scribe): punctuation or turn_probability >= 0.6 sends at once; otherwise hold 900 ms and merge', () => {
    const a = new UtteranceAssembler(profileFor('elevenlabs-scribe'));
    assert.deepEqual(a.onFinal('Archive it.', { turnProbability: 0.2 }, 0), { commit: 'Archive it.' });
    assert.deepEqual(a.onFinal('skip this one', { turnProbability: 0.72 }, 0), { commit: 'skip this one' });
    const held = a.onFinal('then snooze the next one', { turnProbability: 0.31 }, 1000);
    assert.equal(held.commit, undefined);
    assert.equal(a.deadline, 1900);
    assert.deepEqual(a.onFinal('until Monday morning.', { turnProbability: 0.4 }, 1500), { commit: 'then snooze the next one until Monday morning.' });
  });

  await test('assembler (Web Speech): every final waits 700 ms of silence', () => {
    const a = new UtteranceAssembler(profileFor('webspeech'));
    assert.equal(a.onFinal('archive it', {}, 0).commit, undefined);
    assert.deepEqual(a.tick(699), {});
    assert.deepEqual(a.tick(700), { commit: 'archive it' });
  });

  await test('assembler: wordless finals are discarded; an empty final after a cancelled hold resumes the hold', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    assert.deepEqual(a.onFinal('...', {}, 0), { discard: true });
    a.onFinal('Reply saying', {}, 100);
    a.onInterim('uh', 300);
    const out = a.onFinal('', {}, 900);
    assert.equal(out.display, 'Reply saying');
    assert.deepEqual(a.tick(1600), { commit: 'Reply saying' });
  });

  // Reviewer finding 5: after a tap the REST of that provider turn is ignored, not only the words visible at the tap.
  await test('assembler: tap-to-send commits what is on screen; the rest of that provider turn is skipped until its end (or 1.5 s of silence)', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    a.onInterim('Snooze it until Monday', 0);
    assert.deepEqual(a.forceCommit(100), { commit: 'Snooze it until Monday' });
    assert.equal(a.swallow(false, 300), true); // "Snooze it until Monday morning" — words that were still on their way
    assert.equal(a.swallow(false, 900), true);
    assert.equal(a.swallow(true, 1400), true); // the provider's EndOfTurn closes the skipped turn…
    assert.equal(a.swallow(false, 1500), false); // …and the next thing heard is a new utterance
    assert.deepEqual(a.onInterim('Archive it', 1500), { display: 'Archive it', holdCancelled: false });

    // a provider that never ends the turn: 1.5 s without activity is the end
    const b = new UtteranceAssembler(profileFor('elevenlabs-scribe'));
    b.onInterim('Archive it', 0);
    b.forceCommit(0);
    assert.equal(b.swallow(false, 1400), true);
    assert.equal(b.swallow(false, 2800), true); // still the same stream of partials (activity 1.4 s apart)
    assert.equal(b.swallow(false, 4300), false);

    // tap during a hold: the provider turn had already ended, nothing to skip
    const c = new UtteranceAssembler(profileFor('deepgram-flux'));
    c.onFinal('Archive it, and', {}, 0);
    assert.deepEqual(c.forceCommit(200), { commit: 'Archive it, and' });
    assert.equal(c.swallow(false, 300), false);
  });

  await test('assembler: text is never rewritten — a prefix that was waiting is joined, an abandoned utterance is skipped', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    a.prefix('Tomorrow.');
    assert.equal(a.onInterim('morning please', 0).display, 'Tomorrow. morning please');
    assert.deepEqual(a.onFinal('morning please.', {}, 400), { commit: 'Tomorrow. morning please.' });
    const b = new UtteranceAssembler(profileFor('deepgram-flux'));
    b.onInterim('Archive th', 0);
    b.abandon(100); // a typed turn replaced it
    assert.equal(b.active, false);
    assert.equal(b.swallow(false, 300), true);
    assert.equal(b.swallow(true, 700), true);
    assert.equal(b.swallow(false, 800), false);
  });

  await test('assembler: text with no provider activity for 5 s is committed (stale socket)', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    a.onInterim('Archive it', 0);
    assert.equal(a.deadline, 5000);
    assert.deepEqual(a.tick(4999), {});
    assert.deepEqual(a.tick(5000), { commit: 'Archive it' });
  });

  // ── barge-in / echo / stop words ──────────────────────────────────────────
  const { words } = await load('src/lib/voice/text.ts');
  /** What the agent played: one word every `gap` ms, the last one at `end`; judged at `now`. */
  function ref(sentence, { end = 10_000, gap = 300, now = end + 200, active = true } = {}) {
    const w = words(sentence);
    return { active, now, words: w.map((word, i) => ({ word, at: end - (w.length - 1 - i) * gap })) };
  }
  const busy = { agentBusy: true, agentAudible: true, voiceInterrupt: true, echo: null, echoTurn: false };
  const quiet = { agentBusy: false, agentAudible: false, voiceInterrupt: true, echo: null, echoTurn: false };
  const INTRO = 'Archived the Klarna promo. Next up is a note from Parth Nikumbh about Thanksgiving';

  await test('echo: an in-order run of what is being played is ignored; a bag of the same words is not', () => {
    const echo = ref(INTRO);
    assert.deepEqual(barge.admit('from Parth Nikumbh about Thanksgiving', { ...busy, echo }), { admit: false, reason: 'echo' });
    assert.deepEqual(barge.admit('next up is a note from part nickum about banks giving', { ...busy, echo }), { admit: false, reason: 'echo' }); // mis-heard, same run
    assert.deepEqual(barge.admit('Thanksgiving', { ...busy, echo }), { admit: false, reason: 'echo' });
    // the same words out of order are somebody talking
    assert.equal(barge.admit('Thanksgiving note from Klarna', { ...busy, echo }).admit, true);
    // a command word the agent did not just say, or words of the user's own after the echo, get through
    assert.equal(barge.admit('a note from Parth skip', { ...busy, echo }).admit, true);
    assert.equal(barge.admit('about Thanksgiving who else is coming', { ...busy, echo }).admit, true);
    assert.equal(barge.admit('about Thanksgiving not now', { ...busy, echo }).admit, true);
  });

  await test('echo: only words played a moment ago count — "Archive it." after "Archived. Next up…" is the user (reviewer finding 1)', () => {
    // "Archived" was played 4 s ago; the agent is still talking about the next email.
    const echo = ref(INTRO);
    for (const said of ['Archive', 'Archive it', 'Archive it.', 'Archive the Klarna one']) {
      const verdict = barge.admit(said, { ...busy, echo });
      assert.equal(verdict.admit, true, said);
    }
    assert.equal(barge.isEcho(words('Archive it'), echo), false);
    // and the long sentence's own early words ("reply", "send", "no") cannot age out and interrupt it:
    const long = ref('Want me to reply, or should I send a quick no? It is a long note, so I can also just read the first part of it to you now');
    assert.deepEqual(barge.admit('want me to reply or should I send a quick no it is a long note so I can also just read the first part of it to you now', { ...busy, echo: long }), { admit: false, reason: 'echo' });
    assert.deepEqual(barge.admit('read the first part of it to you now', { ...busy, echo: long }), { admit: false, reason: 'echo' });
    // Even inside a provider turn that began as echo (sticky), a word the agent said 8 s ago is the user's.
    const stretch = ref('Archived. Want me to reply, or should I send a quick no? It is a long note, so I can also just read the first part of it to you now');
    assert.equal(barge.isEcho(words('Archive'), stretch, { sticky: true, strict: true }), false);
    assert.equal(barge.isEcho(words('first part of it to you now'), { ...stretch, now: stretch.now + 2500 }, { sticky: true, final: true }), true); // its own late final still is
  });

  await test('echo while reading (Dec 2026): a misheard tail of the agent\'s own recent words, and a long run the recogniser delivers late, are still its echo', () => {
    const READ = "I'd suggest dropping the March visit; the April one is the better of the two. Let me know if anything here doesn't work";
    const echo = ref(READ);
    // the partial's last words, revised as audio comes in: "…is thes the of the" — words it just said
    assert.deepEqual(barge.admit("I'd suggest dropping the March visit the April one is thes the of the", { ...busy, echo }), { admit: false, reason: 'echo' });
    // …but the user's own words after the echo still get through
    assert.equal(barge.admit('the April one is the better of the two wait who booked it', { ...busy, echo }).admit, true);
    assert.equal(barge.admit('the April one is the better of the two which trip', { ...busy, echo }).admit, true);
    // a long run of what was played seconds ago (a lagging recogniser: "one" was played 7 s before) is echo while the voice still plays…
    const later = { ...echo, now: echo.now + 3000 };
    assert.deepEqual(barge.admit("I'd suggest dropping the March visit the April one", { ...busy, echo: later }), { admit: false, reason: 'echo' });
    // …a short one is not (it could be the user quoting it), nor anything once the voice has stopped (strict)
    assert.equal(barge.isEcho(words('the March visit'), later), false);
    assert.equal(barge.isEcho(words("I'd suggest dropping the March visit the April one"), later, { strict: true }), false);
  });

  await test('echo: when the agent is silent NOTHING is filtered; in the 1.2 s tail short text must match word for word', () => {
    // silent: the reference is not even consulted
    const stale = ref('Archived.', { end: 10_000, now: 12_000, active: false });
    for (const said of ['Archive.', 'Archive it.', 'Archived', 'Snooze it until Monday.']) {
      assert.deepEqual(barge.admit(said, { ...quiet, echo: stale }), { admit: true, stop: false, bargeIn: false }, said);
    }
    // tail (audio stopped 0.6 s ago): "Archive it." is not "Archived." — the user is answering
    const tail = ref('Archived.', { end: 10_000, now: 10_900 });
    assert.deepEqual(barge.admit('Archive it.', { ...quiet, echo: tail }), { admit: true, stop: false, bargeIn: false });
    assert.deepEqual(barge.admit('Snooze it until Monday.', { ...quiet, echo: tail }), { admit: true, stop: false, bargeIn: false });
    assert.deepEqual(barge.admit('Archived.', { ...quiet, echo: tail }), { admit: false, reason: 'echo' }); // the speaker's last word arriving late
    // a late FINAL of an echoed sentence is still echo once its interims were (sticky per provider turn)
    const late = ref(INTRO, { end: 10_000, now: 13_500, active: false });
    assert.deepEqual(barge.admit('Next up is a note from Parth Nikumbh about Thanksgiving.', { ...quiet, echo: late, echoTurn: true, final: true }), { admit: false, reason: 'echo' });
    assert.equal(barge.admit('Next up is a note from Parth Nikumbh about Thanksgiving.', { ...quiet, echo: late }).admit, true);
  });

  await test('barge-in needs two words, or one command word — short answers are command words (reviewer finding 9)', () => {
    assert.deepEqual(barge.admit('Hmm', busy), { admit: false, reason: 'too_short' });
    assert.deepEqual(barge.admit('Tomorrow', busy), { admit: false, reason: 'too_short' });
    assert.deepEqual(barge.admit('Not now', busy), { admit: true, stop: false, bargeIn: true });
    for (const w of ['Skip', 'Archive', 'Yes', 'Sure', 'Correct', 'Thanks', 'No', 'Nope']) {
      assert.deepEqual(barge.admit(w, busy), { admit: true, stop: false, bargeIn: true }, w);
      assert.equal(barge.isCommandWord(w.toLowerCase()), true, w);
    }
    // VOICE-UX L17: while the voice is audible, backchannel does not stop it ("ok", "yeah", "mm", "alright")…
    for (const w of ['Yeah', 'Okay', 'OK', 'Yep', 'Alright', 'Mm', 'Yeah okay', 'Mm-hm right']) assert.deepEqual(barge.admit(w, busy), { admit: false, reason: 'too_short' }, w);
    assert.equal(barge.admit('Yeah but who is Dana', busy).admit, true, 'two real words');
    // …while it thinks (nothing audible) a short answer still counts (reviewer finding 9).
    for (const w of ['Yeah', 'Okay', 'Right']) assert.deepEqual(barge.admit(w, { ...busy, agentAudible: false }), { admit: true, stop: false, bargeIn: true }, w);
    // idle agent: any word starts an utterance, and it is not a barge-in
    assert.deepEqual(barge.admit('Tomorrow', quiet), { admit: true, stop: false, bargeIn: false });
  });

  await test('"Interrupt by voice" off: nothing interrupts audible speech (tap instead), but thinking can be interrupted', () => {
    assert.deepEqual(barge.admit('Skip this one', { ...busy, voiceInterrupt: false }), { admit: false, reason: 'voice_interrupt_off' });
    assert.equal(barge.admit('Skip this one', { ...busy, agentAudible: false, voiceInterrupt: false }).admit, true);
  });

  await test('stop words', () => {
    for (const s of ['Stop', 'stop.', 'Okay, stop', 'Wait', 'hold on', 'Pause', 'quiet please', 'Wait a second', 'Stop reading']) assert.equal(barge.isStopOnly(s), true, s);
    for (const s of ['Stop. Skip this one.', 'Wait, what did she say?', 'No', "Don't stop", 'Archive it']) assert.equal(barge.isStopOnly(s), false, s);
    assert.equal(barge.leadingStopWords(['stop', 'skip', 'this']), 1);
    assert.equal(barge.leadingStopWords(['okay', 'hold', 'on']), 3);
    assert.equal(barge.leadingStopWords(["don't", 'stop']), 0);
    assert.equal(barge.admit('Stop', busy).stop, true);
  });

  // ── stop while a send is pending (reviewer finding 2) ──────────────────────
  const { SendGuard } = await load('src/lib/voice/send-guard.ts');

  await test('cancel phrases: stop words, "no", "cancel", "undo", "don\'t send" call a pending send off', () => {
    for (const s of ['Stop!', 'Wait', 'No', 'Nope', 'Cancel that', 'Undo', "Don't send it", 'Oh no', 'Hold on', 'Please stop', 'No, change the subject']) assert.equal(barge.startsWithCancel(s), true, s);
    for (const s of ['Now send it', 'Archive it', 'Yes', 'Not yet maybe', 'Say undo to take it back']) assert.equal(barge.startsWithCancel(s), false, s);
    for (const s of ['No.', 'Cancel that.', "Don't send it", 'Undo', 'Wait, stop', "No, don't send that yet", 'Undo that please']) assert.equal(barge.isCancelOnly(s), true, s);
    for (const s of ['No, change the subject', 'Undo and archive it', 'Wait, who is it to?']) assert.equal(barge.isCancelOnly(s), false, s);
  });

  await test('send guard: "Stop!" / "Wait" while a send is pending undoes it at once, on interim text, exactly once per utterance', async () => {
    const state = { pending: true, undos: 0 };
    const guard = new SendGuard({
      pending: () => state.pending,
      undo: async () => {
        state.undos += 1;
        state.pending = false; // send_cancelled arrived
      },
    });
    assert.equal(guard.heard('Archive'), false);
    assert.equal(state.undos, 0);
    assert.equal(guard.heard('Wait'), true); // interim text: no final, no model, no server turn needed
    assert.equal(state.undos, 1);
    assert.ok(guard.inFlight);
    assert.equal(guard.heard('Wait no'), true);
    assert.equal(guard.finish('Wait, no.', true), false); // the undo was the whole answer: nothing goes to the brain
    assert.equal(state.undos, 1);
    await guard.inFlight;
    assert.equal(guard.inFlight, null);

    // the user goes on: the send is undone first, then the utterance is sent verbatim
    state.pending = true;
    assert.equal(guard.heard('No'), true);
    assert.equal(guard.finish('No, change the subject to Friday.', true), true);
    assert.equal(state.undos, 2);

    // "Stop." (handled locally: send=false) still undoes when it only arrives as a final
    state.pending = true;
    assert.equal(guard.finish('Stop.', false), false);
    assert.equal(state.undos, 3);

    // a failing undo never throws into the engine
    state.pending = true;
    const failing = new SendGuard({ pending: () => true, undo: () => Promise.reject(new Error('offline')) });
    assert.equal(failing.heard('Undo'), true);
    await failing.inFlight;
  });

  await test('send guard: outside a pending send stop words behave as before, and "No." goes to the brain', () => {
    let undos = 0;
    const guard = new SendGuard({ pending: () => false, undo: async () => void (undos += 1) });
    assert.equal(guard.heard('Stop'), false);
    assert.equal(guard.finish('Stop.', false), false);
    assert.equal(guard.finish('No.', true), true);
    assert.equal(undos, 0);
    // an utterance that was dropped does not leak its state into the next one
    const pending = { on: true };
    const g = new SendGuard({ pending: () => pending.on, undo: async () => void (undos += 1) });
    assert.equal(g.heard('Wait'), true);
    g.drop();
    pending.on = false;
    assert.equal(g.finish('Archive it.', true), true);
    assert.equal(undos, 1);
  });

  // The engine's userFinal, in miniature: the reader's control words first ask the guard (M2).
  const finalOf = (guard, text, local) => (guard.consumeLocal(text, local) ? 'local' : guard.finish(text, true) ? 'brain' : 'undo-only');
  const readerWords = () => {
    const heard = [];
    return { heard, local: (text) => (/^(stop|pause|go on|wait)\b/i.test(text.trim()) ? (heard.push(text), true) : false) };
  };

  await test('M2: a control word while a send is pending (final only) calls the SEND off, never the reader; then a second send', async () => {
    const state = { pending: true, undos: 0 };
    const guard = new SendGuard({ pending: () => state.pending, undo: async () => void ((state.undos += 1), (state.pending = false)) });
    const reader = readerWords();
    assert.equal(finalOf(guard, 'Stop.', reader.local), 'undo-only');
    assert.equal(state.undos, 1);
    assert.deepEqual(reader.heard, [], 'the reader never saw it');
    await guard.inFlight;
    // nothing pending now: the same word is the reader's again
    assert.equal(finalOf(guard, 'Stop.', reader.local), 'local');
    assert.deepEqual(reader.heard, ['Stop.']);
    // a second send goes out and is called off the same way
    state.pending = true;
    assert.equal(finalOf(guard, 'Wait.', reader.local), 'undo-only');
    assert.equal(state.undos, 2);
    assert.deepEqual(reader.heard, ['Stop.']);
    await guard.inFlight;
    assert.equal(finalOf(guard, 'Send it again.', reader.local), 'brain');
  });

  await test('M2: with an interim "stop" the send is called off on the interim; the final is neither the reader\'s nor a new undo; the next utterance is clean', async () => {
    const state = { pending: true, undos: 0 };
    const guard = new SendGuard({ pending: () => state.pending, undo: async () => void ((state.undos += 1), (state.pending = false)) });
    const reader = readerWords();
    assert.equal(guard.heard('Stop'), true);
    await guard.inFlight;
    assert.equal(state.pending, false, 'the undo is through before the final');
    assert.equal(finalOf(guard, 'Stop.', reader.local), 'undo-only');
    assert.equal(state.undos, 1);
    assert.deepEqual(reader.heard, []);
    // the guard was reset by the final: "pause" is the reader's now
    assert.equal(finalOf(guard, 'Pause.', reader.local), 'local');
    // a control word consumed locally resets the guard as well (drop): a second send can be stopped
    state.pending = true;
    assert.equal(guard.heard('Wait'), true);
    assert.equal(finalOf(guard, 'Wait, no.', reader.local), 'undo-only');
    assert.equal(state.undos, 2);
  });

  await test('M2: while a send is pending a non-cancel control word ("go on") goes to the brain, not the reader', () => {
    const guard = new SendGuard({ pending: () => true, undo: async () => undefined });
    const reader = readerWords();
    assert.equal(finalOf(guard, 'Go on.', reader.local), 'brain');
    assert.deepEqual(reader.heard, []);
  });

  // ── turn manager ──────────────────────────────────────────────────────────
  function manager(opts = {}) {
    const clock = { t: 0 };
    const agent = { ref: null };
    const m = new TurnManager({ now: () => clock.t, echoReference: () => (agent.ref ? { ...agent.ref, now: clock.t } : null) }, { profile: profileFor(opts.provider ?? 'deepgram-flux'), voiceInterrupt: opts.voiceInterrupt ?? true });
    m.handle({ type: 'connect' });
    m.handle({ type: 'ready' });
    return { m, clock, agent };
  }
  const speaking = (x) => {
    x.m.handle({ type: 'turnStarted' });
    x.m.handle({ type: 'speech', pending: true, audible: true });
  };
  const types = (effects) => effects.map((e) => e.type);

  await test('deriveState covers every state', () => {
    const base = { phase: 'live', hearing: false, turnActive: false, tools: 0, speechPending: false, audible: false };
    assert.equal(deriveState({ ...base, phase: 'idle' }), 'idle');
    assert.equal(deriveState({ ...base, phase: 'connecting' }), 'connecting');
    assert.equal(deriveState({ ...base, phase: 'paused' }), 'paused');
    assert.equal(deriveState({ ...base, phase: 'error' }), 'error');
    assert.equal(deriveState(base), 'listening');
    assert.equal(deriveState({ ...base, turnActive: true }), 'thinking');
    assert.equal(deriveState({ ...base, turnActive: true, tools: 1 }), 'acting');
    assert.equal(deriveState({ ...base, speechPending: true }), 'thinking');
    assert.equal(deriveState({ ...base, turnActive: true, tools: 1, audible: true }), 'speaking');
    assert.equal(deriveState({ ...base, audible: true, hearing: true }), 'hearing');
  });

  await test('turn manager: listening → hearing (interim) → final sent with exactly the displayed text → thinking → acting → speaking → listening', () => {
    const { m, clock } = manager();
    assert.equal(m.state, 'listening');
    assert.deepEqual(m.handle({ type: 'sttInterim', text: 'Archive' }), [{ type: 'userInterim', text: 'Archive' }, { type: 'state', state: 'hearing' }]);
    clock.t = 300;
    assert.deepEqual(m.handle({ type: 'sttInterim', text: 'Archive it' }), [{ type: 'userInterim', text: 'Archive it' }]);
    clock.t = 600;
    assert.deepEqual(m.handle({ type: 'sttFinal', text: 'Archive it.' }), [{ type: 'userFinal', text: 'Archive it.', send: true }, { type: 'state', state: 'listening' }]);
    assert.deepEqual(m.handle({ type: 'turnStarted' }), [{ type: 'state', state: 'thinking' }]);
    assert.deepEqual(m.handle({ type: 'toolStarted' }), [{ type: 'state', state: 'acting' }]);
    assert.deepEqual(m.handle({ type: 'toolFinished' }), [{ type: 'state', state: 'thinking' }]);
    assert.deepEqual(m.handle({ type: 'speech', pending: true, audible: true }), [{ type: 'state', state: 'speaking' }]);
    assert.deepEqual(m.handle({ type: 'turnEnded' }), []);
    assert.deepEqual(m.handle({ type: 'speech', pending: false, audible: false }), [{ type: 'state', state: 'listening' }]);
  });

  await test('turn manager: a held final is sent by the tick at the deadline', () => {
    const { m, clock } = manager();
    m.handle({ type: 'sttInterim', text: 'Archive it, and' });
    clock.t = 100;
    assert.deepEqual(types(m.handle({ type: 'sttFinal', text: 'Archive it, and' })), ['userInterim']);
    assert.equal(m.deadline(), 800);
    clock.t = 800;
    assert.deepEqual(m.handle({ type: 'tick' }), [{ type: 'userFinal', text: 'Archive it, and', send: true }, { type: 'state', state: 'listening' }]);
  });

  await test('turn manager: wordless and filler-only finals never reach the server', () => {
    const { m, clock } = manager();
    assert.deepEqual(m.handle({ type: 'sttFinal', text: '...' }), []);
    m.handle({ type: 'sttInterim', text: 'Hmm' });
    assert.deepEqual(m.handle({ type: 'sttFinal', text: 'Hmm.' }), [{ type: 'userDiscard', reason: 'garbage' }, { type: 'state', state: 'listening' }]);
    // "Um." ends with a period: it is complete (finding 8) — and it is filler, so it is dropped at once, not held.
    m.handle({ type: 'sttInterim', text: 'Um' });
    assert.deepEqual(m.handle({ type: 'sttFinal', text: 'Um.' }), [{ type: 'userDiscard', reason: 'garbage' }, { type: 'state', state: 'listening' }]);
    // "Um" with no punctuation looks like the start of something: held, and dropped when nothing follows.
    m.handle({ type: 'sttInterim', text: 'Um' });
    assert.deepEqual(m.handle({ type: 'sttFinal', text: 'Um' }), [{ type: 'userInterim', text: 'Um' }]);
    clock.t = 700;
    assert.deepEqual(m.handle({ type: 'tick' }), [{ type: 'userDiscard', reason: 'garbage' }, { type: 'state', state: 'listening' }]);
  });

  await test('turn manager: echo is ignored (and traced); a barge-in interrupts first and the words are shown and sent VERBATIM', () => {
    const x = manager();
    speaking(x);
    x.clock.t = 10_200;
    x.agent.ref = ref('Archived Klarna. Next up is Parth about Thanksgiving');
    assert.deepEqual(x.m.handle({ type: 'sttInterim', text: 'next up is Parth' }), [{ type: 'ignored', reason: 'echo', text: 'next up is Parth', final: false }]);
    assert.equal(x.m.state, 'speaking');
    // The user talks over it: nothing is stripped — the turn is either all echo or sent as heard.
    const heard = 'next up is Parth about Thanksgiving snooze till Monday';
    assert.deepEqual(x.m.handle({ type: 'sttInterim', text: heard }), [
      { type: 'interrupt', reason: 'voice' },
      { type: 'userInterim', text: heard },
      { type: 'state', state: 'hearing' },
    ]);
    assert.deepEqual(x.m.handle({ type: 'sttFinal', text: 'Next up is Parth about Thanksgiving. Snooze till Monday.' })[0], {
      type: 'userFinal',
      text: 'Next up is Parth about Thanksgiving. Snooze till Monday.',
      send: true,
    });
  });

  await test('turn manager: a long agent sentence leaking into the mic never interrupts itself — interims and the late final are all echo', () => {
    const x = manager();
    speaking(x);
    const sentence = 'Want me to reply, or should I send a quick no? It is a long note, so I can also just read the first part of it to you now';
    const spoken = words(sentence);
    const effects = [];
    // The provider's cumulative interim grows as the agent talks (one word per 300 ms, heard 250 ms late).
    for (let n = 3; n <= spoken.length; n += 3) {
      x.clock.t = 1000 + n * 300 + 250;
      x.agent.ref = { active: true, words: spoken.slice(0, n).map((word, i) => ({ word, at: 1000 + (i + 1) * 300 })) };
      effects.push(...x.m.handle({ type: 'sttInterim', text: spoken.slice(0, n).join(' ') }));
    }
    assert.ok(effects.length >= 8);
    assert.ok(effects.every((e) => e.type === 'ignored' && e.reason === 'echo'), JSON.stringify(effects.filter((e) => e.type !== 'ignored')));
    assert.equal(x.m.state, 'speaking');
    // The agent finishes; the provider's end-of-turn comes 2.5 s later — outside the tail, still this echoed turn.
    x.m.handle({ type: 'turnEnded' });
    x.m.handle({ type: 'speech', pending: false, audible: false });
    x.clock.t += 2500;
    x.agent.ref = { ...x.agent.ref, active: false };
    assert.deepEqual(x.m.handle({ type: 'sttFinal', text: `${sentence}.` }), [{ type: 'ignored', reason: 'echo', text: `${sentence}.`, final: true }]);
    assert.equal(x.m.state, 'listening');
    // …and the next thing the user says is theirs, word for word, even though the agent said the same words.
    x.clock.t += 400;
    assert.deepEqual(x.m.handle({ type: 'sttInterim', text: 'Reply' }), [{ type: 'userInterim', text: 'Reply' }, { type: 'state', state: 'hearing' }]);
    assert.deepEqual(x.m.handle({ type: 'sttFinal', text: 'Reply no.' })[0], { type: 'userFinal', text: 'Reply no.', send: true });
  });

  await test('turn manager: "Archive it." right after the agent said "Archived." is sent verbatim; so are "Archive." and "Snooze it until Monday."', () => {
    // 0.5 s after the audio stopped (inside the echo tail)
    const a = manager();
    a.clock.t = 10_800;
    a.agent.ref = ref('Archived.', { end: 10_000 });
    assert.deepEqual(a.m.handle({ type: 'sttInterim', text: 'Archive it' }), [{ type: 'userInterim', text: 'Archive it' }, { type: 'state', state: 'hearing' }]);
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Archive it.' }), [{ type: 'userFinal', text: 'Archive it.', send: true }, { type: 'state', state: 'listening' }]);
    // the agent is silent (tail over): nothing at all is filtered
    for (const said of ['Archive.', 'Archived.', 'Snooze it until Monday.']) {
      const b = manager();
      b.clock.t = 12_000;
      b.agent.ref = ref('Archived. Snoozed it until Monday.', { end: 10_000, active: false });
      assert.deepEqual(b.m.handle({ type: 'sttFinal', text: said }), [{ type: 'userFinal', text: said, send: true }], said);
    }
  });

  await test('turn manager: "stop" on INTERIM text stops speech with no server turn; "Stop. Skip this one." is sent', () => {
    const a = manager();
    speaking(a);
    assert.deepEqual(a.m.handle({ type: 'sttInterim', text: 'Stop' }), [{ type: 'interrupt', reason: 'stopword' }, { type: 'userInterim', text: 'Stop' }, { type: 'state', state: 'hearing' }]);
    a.m.handle({ type: 'turnEnded' });
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Stop.' }), [{ type: 'userFinal', text: 'Stop.', send: false }, { type: 'state', state: 'listening' }]);

    const b = manager();
    speaking(b);
    b.m.handle({ type: 'sttInterim', text: 'Stop' });
    b.m.handle({ type: 'turnEnded' });
    assert.deepEqual(b.m.handle({ type: 'sttFinal', text: 'Stop. Skip this one.' })[0], { type: 'userFinal', text: 'Stop. Skip this one.', send: true });

    // Scribe commits "Stop." and "Skip this one." separately: the first is local, the second is a turn.
    const c = manager({ provider: 'elevenlabs-scribe' });
    speaking(c);
    c.m.handle({ type: 'sttInterim', text: 'Stop' });
    c.m.handle({ type: 'turnEnded' });
    assert.deepEqual(c.m.handle({ type: 'sttFinal', text: 'Stop.' })[0], { type: 'userFinal', text: 'Stop.', send: false });
    c.m.handle({ type: 'sttInterim', text: 'Skip this' });
    assert.deepEqual(c.m.handle({ type: 'sttFinal', text: 'Skip this one.' })[0], { type: 'userFinal', text: 'Skip this one.', send: true });
  });

  await test('turn manager: stop while a send is pending — the agent\'s own "say undo" is echo, the user\'s "Stop" undoes at once', async () => {
    const x = manager();
    speaking(x);
    x.clock.t = 10_200;
    x.agent.ref = ref('Sent to Dana. Say undo to take it back');
    let undos = 0;
    const guard = new SendGuard({ pending: () => undos === 0, undo: async () => void (undos += 1) });
    const feed = (input) => {
      const sent = [];
      for (const effect of x.m.handle(input)) {
        if (effect.type === 'userInterim') guard.heard(effect.text);
        if (effect.type === 'userFinal' && guard.finish(effect.text, effect.send)) sent.push(effect.text);
      }
      return sent;
    };
    feed({ type: 'sttInterim', text: 'say undo to take it' });
    feed({ type: 'sttFinal', text: 'Say undo to take it back.' });
    assert.equal(undos, 0); // the speaker saying "undo" is not the user
    x.clock.t = 11_400;
    feed({ type: 'sttInterim', text: 'Stop' });
    assert.equal(undos, 1); // before any final
    assert.deepEqual(feed({ type: 'sttFinal', text: 'Stop!' }), []);
    assert.equal(undos, 1);
  });

  await test('turn manager: a short final over the agent is never dropped silently — it counts if the agent goes quiet within 1.5 s, else it is traced', () => {
    const a = manager();
    speaking(a);
    assert.deepEqual(a.m.handle({ type: 'sttInterim', text: 'Tomorrow' }), [{ type: 'ignored', reason: 'too_short', text: 'Tomorrow', final: false }]);
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Tomorrow.' }), []); // kept, not dropped
    assert.equal(a.m.deadline(), 1500);
    assert.equal(a.m.state, 'speaking');
    a.clock.t = 900;
    a.m.handle({ type: 'turnEnded' });
    assert.deepEqual(a.m.handle({ type: 'speech', pending: false, audible: false }), [{ type: 'userFinal', text: 'Tomorrow.', send: true }, { type: 'state', state: 'listening' }]);
    assert.equal(a.m.deadline(), null);

    // the agent keeps talking: after 1.5 s the word is given up — with a trace
    const b = manager();
    speaking(b);
    b.m.handle({ type: 'sttFinal', text: 'Tomorrow.' });
    b.clock.t = 1499;
    assert.deepEqual(b.m.handle({ type: 'tick' }), []);
    b.clock.t = 1500;
    assert.deepEqual(b.m.handle({ type: 'tick' }), [{ type: 'ignored', reason: 'too_short', text: 'Tomorrow.', final: true }]);

    // the user goes on within the window: the kept word is the start of the utterance
    const c = manager();
    speaking(c);
    c.m.handle({ type: 'sttFinal', text: 'Tomorrow.' });
    c.clock.t = 600;
    assert.deepEqual(c.m.handle({ type: 'sttInterim', text: 'morning please' }), [
      { type: 'interrupt', reason: 'voice' },
      { type: 'userInterim', text: 'Tomorrow. morning please' },
      { type: 'state', state: 'hearing' },
    ]);

    // "No." is a command word: it interrupts at once. "Yeah." over the audible voice is backchannel (L17):
    // it does not stop the voice, and still answers if the agent stops within the window.
    const d = manager();
    speaking(d);
    assert.deepEqual(types(d.m.handle({ type: 'sttFinal', text: 'No.' })), ['interrupt', 'userFinal', 'state']);
    const e = manager();
    speaking(e);
    assert.deepEqual(e.m.handle({ type: 'sttFinal', text: 'Yeah.' }), []);
    e.clock.t = 700;
    e.m.handle({ type: 'turnEnded' });
    assert.deepEqual(types(e.m.handle({ type: 'speech', pending: false, audible: false })), ['userFinal', 'state']);
  });

  await test('turn manager: with voice interrupt off nothing interrupts while audible; tap does', () => {
    const b = manager({ voiceInterrupt: false });
    speaking(b);
    assert.deepEqual(types(b.m.handle({ type: 'sttInterim', text: 'Skip this one' })), ['ignored']);
    assert.deepEqual(b.m.handle({ type: 'tap' }), [{ type: 'interrupt', reason: 'tap' }, { type: 'state', state: 'thinking' }]);
  });

  await test('turn manager: tap while hearing sends what is shown now and skips the rest of that provider turn; tap while thinking interrupts', () => {
    const a = manager();
    a.m.handle({ type: 'sttInterim', text: 'Snooze it till Monday' });
    assert.deepEqual(a.m.handle({ type: 'tap' }), [{ type: 'forceEndOfTurn' }, { type: 'userFinal', text: 'Snooze it till Monday', send: true }, { type: 'state', state: 'listening' }]);
    a.clock.t = 300;
    assert.deepEqual(a.m.handle({ type: 'sttInterim', text: 'Snooze it till Monday morning at nine' }), []); // not a second utterance ("morning at nine")
    a.clock.t = 800;
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Snooze it till Monday morning at nine.' }), []);
    a.clock.t = 1200;
    assert.deepEqual(a.m.handle({ type: 'sttInterim', text: 'Thanks' }), [{ type: 'userInterim', text: 'Thanks' }, { type: 'state', state: 'hearing' }]);

    const b = manager();
    b.m.handle({ type: 'turnStarted' });
    assert.deepEqual(b.m.handle({ type: 'tap' }), [{ type: 'interrupt', reason: 'tap' }]);
  });

  // Reviewer finding 12: a typed or navigation turn replaces what the user was saying.
  await test('turn manager: reset drops the half-heard utterance, anything kept for later, and the rest of that provider turn', () => {
    const a = manager();
    a.m.handle({ type: 'sttInterim', text: 'Archive th' });
    assert.deepEqual(a.m.handle({ type: 'reset' }), [{ type: 'userDiscard', reason: 'replaced' }, { type: 'state', state: 'listening' }]);
    assert.equal(a.m.liveText, '');
    a.clock.t = 200;
    assert.deepEqual(a.m.handle({ type: 'sttInterim', text: 'Archive this one' }), []);
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Archive this one.' }), []); // not sent on top of the typed turn
    a.clock.t = 900;
    assert.deepEqual(types(a.m.handle({ type: 'sttInterim', text: 'Skip' })), ['userInterim', 'state']);

    const b = manager();
    speaking(b);
    b.m.handle({ type: 'sttFinal', text: 'Tomorrow.' }); // kept for 1.5 s
    assert.deepEqual(b.m.handle({ type: 'reset' }), []);
    b.m.handle({ type: 'turnEnded' });
    assert.deepEqual(b.m.handle({ type: 'speech', pending: false, audible: false }), [{ type: 'state', state: 'listening' }]); // not replayed
  });

  await test('turn manager: pause drops a half-heard utterance and goes to paused', () => {
    const { m } = manager();
    m.handle({ type: 'sttInterim', text: 'Archive' });
    assert.deepEqual(m.handle({ type: 'pause' }), [{ type: 'userDiscard', reason: 'empty' }, { type: 'state', state: 'paused' }]);
    assert.deepEqual(m.handle({ type: 'sttInterim', text: 'it' }), []);
  });
}
