/**
 * The conversation lane (docs/VOICE-UX-V2.md §4, §10, §11) replayed against the shared contract
 * fixtures (scripts/voice/fixtures/contract/*.json): who said what, in which group, what is a note
 * and what is a receipt; the live user line; the outcome row (pinned); merged receipts.
 */
import fs from 'node:fs';
import path from 'node:path';

export async function run({ test, load, assert, root }) {
  const vm = await load('src/lib/agent/view-model.ts');
  const lane = await load('src/lib/agent/lane.ts');

  await test('lane: senders are named as people by first name, companies and lists whole (never by their first word)', () => {
    const cases = [
      ['Maya Chen', 'maya@example.edu', 'Maya'],
      ['Clarke, Dionne via Physics-preceptors', 'list@lists.example.edu', 'Dionne'],
      ['Megan Selbach-Allen (via Google Drive)', 'drive-shares@google.com', 'Megan'],
      ['Dean Hopi Hoekstra', 'hr@example.edu', 'Hopi'],
      ['Whole Foods Market', 'wholefoodsmarket@mail.example.com', 'Whole Foods Market'],
      ['Boston Bruins', 'info@bruins.example.com', 'Boston Bruins'],
      ['The Substack Post', 'post@substack.com', 'The Substack Post'],
      ['TJ MAXX EARLY ACCESS', 'tjmaxx@eml.example.com', 'TJ MAXX EARLY ACCESS'],
      ['Uber Receipts', 'noreply@uber.com', 'Uber Receipts'],
    ];
    for (const [name, email, want] of cases) assert.equal(lane.senderShort(name, email), want, name);
  });
  const dir = path.join(root, 'scripts', 'voice', 'fixtures', 'contract');
  const fixture = (name) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));

  function replay(name) {
    const fx = fixture(name);
    let s = vm.initialAgentView('voice');
    const states = [];
    for (const t of fx.turns) {
      if (t.request.text) s = vm.commitLiveUser(s, t.request.text, t.request.voice?.displayedThreadId);
      for (const e of t.events) s = vm.applyUIEvent(s, e);
      states.push(s);
    }
    return { s, states };
  }
  const textOf = (s, key) => s.transcript.find((it) => it.id === key)?.text;
  /** One line per lane item: "divider email:fx-maya", "user Archive it.", "AI summary: From …", "note Read …", "receipt done Archived · … [Archived.]". */
  const lines = (s) =>
    s.voice.lane.map((x) => {
      if (x.kind === 'divider') return `divider ${x.subject}${x.back ? ' back' : ''}`;
      if (x.kind === 'user') return `user ${textOf(s, x.itemId)}`;
      if (x.kind === 'assistant') return `${x.label}: ${textOf(s, x.key)}`;
      if (x.kind === 'receipt') return `receipt ${x.tone} ${x.text}${x.ackKey ? ` [${textOf(s, x.ackKey)}]` : ''}`;
      if (x.kind === 'note') return `note ${x.text}`;
      return `sources ${x.webId ?? (x.mail ?? []).map((m) => m.label).join(' | ')}`;
    });

  await test('lane: every contract fixture replays; text mode keeps no lane', () => {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) replay(f.replace(/\.json$/, ''));
    let text = vm.initialAgentView('text');
    for (const e of fixture('archive-intro-cached').turns[1].events) text = vm.applyUIEvent(text, e);
    assert.deepEqual(text.voice.lane, []);
  });

  await test('lane: archive (cached intro) — a short email is read, not summarized; the receipt stays with Parth; Maya gets a divider and an "AI summary"', () => {
    const { s } = replay('archive-intro-cached');
    assert.deepEqual(lines(s), [
      'divider email:fx-parth',
      'note Read Parth’s email',
      'user Archive it.',
      'receipt done Archived · Parth’s email',
      'divider email:fx-maya',
      'AI summary: From Maya Chen — the Thursday section moves to SC 304; writeups are due December 12th.',
    ]);
    // No AI words inside any document: the lane holds them, the card's gist is v1's (removed at M9).
    const groups = lane.laneGroups(s.voice.lane);
    assert.deepEqual(groups.map((g) => g.subject), ['email:fx-parth', 'email:fx-maya']);
  });

  await test('lane: Full mode — the ack "Archived." is the receipt line\'s words (tinted while heard), not an AI turn; the uncached intro is the model\'s summary', () => {
    const { s } = replay('archive-intro-uncached');
    assert.deepEqual(lines(s).slice(2), [
      'user Can you archive this one?',
      'receipt done Archived · Parth’s email [Archived.]',
      'divider email:fx-maya',
      'AI summary: Next, from Maya Chen — the Thursday section moves to SC 304.',
    ]);
  });

  await test('lane: the last email — "That was the last one." is an AI line in Parth\'s group (everything spoken is on screen)', () => {
    const { s } = replay('archive-last-email');
    assert.deepEqual(lines(s).slice(-2), ['receipt done Archived · Parth’s email', 'AI: That was the last one.']);
  });

  await test('lane: failure + retry — each failure has a muted record carrying its spoken line; the retried archive is a receipt', () => {
    const { s } = replay('failure-retry');
    assert.deepEqual(lines(s).slice(2, 5), [
      "receipt failure Couldn't archive Parth's email [Couldn't archive Parth's email — I'll try again.]",
      "receipt failure Couldn't archive Parth's email [Still failing — it's on screen.]",
      'receipt done Archived · Parth’s email',
    ]);
  });

  await test('lane: read → question mid-read → keep reading — one note for the read, the answer is an AI line, a resume adds no note', () => {
    const { s } = replay('read-start-resume');
    assert.deepEqual(lines(s), [
      'divider email:fx-maya',
      'AI summary: From Maya Chen — the Thursday section moves to SC 304; writeups are due December 12th.',
      'user Read it.',
      'note Read Maya’s email',
      'user Who is Maya?',
      'AI: She coordinates the lab sections.',
      'user Keep reading.',
    ]);
  });

  await test('lane: skip / snooze / undo — commands stay with the email they were said about; snooze names the time; undo is a record', () => {
    assert.deepEqual(lines(replay('skip').s).slice(2), ['user Skip.', 'divider email:fx-maya', 'AI summary: Next, from Maya Chen — the Thursday section moves to SC 304; writeups are due December 12th.']);
    assert.equal(lines(replay('snooze').s)[3], 'receipt done Snoozed till Mon 8 AM · Parth’s email [Till Monday, 8 AM.]');
    assert.equal(lines(replay('undo-refocus').s).at(-1), 'receipt undone Undone · Parth’s email [Undid the archive — Parth\'s email is back.]');
    assert.equal(lines(replay('undo-no-refocus').s).at(-1), 'receipt undone Back in inbox · Parth’s email [Undone.]');
    // An action on an email that is not in focus names it.
    assert.equal(lines(replay('tapped-archive').s).at(-1), "receipt done Starred · Klarna’s email [Starred Klarna's email.]");
  });

  await test('lane: the live user line — interim words appear in the lane at once, turn final in place; a discarded utterance leaves nothing (not even its divider)', () => {
    let s = vm.initialAgentView('voice');
    s = vm.setLiveUser(s, 'who is');
    assert.equal(s.voice.lane.filter((x) => x.kind === 'user').length, 1);
    const item = s.voice.lane.find((x) => x.kind === 'user');
    assert.equal(s.transcript.find((t) => t.id === item.itemId).interim, true);
    s = vm.setLiveUser(s, 'who is Dana');
    s = vm.commitLiveUser(s, 'Who is Dana?', null);
    const after = s.voice.lane.filter((x) => x.kind === 'user');
    assert.equal(after.length, 1, 'the same line, final');
    assert.equal(textOf(s, after[0].itemId), 'Who is Dana?');
    assert.ok(!s.transcript.find((t) => t.id === after[0].itemId).interim);
    let d = vm.setLiveUser(vm.initialAgentView('voice'), 'mm');
    d = vm.dropLiveUser(d);
    assert.deepEqual(d.voice.lane, []);
  });

  await test('lane: model words in a turn that acted — a short ack tints the receipt (≤ 6 words, no "?"); longer words or a question become an AI line, the receipt keeps none', () => {
    const fx = fixture('archive-intro-uncached');
    const base = (text) => {
      let s = vm.commitLiveUser(vm.initialAgentView('voice'), 'Archive it.', 'fx-parth');
      const evs = fx.turns[1].events.filter((e) => e.type === 'tool_started' || e.type === 'action');
      for (const e of evs) s = vm.applyUIEvent(s, e);
      s = vm.applyUIEvent(s, { type: 'assistant_text', text: text.slice(0, 8), final: false, threadId: 'fx-parth' });
      s = vm.applyUIEvent(s, { type: 'assistant_text', text, final: true, threadId: 'fx-parth' });
      return s;
    };
    const short = base('Done — archived.');
    assert.deepEqual(lines(short).slice(-1), ['receipt done Archived · Parth’s email [Done — archived.]']);
    const long = base('Archived it, and Maya also wrote about the lab schedule — want to hear it?');
    assert.deepEqual(lines(long).slice(-2), ['receipt done Archived · Parth’s email', 'AI: Archived it, and Maya also wrote about the lab schedule — want to hear it?']);
    assert.equal(long.voice.lane.at(-1).role, 'prompt', 'a question awaiting an answer');
  });

  await test('lane: a web answer unrelated to the email — divider "web", the question moves under it, label "AI · web", sources on the line', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'focus', focus: { folder: 'inbox', threadId: 't1', queue: ['t1'], index: 0 } });
    s = vm.commitLiveUser(s, "What's the weather in Boston?", 't1');
    s = vm.applyUIEvent(s, { type: 'web_results', id: 'w-1', query: 'boston weather', aboutThreadId: null, results: [{ ref: 'w1', title: 'Boston', host: 'weather.gov', url: 'https://weather.gov' }] });
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Sunny, 41 degrees.', final: true, webId: 'w-1' });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    assert.deepEqual(lines(s), ['divider web:w-1', "user What's the weather in Boston?", 'AI · web: Sunny, 41 degrees.']);
    assert.equal(s.voice.lane.at(-1).webId, 'w-1');
    // Back to the email: its words open its group again (a "back to" divider once it had one).
    s = vm.commitLiveUser(s, 'Who sent this?', 't1');
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Maya did.', final: true, threadId: 't1' });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    assert.deepEqual(lines(s).slice(-3), ['divider email:t1', 'user Who sent this?', 'AI: Maya did.']);
    s = vm.commitLiveUser(s, 'And the weather tomorrow?', 't1');
    s = vm.applyUIEvent(s, { type: 'web_results', id: 'w-2', query: 'boston weather tomorrow', aboutThreadId: null, results: [] });
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Rain.', final: true, webId: 'w-2' });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    s = vm.commitLiveUser(s, 'Archive it', 't1');
    assert.deepEqual(lines(s).slice(-2), ['divider email:t1 back', 'user Archive it']);
  });

  await test('lane: a side question (inbox-level words while an email is open) is labelled "AI · side question"', () => {
    let s = vm.applyUIEvent(vm.initialAgentView('voice'), { type: 'focus', focus: { folder: 'inbox', threadId: 't1', queue: ['t1'], index: 0 } });
    s = vm.commitLiveUser(s, 'How many need me today?', 't1');
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Four need you.', final: true, threadId: null });
    assert.equal(lines(s).at(-1), 'AI · side question: Four need you.');
  });

  await test('lane: drafts are shown once — notes "Drafted a reply" / "Updated the draft" (a server note refines it), never the text; sending keeps a copy of the draft; commit marks the email replied', () => {
    let s = vm.applyUIEvent(vm.initialAgentView('voice'), { type: 'focus', focus: { folder: 'inbox', threadId: 't1', queue: ['t1'], index: 0 } });
    const draft = { threadId: 't1', to: ['maya@x.edu'], subject: 'Re: Lab', body: 'I can take Tuesday at 3.', type: 'reply', gmailDraftId: 'd1' };
    s = vm.commitLiveUser(s, 'Reply saying I can take Tuesday at 3', 't1');
    s = vm.applyUIEvent(s, { type: 'draft', draft });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    s = vm.commitLiveUser(s, 'Change Tuesday to Wednesday', 't1');
    s = vm.applyUIEvent(s, { type: 'draft', draft: { ...draft, body: 'I can take Wednesday at 3.' } });
    s = vm.applyUIEvent(s, { type: 'tool_finished', name: 'draft', action: 'revise', label: 'Drafting…', ok: true, threadId: 't1', note: 'Updated the draft · Tuesday → Wednesday' });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    assert.deepEqual(lines(s).filter((l) => l.startsWith('note')), ['note Drafted a reply', 'note Updated the draft · Tuesday → Wednesday']);
    assert.ok(!lines(s).some((l) => l.includes('Wednesday at 3')), 'the draft text is not in the lane');
    s = vm.applyUIEvent(s, { type: 'send_pending', pending: { draftId: 'd1', threadId: 't1', to: ['maya@x.edu'], commitAt: Date.now() + 5000, createdAt: Date.now() } });
    assert.equal(s.draft, null, 'the base reducer lets the draft go');
    assert.equal(s.voice.sending.draft.body, 'I can take Wednesday at 3.', 'the voice copy keeps it on screen');
    assert.equal(lines(s).at(-1), 'receipt pending Sending to maya');
    s = vm.applyUIEvent(s, { type: 'send_committed', draftId: 'd1', to: ['maya@x.edu'] });
    assert.equal(s.voice.sending, null);
    assert.ok(s.voice.cards.t1.replied, 'Replied mark');
    assert.equal(lines(s).at(-1), 'receipt sent Sent your reply to maya');
  });

  await test('lane: an undone send — "Didn\'t send", and the draft that comes back is not "Drafted" again', () => {
    let s = vm.initialAgentView('voice');
    const draft = { threadId: 't1', to: ['a@x'], subject: 's', body: 'b', type: 'reply', gmailDraftId: 'd1' };
    s = vm.applyUIEvent(s, { type: 'draft', draft });
    s = vm.applyUIEvent(s, { type: 'send_pending', pending: { draftId: 'd1', threadId: 't1', to: ['a@x'], commitAt: Date.now() + 5000, createdAt: Date.now() } });
    s = vm.applyUIEvent(s, { type: 'send_cancelled', draftId: 'd1' });
    s = vm.applyUIEvent(s, { type: 'draft', draft });
    assert.deepEqual(lines(s).slice(-2), ['receipt pending Sending to a', 'receipt undone Didn’t send · the draft is kept']);
    assert.equal(s.voice.sending, null);
    assert.equal(s.draft.body, 'b');
  });

  await test('pinned: failure > pending > receipt, two rows at most — a failure and a pending item together; a receipt never displaces either; a pending send only once its draft is off screen', () => {
    const now = Date.now();
    const failure = { id: 'f1', what: "Couldn't archive", attempts: 1, at: now };
    const pending = { id: 'p1', kind: 'unsubscribe', threadId: 't9', label: 'Unsubscribing from Klarna', commitAt: now + 10_000, at: now, createdAt: now };
    const receipt = { id: 'r1', kind: 'action', action: 'archive', what: 'Archived', threadIds: ['t1'], at: now };
    const base = vm.initialAgentView('voice');
    const st = (voice, pendingSend = null) => ({ voice: { ...base.voice, ...voice }, pendingSend });
    assert.deepEqual(lane.pinned(st({ failures: [failure], pending: [pending], receipt }), now).map((r) => r.type), ['failure', 'pending']);
    assert.deepEqual(lane.pinned(st({ failures: [failure], receipt }), now).map((r) => r.type), ['failure', 'receipt']);
    assert.deepEqual(lane.pinned(st({ receipt }), now + 11_000).map((r) => r.type), [], 'receipts leave at RECEIPT_MS');
    const send = { draftId: 'd1', to: ['a@x'], commitAt: now + 5000, createdAt: now };
    assert.deepEqual(lane.pinned(st({}, send), now, { draftOnScreen: true }).map((r) => r.type), [], 'its Undo is on the draft footer');
    assert.deepEqual(lane.pinned(st({}, send), now, { draftOnScreen: false }).map((r) => r.type), ['sending']);
  });

  await test('merged receipts (fast triage): three archives in a row are one line "Archived 3" and the outcome row says it; an older one does not merge', () => {
    let s = vm.initialAgentView('voice');
    for (const id of ['a', 'b', 'c']) {
      s = vm.applyUIEvent(s, { type: 'item', header: { threadId: id, from: { name: `P ${id}`, email: `${id}@x` }, subject: id, date: 0, snippet: '', messageCount: 1, unread: false, starred: false, hasAttachments: false, latestMessageId: `${id}1`, inInbox: true } });
      s = vm.applyUIEvent(s, { type: 'action', action: 'archive', threadIds: [id], label: `Archived '${id}'`, undo: { id: `u-${id}`, expiresAt: Date.now() + 600_000 } });
    }
    const receipts = s.voice.lane.filter((x) => x.kind === 'receipt');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].text, 'Archived 3');
    const row = lane.pinned(s, Date.now())[0];
    assert.equal(row.type, 'receipt');
    assert.equal(row.count, 3);
    assert.equal(row.receipt.undo.id, 'u-c', 'Undo last');
  });

  await test('collapsedLine: the latest AI line or note; while reading, the last AI line', () => {
    const { s } = replay('read-start-resume');
    const one = lane.collapsedLine(s.voice.lane);
    assert.equal(textOf(s, one.key), 'She coordinates the lab sections.');
    const { s: a } = replay('archive-intro-cached');
    assert.equal(lane.collapsedLine(a.voice.lane.slice(0, 2)).text, 'Read Parth’s email');
    assert.equal(lane.collapsedLine(a.voice.lane.slice(0, 2), true), null);
  });
}
