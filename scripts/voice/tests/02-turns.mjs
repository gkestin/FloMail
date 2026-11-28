/** assembler.ts, barge.ts, turn-manager.ts: end of turn, holds, merge, barge-in, echo, stop words, garbage. */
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

  await test('assembler: tap-to-send commits what is on screen and drops the late provider final', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    a.onInterim('Snooze it until Monday', 0);
    assert.deepEqual(a.forceCommit(), { commit: 'Snooze it until Monday' });
    assert.deepEqual(a.onInterim('Snooze it until Monday', 200), {}); // same words again: nothing new
    assert.deepEqual(a.onFinal('Snooze it until Monday.', {}, 900), { discard: true });
    // …but words spoken after the tap are a new utterance
    const b = new UtteranceAssembler(profileFor('deepgram-flux'));
    b.onInterim('Archive it', 0);
    b.forceCommit();
    assert.deepEqual(b.onFinal('Archive it. Then read the next one.', {}, 2000), { commit: 'Then read the next one.' });
  });

  await test('assembler: text with no provider activity for 5 s is committed (stale socket)', () => {
    const a = new UtteranceAssembler(profileFor('deepgram-flux'));
    a.onInterim('Archive it', 0);
    assert.equal(a.deadline, 5000);
    assert.deepEqual(a.tick(4999), {});
    assert.deepEqual(a.tick(5000), { commit: 'Archive it' });
  });

  // ── barge-in / echo / stop words ──────────────────────────────────────────
  const busy = { agentBusy: true, agentAudible: true, voiceInterrupt: true };

  await test('echo filter: text made only of what the agent just said is ignored', () => {
    const agentWords = ['archived', 'the', 'klarna', 'promo', 'next', 'up', 'parth', 'about', 'thanksgiving'];
    assert.deepEqual(barge.admit('next up Parth', { ...busy, agentWords }), { admit: false, reason: 'echo' });
    assert.deepEqual(barge.admit('Archive the Klarna', { ...busy, agentWords }), { admit: false, reason: 'echo' }); // "archive" ~ "archived"
    assert.deepEqual(barge.admit('about Thanksgiving', { agentBusy: false, agentAudible: false, voiceInterrupt: true, agentWords }), { admit: false, reason: 'echo' });
  });

  await test('barge-in needs two fresh words, or one command word', () => {
    const agentWords = ['want', 'me', 'to', 'read', 'it'];
    assert.deepEqual(barge.admit('Hmm', { ...busy, agentWords }), { admit: false, reason: 'too_short' });
    assert.equal(barge.admit('Skip', { ...busy, agentWords }).admit, true);
    assert.equal(barge.admit('Not now', { ...busy, agentWords }).admit, true);
    const mixed = barge.admit('read it snooze till Monday', { ...busy, agentWords });
    assert.deepEqual(mixed, { admit: true, echoPrefix: 2, stop: false, bargeIn: true });
    // idle agent: any fresh word starts an utterance, and it is not a barge-in
    assert.deepEqual(barge.admit('Yes', { agentBusy: false, agentAudible: false, voiceInterrupt: true, agentWords: [] }), { admit: true, echoPrefix: 0, stop: false, bargeIn: false });
  });

  await test('echo with a few mis-heard words is still echo; a command word or a real sentence gets through', () => {
    const agentWords = ['next', 'up', 'is', 'a', 'note', 'from', 'parth', 'nikumbh', 'about', 'thanksgiving'];
    assert.deepEqual(barge.admit('next up is a note from part nickum about banks giving', { ...busy, agentWords }), { admit: false, reason: 'echo' });
    assert.equal(barge.admit('a note from Parth skip', { ...busy, agentWords }).admit, true);
    assert.equal(barge.admit('about Thanksgiving who else is coming', { ...busy, agentWords }).admit, true);
  });

  await test('"Interrupt by voice" off: nothing interrupts audible speech (tap instead), but thinking can be interrupted', () => {
    assert.deepEqual(barge.admit('Skip this one', { ...busy, voiceInterrupt: false, agentWords: [] }), { admit: false, reason: 'voice_interrupt_off' });
    assert.equal(barge.admit('Skip this one', { agentBusy: true, agentAudible: false, voiceInterrupt: false, agentWords: [] }).admit, true);
  });

  await test('stop words', () => {
    for (const s of ['Stop', 'stop.', 'Okay, stop', 'Wait', 'hold on', 'Pause', 'quiet please', 'Wait a second', 'Stop reading']) assert.equal(barge.isStopOnly(s), true, s);
    for (const s of ['Stop. Skip this one.', 'Wait, what did she say?', 'No', "Don't stop", 'Archive it']) assert.equal(barge.isStopOnly(s), false, s);
    assert.equal(barge.leadingStopWords(['stop', 'skip', 'this']), 1);
    assert.equal(barge.leadingStopWords(['okay', 'hold', 'on']), 3);
    assert.equal(barge.leadingStopWords(["don't", 'stop']), 0);
    assert.equal(barge.admit('Stop', { ...busy, agentWords: [] }).stop, true);
  });

  // ── turn manager ──────────────────────────────────────────────────────────
  function manager(opts = {}) {
    const clock = { t: 0 };
    const agent = { words: [] };
    const m = new TurnManager({ now: () => clock.t, recentAgentWords: () => agent.words }, { profile: profileFor(opts.provider ?? 'deepgram-flux'), voiceInterrupt: opts.voiceInterrupt ?? true });
    m.handle({ type: 'connect' });
    m.handle({ type: 'ready' });
    return { m, clock, agent };
  }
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
    // "Um." looks like the start of something: it is held, and dropped when nothing follows.
    m.handle({ type: 'sttInterim', text: 'Um' });
    assert.deepEqual(m.handle({ type: 'sttFinal', text: 'Um.' }), [{ type: 'userInterim', text: 'Um.' }]);
    clock.t = 700;
    assert.deepEqual(m.handle({ type: 'tick' }), [{ type: 'userDiscard', reason: 'garbage' }, { type: 'state', state: 'listening' }]);
  });

  await test('turn manager: barge-in while speaking interrupts first, then shows the words; echo is ignored', () => {
    const { m, agent } = manager();
    m.handle({ type: 'turnStarted' });
    m.handle({ type: 'speech', pending: true, audible: true });
    agent.words = ['archived', 'klarna', 'next', 'up', 'is', 'parth', 'about', 'thanksgiving'];
    assert.deepEqual(m.handle({ type: 'sttInterim', text: 'next up is Parth' }), [{ type: 'ignored', reason: 'echo', text: 'next up is Parth' }]);
    assert.equal(m.state, 'speaking');
    const effects = m.handle({ type: 'sttInterim', text: 'Parth about snooze till Monday' });
    assert.deepEqual(effects, [
      { type: 'interrupt', reason: 'voice' },
      { type: 'userInterim', text: 'snooze till Monday' }, // the echoed prefix is neither shown nor sent
      { type: 'state', state: 'hearing' },
    ]);
    assert.deepEqual(m.handle({ type: 'sttFinal', text: 'Parth about snooze till Monday.' })[0], { type: 'userFinal', text: 'snooze till Monday.', send: true });
  });

  await test('turn manager: "stop" on INTERIM text stops speech with no server turn; "Stop. Skip this one." is sent', () => {
    const a = manager();
    a.m.handle({ type: 'turnStarted' });
    a.m.handle({ type: 'speech', pending: true, audible: true });
    assert.deepEqual(a.m.handle({ type: 'sttInterim', text: 'Stop' }), [{ type: 'interrupt', reason: 'stopword' }, { type: 'userInterim', text: 'Stop' }, { type: 'state', state: 'hearing' }]);
    a.m.handle({ type: 'turnEnded' });
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Stop.' }), [{ type: 'userFinal', text: 'Stop.', send: false }, { type: 'state', state: 'listening' }]);

    const b = manager();
    b.m.handle({ type: 'turnStarted' });
    b.m.handle({ type: 'speech', pending: true, audible: true });
    b.m.handle({ type: 'sttInterim', text: 'Stop' });
    b.m.handle({ type: 'turnEnded' });
    assert.deepEqual(b.m.handle({ type: 'sttFinal', text: 'Stop. Skip this one.' })[0], { type: 'userFinal', text: 'Stop. Skip this one.', send: true });
  });

  await test('turn manager: one non-command word does not interrupt; with voice interrupt off nothing does while audible', () => {
    const a = manager();
    a.m.handle({ type: 'turnStarted' });
    a.m.handle({ type: 'speech', pending: true, audible: true });
    assert.deepEqual(types(a.m.handle({ type: 'sttInterim', text: 'Hmm' })), ['ignored']);
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Hmm.' }).map((e) => e.type), ['ignored']);
    assert.equal(a.m.state, 'speaking');

    const b = manager({ voiceInterrupt: false });
    b.m.handle({ type: 'turnStarted' });
    b.m.handle({ type: 'speech', pending: true, audible: true });
    assert.deepEqual(types(b.m.handle({ type: 'sttInterim', text: 'Skip this one' })), ['ignored']);
    assert.deepEqual(b.m.handle({ type: 'tap' }), [{ type: 'interrupt', reason: 'tap' }, { type: 'state', state: 'thinking' }]);
  });

  await test('turn manager: tap while hearing sends what is shown now; tap while thinking interrupts', () => {
    const a = manager();
    a.m.handle({ type: 'sttInterim', text: 'Snooze it till Monday' });
    assert.deepEqual(a.m.handle({ type: 'tap' }), [{ type: 'forceEndOfTurn' }, { type: 'userFinal', text: 'Snooze it till Monday', send: true }, { type: 'state', state: 'listening' }]);
    assert.deepEqual(a.m.handle({ type: 'sttFinal', text: 'Snooze it till Monday.' }), []); // the provider's late final is not a second turn

    const b = manager();
    b.m.handle({ type: 'turnStarted' });
    assert.deepEqual(b.m.handle({ type: 'tap' }), [{ type: 'interrupt', reason: 'tap' }]);
  });

  await test('turn manager: pause drops a half-heard utterance and goes to paused', () => {
    const { m } = manager();
    m.handle({ type: 'sttInterim', text: 'Archive' });
    assert.deepEqual(m.handle({ type: 'pause' }), [{ type: 'userDiscard', reason: 'empty' }, { type: 'state', state: 'paused' }]);
    assert.deepEqual(m.handle({ type: 'sttInterim', text: 'it' }), []);
  });
}
