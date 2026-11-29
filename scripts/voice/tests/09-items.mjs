/**
 * C2 item-centric reducer (docs/VOICE-UX.md §2, §4, §7, §11) replayed against the shared
 * contract fixtures (scripts/voice/fixtures/contract/*.json, the server engineer's C0): cards keyed
 * by threadId, where words go (VOICE-UX-V2: the summary, a receipt's words or an AI line in the
 * lane — the v1 gist / notes / dock caption are gone), the outcome slot's priority, failures that
 * persist across navigation, receipts on RECEIPT_MS, the undo stack ids, the Done list.
 */
import fs from 'node:fs';
import path from 'node:path';

export async function run({ test, load, assert, root }) {
  const vm = await load('src/lib/agent/view-model.ts');
  const st = await load('src/lib/voice/stage.ts');
  /** The AI lines of the lane: [label, role, text]. */
  const aiLines = (s) => s.voice.lane.filter((x) => x.kind === 'assistant').map((x) => [x.label, x.role, s.transcript.find((t) => t.id === x.key)?.text]);
  /** The receipt line whose words are caption `key`'s. */
  const receiptWords = (s) => s.voice.lane.filter((x) => x.kind === 'receipt' && x.ackKey).map((x) => s.transcript.find((t) => t.id === x.ackKey)?.text);
  const { RECEIPT_MS } = await load('src/lib/voice/contract.ts');
  const dir = path.join(root, 'scripts', 'voice', 'fixtures', 'contract');
  const fixture = (name) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));

  /** Replays a fixture turn by turn; `after[i]` checks the state after turn i. */
  function replay(name, after = {}) {
    const fx = fixture(name);
    let state = vm.initialAgentView('voice');
    const states = [];
    fx.turns.forEach((turn, i) => {
      const req = turn.request;
      if (req.text) state = vm.commitLiveUser(state, req.text, req.voice?.displayedThreadId);
      for (const event of turn.events) state = vm.applyUIEvent(state, event);
      states.push(state);
      after[i]?.(state, turn);
    });
    return { fx, state, states };
  }
  const captionOf = (state, key) => state.transcript.find((it) => it.id === key || key.startsWith(`${it.id}#`))?.text;

  await test('fixtures: every contract fixture replays through the reducer without throwing; text mode is untouched', () => {
    const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
    assert.ok(names.length >= 10, `${names.length} fixtures`);
    for (const name of names) replay(name);
    let text = vm.initialAgentView('text');
    for (const event of fixture('archive-intro-cached').turns[1].events) text = vm.applyUIEvent(text, event);
    assert.deepEqual(text.voice.cards, {}, 'text mode keeps no cards');
  });

  await test('archive (intro cached, Brief): the ack is sound only; Maya\'s card has its header + gist before her intro; receipt "Archived · Parth Nikumbh" with the undo id', () => {
    replay('archive-intro-cached', {
      0: (s) => {
        assert.equal(s.voice.focusThreadId, 'fx-parth');
        const parth = s.voice.cards['fx-parth'];
        assert.equal(parth.header.subject, 'Thanks for the class');
        assert.equal(st.summaryOf(s, 'fx-parth'), null, '22 words: no summary, the intro reads the body');
        assert.ok(parth.introKey);
        assert.equal(parth.introPrefix, 'From Parth Nikumbh — '.length);
      },
      1: (s) => {
        assert.equal(s.voice.focusThreadId, 'fx-maya');
        const maya = st.summaryOf(s, 'fx-maya');
        assert.deepEqual(maya.sentences.map((x) => x.text), ['the Thursday section moves to SC 304; writeups are due December 12th.']);
        assert.ok(maya.key, 'the summary carries the intro\'s caption key (tinted while spoken)');
        assert.equal(maya.prefixEnd, 'From Maya Chen — '.length);
        const slot = vm.outcomeSlot(s, s.voice.receipt.at + 10);
        assert.equal(slot.type, 'receipt');
        assert.deepEqual([slot.receipt.what, slot.receipt.who, slot.dim], ['Archived', 'Parth Nikumbh', false]);
        assert.equal(slot.receipt.undo.id, 'u-volatile');
        assert.deepEqual(receiptWords(s), [], '"" ack: no words to tint');
        assert.ok(!s.transcript.some((it) => it.kind === 'assistant' && it.text === ''), 'no empty bubble');
        assert.equal(s.voice.cards['fx-parth'].handled.action, 'archive');
        assert.equal(s.voice.cards['fx-parth'].header.inInbox, false, 'shown again: "Archived · Move to inbox"');
        assert.deepEqual(s.voice.done.map((d) => [d.threadId, d.what, d.undone]), [['fx-parth', 'Archived', false]]);
        assert.equal(vm.toGo(s.focus), 1, '"1 to go": Klarna');
      },
    });
  });

  await test('receipts: full salience 1 s, then 70 %; gone after RECEIPT_MS (voice "undo" outlives it)', () => {
    const { state } = replay('archive-intro-cached');
    const at = state.voice.receipt.at;
    assert.equal(vm.outcomeSlot(state, at + 999).dim, false);
    assert.equal(vm.outcomeSlot(state, at + 1000).dim, true);
    assert.equal(vm.outcomeSlot(state, at + RECEIPT_MS - 1).type, 'receipt');
    assert.equal(vm.outcomeSlot(state, at + RECEIPT_MS), null);
    assert.equal(state.voice.done[0].undo.id, 'u-volatile', 'the Done list keeps the undo id');
  });

  await test('archive (intro uncached, Full): "Archived." is the receipt\'s words; the model\'s words about Maya are her summary (routed "summary"), not an answer on Parth', () => {
    replay('archive-intro-uncached', {
      1: (s) => {
        assert.deepEqual(receiptWords(s), ['Archived.'], 'the ack tints its receipt line');
        const maya = st.summaryOf(s, 'fx-maya');
        assert.deepEqual(maya.sentences.map((x) => x.text), ['the Thursday section moves to SC 304.']);
        assert.equal(s.voice.routes[maya.key], 'summary');
        assert.equal(s.voice.cards['fx-maya'].introKey, maya.key, 'the card knows its intro');
        assert.ok(!aiLines(s).some(([, role]) => role === 'answer'), 'no answer line about Maya on Parth');
      },
    });
  });

  await test('archive the last email: focus goes to the inbox; "That was the last one." is ephemeral', () => {
    const { state } = replay('archive-last-email');
    assert.equal(state.voice.focusThreadId, null);
    assert.ok(aiLines(state).some(([, , t]) => t === 'That was the last one.') || receiptWords(state).includes('That was the last one.'), 'said: in the lane');
    assert.equal(vm.toGo(state.focus), 0);
  });

  await test('failure + retry: "Couldn\'t archive Parth\'s email · Retry" (the server\'s `what`) persists (attempts counted, spoken line not captioned); the successful retry clears it', () => {
    replay('failure-retry', {
      1: (s) => {
        const slot = vm.outcomeSlot(s, Date.now() + RECEIPT_MS * 5);
        assert.equal(slot.type, 'failure', 'failures do not expire');
        assert.deepEqual([slot.failure.what, slot.failure.who, slot.failure.attempts], ["Couldn't archive Parth's email", undefined, 1]);
        assert.deepEqual(slot.failure.retry, { kind: 'archive', threadId: 'fx-parth', retry: true });
        assert.ok(s.voice.lane.some((x) => x.kind === 'receipt' && x.tone === 'failure'), 'the lane keeps a record of the failure');
      },
      2: (s) => {
        assert.equal(s.voice.failures.length, 1, 'replaced, not stacked');
        assert.equal(s.voice.failures[0].attempts, 2, 'the automatic retry happens once');
      },
      3: (s) => {
        assert.equal(s.voice.failures.length, 0);
        assert.equal(vm.outcomeSlot(s, s.voice.receipt.at).receipt.what, 'Archived');
        assert.equal(s.voice.focusThreadId, 'fx-maya');
      },
    });
  });

  await test('failures persist across navigation; ✕ dismisses; failure > pending send > receipt', () => {
    let s = replay('failure-retry').states[1];
    s = vm.applyUIEvent(s, { type: 'focus', focus: { folder: 'inbox', queue: ['fx-parth', 'fx-maya'], index: 1, queueSource: 'voice', handled: [], threadId: 'fx-maya' } });
    s = vm.applyUIEvent(s, { type: 'navigate', target: { kind: 'thread', threadId: 'fx-maya' } });
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'failure');
    s = vm.applyUIEvent(s, { type: 'send_pending', pending: { draftId: 'd1', to: ['parth@example.edu'], subject: 'Re', commitAt: Date.now() + 5000, createdAt: Date.now() } });
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'failure', 'a failure outranks a pending send');
    s = vm.dismissFailure(s, s.voice.failures[0].id);
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'sending');
    s = vm.applyUIEvent(s, { type: 'action', action: 'star', threadIds: ['fx-maya'], label: "Starred 'x' from Maya Chen" });
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'sending', 'a later receipt cannot displace a pending send');
  });

  await test('read start + resume: the plan lands on the email\'s card; a question mid-read is a note with its request line; resume is a new start', () => {
    replay('read-start-resume', {
      1: (s) => {
        const r = s.voice.cards['fx-maya'].reading;
        assert.equal(r.plan.hash, '422:9163ee');
        assert.deepEqual(r.startAt, { message: 0, block: 0, sentence: 0 });
        assert.equal(r.reason, 'tool');
      },
      2: (s) => {
        const lines = st.conversationLines(s.voice.lane, 'fx-maya').filter((x) => x.kind === 'user' || x.kind === 'assistant');
        const said = lines.map((x) => [x.kind, s.transcript.find((t) => t.id === (x.kind === 'user' ? x.itemId : x.key))?.text]);
        assert.deepEqual(said.slice(-2), [['user', 'Who is Maya?'], ['assistant', 'She coordinates the lab sections.']], 'the question, then the answer, in Maya\'s conversation');
      },
      3: (s) => {
        const r = s.voice.cards['fx-maya'].reading;
        assert.equal(r.reason, 'resume');
        assert.deepEqual(r.startAt, { message: 0, block: 2, sentence: 0 });
        assert.equal(r.seq, 2);
      },
    });
  });

  await test('skip: no receipt, no Done entry; Maya\'s summary from the "Next, from …" intro (prefix stripped)', () => {
    const { state } = replay('skip');
    assert.equal(state.voice.receipt, null);
    assert.deepEqual(state.voice.done, []);
    const maya = st.summaryOf(state, 'fx-maya');
    assert.equal(maya.prefixEnd, 'Next, from Maya Chen — '.length);
    assert.deepEqual(maya.sentences.map((x) => x.text), ['the Thursday section moves to SC 304; writeups are due December 12th.']);
    assert.equal(vm.toGo(state.focus), 1);
  });

  await test('snooze: "Snoozed till Mon 8 AM · Parth Nikumbh"; the ack ("Till Monday, 8 AM.") is the receipt\'s words', () => {
    const { state } = replay('snooze');
    assert.equal(state.voice.receipt.what, 'Snoozed till Mon 8 AM');
    assert.equal(state.voice.receipt.who, 'Parth Nikumbh');
    assert.deepEqual(receiptWords(state), ['Till Monday, 8 AM.']);
    assert.equal(state.voice.done[0].what, 'Snoozed till Mon 8 AM');
  });

  await test('tapped archive, then a Star on another email: it acts, the focus stays, the ack names it; "★ Starred" flashes, the badge stays', () => {
    replay('tapped-archive', {
      2: (s) => {
        assert.equal(s.voice.focusThreadId, 'fx-maya');
        assert.equal(s.voice.receipt.what, 'Starred');
        assert.equal(s.voice.receipt.who, 'Klarna');
        assert.equal(s.voice.cards['fx-klarna']?.flash?.text, '★ Starred');
        assert.ok(receiptWords(s).includes("Starred Klarna's email."), 'the ack names it, on its receipt line');
        assert.deepEqual(s.voice.done.map((d) => d.threadId), ['fx-parth'], 'a star does not hand the email');
      },
    });
  });

  await test('undo without refocus: "Back in inbox · Parth Nikumbh"; the Done entry is undone; focus stays on Klarna', () => {
    replay('undo-no-refocus', {
      3: (s) => {
        assert.equal(s.voice.focusThreadId, 'fx-klarna');
        assert.deepEqual([s.voice.receipt.what, s.voice.receipt.who], ['Back in inbox', 'Parth Nikumbh']);
        assert.equal(s.voice.done[0].undone, true);
        assert.equal(s.voice.cards['fx-parth'].handled, undefined);
        assert.equal(s.voice.cards['fx-parth'].header.inInbox, true);
        assert.ok(receiptWords(s).includes('Undone.'));
        assert.equal(vm.toGo(s.focus), 1, 'Parth is back in the queue after Klarna');
      },
    });
  });

  await test('undo with refocus: Parth\'s card is back in focus (its notes kept); the archive receipt is gone — the card itself is the confirmation', () => {
    replay('undo-refocus', {
      2: (s) => {
        assert.equal(s.voice.focusThreadId, 'fx-parth');
        assert.equal(vm.outcomeSlot(s, Date.now()), null);
        assert.equal(s.voice.done[0].undone, true);
        assert.equal(s.voice.cards['fx-parth'].introKey !== undefined, true, 'the card kept what it had');
        assert.ok(aiLines(s).some(([, , t]) => t === "Undid the archive — Parth's email is back.") || receiptWords(s).includes("Undid the archive — Parth's email is back."), 'said in the lane');
      },
    });
  });

  await test('answers: an answer (no action in the turn) goes in the conversation of the email it is about, after the user\'s words', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'item', header: { threadId: 't1', from: { name: 'Parth', email: 'p@x' }, subject: 'S', date: 0, snippet: '', messageCount: 2, unread: false, starred: false, hasAttachments: false, latestMessageId: 'm', inInbox: true } });
    for (const q of ['who is Dana?', 'when?', 'where?', 'why?']) {
      s = vm.commitLiveUser(s, q, 't1');
      s = vm.applyUIEvent(s, { type: 'assistant_text', text: `Answer to ${q}`, final: false, threadId: 't1' });
      s = vm.applyUIEvent(s, { type: 'assistant_text', text: `Answer to ${q}`, final: true, threadId: 't1' });
      s = vm.applyUIEvent(s, { type: 'turn_done' });
    }
    const said = st.conversationLines(s.voice.lane, 't1').filter((x) => x.kind === 'user' || x.kind === 'assistant').map((x) => s.transcript.find((t) => t.id === (x.kind === 'user' ? x.itemId : x.key))?.text);
    assert.deepEqual(said, ['who is Dana?', 'Answer to who is Dana?', 'when?', 'Answer to when?', 'where?', 'Answer to where?', 'why?', 'Answer to why?']);
    assert.ok(Object.values(s.voice.routes).every((r) => r === 'answer'));
    // inbox-level words (threadId null) are an answer outside any email
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'You have four that need you.', final: true, threadId: null });
    assert.deepEqual(aiLines(s).at(-1), ['AI', 'answer', 'You have four that need you.']);
  });

  const header = (threadId, name, extra = {}) => ({ threadId, from: { name, email: `${name.toLowerCase().split(' ')[0]}@x.edu` }, subject: 'S', date: 0, snippet: '', messageCount: 1, unread: false, starred: false, hasAttachments: false, latestMessageId: 'm', inInbox: true, ...extra });

  await test('m1: undoing a star — receipt "Unstarred", the ★ is gone, the Done list is untouched; undoing an unstar / a move says so', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'item', header: header('t1', 'Parth Nikumbh') });
    s = vm.applyUIEvent(s, { type: 'action', action: 'archive', threadIds: ['t1'], label: "Archived 'S' from Parth Nikumbh", undo: { id: 'u1', expiresAt: Date.now() + 600_000 } });
    s = vm.applyUIEvent(s, { type: 'action', action: 'move_to_inbox', threadIds: ['t1'], label: "Moved 'S' to inbox" });
    s = vm.applyUIEvent(s, { type: 'action', action: 'star', threadIds: ['t1'], label: "Starred 'S' from Parth Nikumbh", undo: { id: 'u2', expiresAt: Date.now() + 600_000 } });
    assert.equal(s.voice.cards.t1.header.starred, true);
    assert.equal(s.voice.cards.t1.flash?.text, '★ Starred');
    s = vm.applyUIEvent(s, { type: 'undone', kind: 'star', label: "Starred 'S' from Parth Nikumbh", undoId: 'u2', threadIds: ['t1'] });
    assert.deepEqual([s.voice.receipt.kind, s.voice.receipt.what, s.voice.receipt.who], ['undone', 'Unstarred', 'Parth Nikumbh']);
    assert.equal(s.voice.cards.t1.header.starred, false, 'the badge is gone');
    assert.equal(s.voice.cards.t1.flash, undefined, 'no "★ Starred" flash left');
    assert.equal(s.voice.done.filter((d) => d.undone).length, 0, 'the archive in the Done list is not "undone" by a star undo');
    // without an undo id the kind still picks the right Done entry
    s = vm.applyUIEvent(s, { type: 'undone', kind: 'unstar', label: "Unstarred 'S'", threadIds: ['t1'] });
    assert.equal(s.voice.receipt.what, 'Starred again');
    assert.equal(s.voice.cards.t1.header.starred, true);
    s = vm.applyUIEvent(s, { type: 'undone', kind: 'move_to_inbox', label: "Moved 'S' to inbox", threadIds: ['t1'] });
    assert.equal(s.voice.receipt.what, 'Moved back');
    assert.equal(s.voice.cards.t1.header.inInbox, false);
    assert.equal(s.voice.done.filter((d) => d.undone).length, 0);
    s = vm.applyUIEvent(s, { type: 'undone', kind: 'archive', label: "Archived 'S' from Parth Nikumbh", undoId: 'u1', threadIds: ['t1'] });
    assert.equal(s.voice.receipt.what, 'Back in inbox');
    assert.equal(s.voice.done[0].undone, true);
  });

  await test('M1: an ok tool_finished for the same tool + email ends its failure ("already archived" on the retry); another email\'s failure stays', () => {
    let s = replay('failure-retry').states[1];
    s = vm.applyUIEvent(s, { type: 'tool_finished', name: 'star_email', label: 'Starring…', ok: false, threadId: 'fx-maya', retry: { kind: 'star', threadId: 'fx-maya', retry: true } });
    assert.equal(s.voice.failures.length, 2);
    // the automatic retry: Gmail says it is archived already — no `action`, just an ok tool
    s = vm.applyUIEvent(s, { type: 'tool_started', name: 'archive_email', label: 'Archiving…', threadId: 'fx-parth' });
    s = vm.applyUIEvent(s, { type: 'tool_finished', name: 'archive_email', label: 'Archiving…', ok: true, summary: 'already archived', threadId: 'fx-parth' });
    assert.deepEqual(s.voice.failures.map((f) => [f.what, f.threadId]), [["Couldn't star", 'fx-maya']]);
    // an ok tool of another kind on that email does not end it
    s = vm.applyUIEvent(s, { type: 'tool_finished', name: 'archive_email', label: 'Archiving…', ok: true, threadId: 'fx-maya' });
    assert.equal(s.voice.failures.length, 1);
  });

  await test('m7: failure words come from exact tool names — start_triage is not a star, a failed search is not in the slot', () => {
    assert.equal(vm.failureWhat('start_triage'), null);
    assert.equal(vm.failureWhat('search_emails'), null);
    assert.equal(vm.failureWhat('star_email'), "Couldn't star");
    assert.equal(vm.failureWhat('unstar_email'), "Couldn't unstar");
    assert.equal(vm.failureWhat('move_to_inbox'), "Couldn't move to inbox");
    assert.equal(vm.failureWhat('anything', { kind: 'snooze', threadId: 't' }), "Couldn't snooze");
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'tool_finished', name: 'start_triage', label: 'Triage', ok: false, threadId: null });
    assert.equal(s.voice.failures.length, 0);
  });

  await test('M7: a non-action error is the dock\'s caption for a while, never an outcome-slot failure; a pending send stays in the slot', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'send_pending', pending: { draftId: 'd1', to: ['parth@x.edu'], subject: 'Re', commitAt: Date.now() + 5000, createdAt: Date.now() } });
    s = vm.applyUIEvent(s, { type: 'error', text: 'The agent could not answer.' });
    assert.equal(s.voice.failures.length, 0);
    assert.equal(s.voice.alert.text, 'The agent could not answer.');
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'sending', 'the pending send is still in the slot');
    assert.ok(vm.DOCK_ALERT_MS >= 3000 && vm.DOCK_ALERT_MS <= 10_000);
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'sending');
  });

  await test('M7: a send that failed, or could not be confirmed, stays in the outcome slot until dismissed — receipts and other actions do not end it', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'item', header: header('t1', 'Parth Nikumbh') });
    s = vm.applyUIEvent(s, { type: 'notice', text: vm.sendUncertainNotice(['parth@x.edu']) });
    let slot = vm.outcomeSlot(s, Date.now());
    assert.equal(slot.type, 'failure');
    assert.equal(slot.failure.kind, 'send');
    assert.equal(slot.failure.what, 'Not sure it was sent');
    assert.match(slot.failure.who, /^to Parth Nikumbh · check Sent/);
    assert.equal(slot.failure.retry, undefined);
    s = vm.applyUIEvent(s, { type: 'action', action: 'archive', threadIds: ['t1'], label: "Archived 'S' from Parth Nikumbh" });
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'failure', 'an action does not acknowledge it');
    s = vm.dismissFailure(s, slot.failure.id);
    assert.equal(vm.outcomeSlot(s, Date.now()).type, 'receipt');
    s = vm.applyUIEvent(s, { type: 'error', text: vm.sendFailedError(['parth@x.edu']) });
    slot = vm.outcomeSlot(s, Date.now());
    assert.deepEqual([slot.type, slot.failure.what], ['failure', "Couldn't send"]);
    assert.equal(s.voice.alert, null, 'not a passing caption');
    // other notices stay status-line notices
    s = vm.applyUIEvent(s, { type: 'notice', text: 'Restored unsent draft' });
    assert.equal(s.voice.notice.text, 'Restored unsent draft');
  });

  await test('m3: "next one" with no action — the model\'s intro of the email it moved to is its summary, not an answer', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'focus', focus: { folder: 'inbox', queue: ['t1', 't2'], index: 0, queueSource: 'voice', handled: [], threadId: 't1' } });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    s = vm.commitLiveUser(s, 'Next one.', 't1');
    s = vm.applyUIEvent(s, { type: 'focus', focus: { folder: 'inbox', queue: ['t1', 't2'], index: 1, queueSource: 'voice', handled: [], threadId: 't2' } });
    s = vm.applyUIEvent(s, { type: 'navigate', target: { kind: 'thread', threadId: 't2' } });
    s = vm.applyUIEvent(s, { type: 'item', header: header('t2', 'Maya Chen', { wordCount: 120 }) });
    const text = 'From Maya Chen — the Thursday section moves to SC 304. Writeups are due December 12th.';
    s = vm.applyUIEvent(s, { type: 'assistant_text', text, final: false, threadId: 't2' });
    s = vm.applyUIEvent(s, { type: 'assistant_text', text, final: true, threadId: 't2' });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    const sum = st.summaryOf(s, 't2');
    assert.deepEqual(sum.sentences.map((x) => x.text), ['the Thursday section moves to SC 304.', 'Writeups are due December 12th.'], 'the whole intro is the summary (no first-sentence gist + remainder note)');
    assert.ok(sum.key, 'spoken under its caption key');
    assert.equal(s.voice.routes[sum.key], 'summary');
    assert.ok(!aiLines(s).some(([, role]) => role === 'answer'), 'not an answer');
    // the next question about it (no navigation) is an answer again
    s = vm.commitLiveUser(s, 'Who is Maya?', 't2');
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'She coordinates the lab sections.', final: true, threadId: 't2' });
    assert.deepEqual(aiLines(s).at(-1), ['AI', 'answer', 'She coordinates the lab sections.']);
  });

  await test('preference saved: "Saved · no titles in confirmations" in the outcome slot', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'preference_saved', label: 'no titles in confirmations', style: { confirmations: 'silent', intros: 'auto', instructions: [] } });
    const slot = vm.outcomeSlot(s, s.voice.receipt.at);
    assert.deepEqual([slot.receipt.kind, slot.receipt.what, slot.receipt.who], ['preference', 'Saved', 'no titles in confirmations']);
  });

  await test('helpers: intro prefixes, snooze times, first sentence', () => {
    assert.equal(vm.introPrefixLength('From Maya Chen — the room moves.'), 'From Maya Chen — '.length);
    assert.equal(vm.introPrefixLength('Next, from Parth: thanks.'), 'Next, from Parth: '.length);
    assert.equal(vm.introPrefixLength('Archived.'), 0);
    assert.equal(vm.snoozeWhen("Snoozed 'x' from P until Mon, Nov 30, 8:00 AM"), 'till Mon 8 AM');
    assert.equal(vm.snoozeWhen("Snoozed 'x' until Tomorrow, 6:30 PM"), 'till 6:30 PM');
    assert.equal(vm.firstSentenceEnd('One. Two.'), 4);
  });
}
