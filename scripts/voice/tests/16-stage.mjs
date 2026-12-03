/**
 * VOICE-UX-V2 §12 (the flow model): an identity card and ONE stage per email visit — what the
 * stage shows in A, B, C, D, E, E′, F, G, H; where the summary goes (full, two lines, one line,
 * the chip, the side column); the summary as spoken (sentence ranges, pointers, "From Maya —");
 * memory-aware revisits; the conversation about the displayed email.
 */
export async function run({ test, load, assert }) {
  const vm = await load('src/lib/agent/view-model.ts');
  const st = await load('src/lib/voice/stage.ts');

  const base = { wordCount: 180, summary: true, choice: null, reading: false, introRead: false, draft: false, asked: false, returned: null, desktop: false, talk: false };
  const view = (o) => st.stageView({ ...base, ...o });

  await test('stage A: a long email with a summary → the conversation is the stage on a phone (summary full, no overlay); on desktop the email, the summary in the side column', () => {
    assert.deepEqual(view({}), { stage: 'conversation', summary: 'full', side: false, overlay: false });
    // Desktop (Dec 2026): the email always holds the middle, the conversation (summary on top) always the side column.
    assert.deepEqual(view({ desktop: true }), { stage: 'email', summary: 'side', side: true, overlay: false });
    assert.deepEqual(view({ desktop: true, asked: true, talk: true }), { stage: 'email', summary: 'side', side: true, overlay: false });
    // Before its summary arrives a long email is already on the conversation stage (no system-made jump later).
    assert.equal(view({ summary: false }).stage, 'conversation');
  });

  await test('stage B: a short email (≤ 60 words) without a summary is its own document; its intro read in place keeps it there', () => {
    assert.deepEqual(view({ wordCount: 22, summary: false }), { stage: 'email', summary: 'none', side: false, overlay: false });
    assert.equal(view({ wordCount: 22, summary: false, introRead: true }).stage, 'email');
    // Desktop: the side column is always there, talk or not (one place for the conversation, Dec 2026).
    assert.equal(view({ wordCount: 22, summary: false, desktop: true }).side, true);
  });

  await test('stage C: "Show email" → the document; the summary is the chip on a phone, in the side column on desktop (shown once)', () => {
    assert.deepEqual(view({ choice: 'email' }), { stage: 'email', summary: 'chip', side: false, overlay: false });
    assert.deepEqual(view({ choice: 'email', desktop: true }), { stage: 'email', summary: 'side', side: true, overlay: false });
  });

  await test('stage D: Read → the reading view holds the stage', () => {
    assert.equal(view({ reading: true }).stage, 'reading');
    assert.equal(view({ reading: true, choice: 'conversation' }).stage, 'reading');
  });

  await test('stage E / E′: a question in A stays on the conversation stage (two-line summary); in C/D it goes to the overlay lane / side column', () => {
    assert.deepEqual(view({ asked: true, talk: true }), { stage: 'conversation', summary: 'two', side: false, overlay: false });
    assert.deepEqual(view({ choice: 'email', talk: true }), { stage: 'email', summary: 'chip', side: false, overlay: true });
    assert.deepEqual(view({ reading: true, talk: true, desktop: true }), { stage: 'reading', summary: 'side', side: true, overlay: false });
  });

  await test('stage F: a draft holds the stage', () => {
    assert.equal(view({ draft: true }).stage, 'draft');
    assert.equal(view({ draft: true, reading: true }).stage, 'draft');
  });

  await test('stage G: a revisit within 30 s → one line; later → the full summary again; a body shown before → C again', () => {
    assert.equal(view({ returned: 'recent' }).summary, 'line');
    assert.equal(view({ returned: 'later' }).summary, 'full');
    assert.equal(view({ returned: 'recent', choice: 'email' }).stage, 'email');
    assert.equal(st.returnOf(null, 1000), null);
    assert.equal(st.returnOf(1000, 1000 + st.REVISIT_MEMORY_MS), 'recent');
    assert.equal(st.returnOf(1000, 1001 + st.REVISIT_MEMORY_MS), 'later');
  });

  // ── the summary as shown ────────────────────────────────────────────────────
  const maya = { threadId: 'm', from: { name: 'Maya Chen', email: 'maya@x.edu' }, subject: 'December lab schedule', date: 0, snippet: '', messageCount: 2, unread: true, starred: false, hasAttachments: false, latestMessageId: 'm2', inInbox: true, wordCount: 180 };
  const summary = {
    sentences: [
      { text: 'She needs two demo-day volunteers by the 14th.', quote: 'we still need two volunteers for demo-day setup on the 14th', messageId: 'm2' },
      { text: 'Thursday moves to Science Center 304.', quote: 'moving to Science Center 304', messageId: 'm2' },
    ],
    ask: 'Two demo-day volunteers by the 14th — you?',
    category: 'needs_you',
    scope: 'latest',
    messageId: 'm2',
  };
  const said = 'From Maya Chen — She needs two demo-day volunteers by the 14th. Thursday moves to Science Center 304.';
  const spans = [
    [said.indexOf('She'), said.indexOf('14th.') + 5],
    [said.indexOf('Thursday'), said.length],
  ];
  const focus = { type: 'focus', focus: { folder: 'inbox', threadId: 'm', queue: ['m'], index: 0, queueSource: 'voice', handled: [] } };

  await test('summaryOf: the spoken intro with the server\'s ranges — sentences, pointers, the ask, the category; "From Maya —" before the first range', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvents(s, [focus, { type: 'item', header: { ...maya, summary } }, { type: 'speak', kind: 'intro', text: said, ref: { threadId: 'm' }, summary: { ...summary, spans } }]);
    const v = st.summaryOf(s, 'm');
    assert.equal(v.sentences.length, 2);
    assert.deepEqual(v.sentences.map((x) => said.slice(x.span[0], x.span[1])), summary.sentences.map((x) => x.text));
    assert.equal(v.sentences[0].quote, summary.sentences[0].quote);
    assert.equal(v.prefixEnd, spans[0][0]);
    assert.equal(said.slice(0, v.prefixEnd).trim(), 'From Maya Chen —');
    assert.equal(v.ask, summary.ask);
    assert.equal(st.categoryLabel(v.category), 'needs you');
    assert.equal(st.chipLine(v), summary.ask, 'the chip shows the ask, not the opening words');
    assert.ok(v.key, 'the intro caption key (the tint)');
  });

  await test('summaryOf: an older server (no ranges) — the intro split after "From Maya —"; the cached summary before it is spoken; the gist last', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvents(s, [focus, { type: 'item', header: { ...maya, summary } }]);
    assert.deepEqual(st.summaryOf(s, 'm').sentences.map((x) => x.text), summary.sentences.map((x) => x.text), 'cached: shown before it is heard');
    assert.equal(st.summaryOf(s, 'm').key, undefined);
    const plain = 'From Maya Chen — the Thursday section moves to SC 304. Writeups are due December 12th.';
    s = vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: maya }, { type: 'speak', kind: 'intro', text: plain, ref: { threadId: 'm' } }]);
    const v = st.summaryOf(s, 'm');
    assert.deepEqual(v.sentences.map((x) => x.text), ['the Thursday section moves to SC 304.', 'Writeups are due December 12th.']);
    assert.equal(plain.slice(0, v.prefixEnd), 'From Maya Chen — ');
    assert.deepEqual(v.sentences.map((x) => plain.slice(x.span[0], x.span[1])), v.sentences.map((x) => x.text));
    const gist = vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: { ...maya, gist: 'Thursday moves to SC 304.' } }]);
    assert.deepEqual(st.summaryOf(gist, 'm').sentences.map((x) => x.text), ['Thursday moves to SC 304.']);
    // A short email has no summary (it is read in place).
    const short = vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: { ...maya, wordCount: 20, gist: 'Hi.' } }]);
    assert.equal(st.summaryOf(short, 'm'), null);
  });

  await test('conversation: the displayed email\'s lines start at its latest divider; talk and "asked" (E) read from them', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvents(s, [focus, { type: 'item', header: { ...maya, summary } }, { type: 'speak', kind: 'intro', text: said, ref: { threadId: 'm' }, summary: { ...summary, spans } }, { type: 'turn_done' }]);
    let lines = st.conversationLines(s.voice.lane, 'm');
    assert.equal(lines.length, 1);
    assert.equal(st.hasTalk(lines, 'm'), false, 'the summary alone is not talk');
    assert.equal(st.askedAfterSummary(lines, 'm'), false);
    s = vm.commitLiveUser(s, 'Who is Dana?', 'm');
    s = vm.applyUIEvents(s, [{ type: 'assistant_text', text: 'Dana Ortiz, the course head.', final: true, threadId: 'm' }, { type: 'turn_done' }]);
    lines = st.conversationLines(s.voice.lane, 'm');
    assert.equal(st.hasTalk(lines, 'm'), true);
    assert.equal(st.askedAfterSummary(lines, 'm'), true, 'E: the summary shrinks to two lines');
    assert.deepEqual(st.conversationLines(s.voice.lane, 'other'), []);
  });

  await test('passage: "where does it say that?" (server) is kept for the screen with a new seq each time', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'passage', threadId: 'm', messageId: 'm2', quote: 'moving to Science Center 304', sentence: 1 });
    assert.equal(s.voice.passage.quote, 'moving to Science Center 304');
    const seq = s.voice.passage.seq;
    s = vm.applyUIEvent(s, { type: 'passage', threadId: 'm', quote: 'moving to Science Center 304' });
    assert.equal(s.voice.passage.seq, seq + 1);
  });

  await test('M6: "Back to the email —" said by the client is an AI status line in the lane, keyed by its audio (tinted while heard); once', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvents(s, [focus, { type: 'item', header: maya }]);
    s = vm.addSpokenLine(s, 'r2:0.0.1~lead', 'Back to the email —', 'm');
    s = vm.addSpokenLine(s, 'r2:0.0.1~lead', 'Back to the email —', 'm');
    const lines = s.voice.lane.filter((x) => x.kind === 'assistant');
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0].key, lines[0].role, lines[0].label], ['r2:0.0.1~lead', 'status', 'AI']);
    assert.equal(s.transcript.find((t) => t.id === 'r2:0.0.1~lead')?.text, 'Back to the email —');
    assert.deepEqual(vm.addSpokenLine(vm.initialAgentView('text'), 'k', 'x', null).transcript, []);
  });

  await test('lane: an intro that carries a summary is the summary even for a short email (the server decided, §12.7)', () => {
    let s = vm.initialAgentView('voice');
    const short = { ...maya, wordCount: 40, summary: { ...summary, sentences: [summary.sentences[0]] } };
    const text = `From Maya Chen — ${summary.sentences[0].text}`;
    s = vm.applyUIEvents(s, [focus, { type: 'item', header: short }, { type: 'speak', kind: 'intro', text, ref: { threadId: 'm' }, summary: { ...short.summary, spans: [[text.indexOf('She'), text.length]] } }]);
    assert.equal(st.summaryLine(s.voice.lane, 'm')?.role, 'summary');
    assert.ok(!s.voice.lane.some((x) => x.kind === 'note'));
  });

  await test('M9: mail source chips are the emails whose content the brain read this turn (get_email of another thread), not search rows; ≤ 3', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvents(s, [focus, { type: 'item', header: maya }, { type: 'item', header: { ...maya, threadId: 'd', from: { name: 'Dana Ortiz', email: 'dana@x.edu' }, date: Date.UTC(2026, 8, 4, 15) } }]);
    s = vm.commitLiveUser(s, 'When did Dana agree to the deadline?', 'm');
    s = vm.applyUIEvents(s, [
      { type: 'tool_started', name: 'get_email', label: 'Reading…', threadId: 'd', readOnly: true },
      { type: 'tool_finished', name: 'get_email', label: 'Reading…', ok: true, threadId: 'd' },
      { type: 'tool_started', name: 'get_email', label: 'Reading…', threadId: 'm', readOnly: true },
      { type: 'tool_finished', name: 'get_email', label: 'Reading…', ok: true, threadId: 'm' },
      { type: 'assistant_text', text: 'On September 4th, in her reply to you.', final: true, threadId: 'm' },
      { type: 'turn_done' },
    ]);
    const src = s.voice.lane.filter((x) => x.kind === 'sources');
    assert.equal(src.length, 1);
    assert.deepEqual(src[0].mail.map((m) => m.threadId), ['d'], 'the focus is not its own source');
    assert.match(src[0].mail[0].label, /^Dana Ortiz · Sep 4$/);
    // A turn that read nothing else gets no chips.
    s = vm.commitLiveUser(s, 'Thanks.', 'm');
    s = vm.applyUIEvents(s, [{ type: 'assistant_text', text: 'Sure.', final: true, threadId: 'm' }, { type: 'turn_done' }]);
    assert.equal(s.voice.lane.filter((x) => x.kind === 'sources').length, 1);
  });

  await test('conversation: a side question (web) and the next question about the email both stay on its stage ("back to" dividers left out)', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvents(s, [focus, { type: 'item', header: { ...maya, summary } }, { type: 'speak', kind: 'intro', text: said, ref: { threadId: 'm' }, summary: { ...summary, spans } }, { type: 'turn_done' }]);
    s = vm.commitLiveUser(s, 'Weather in Boston?', 'm');
    s = vm.applyUIEvents(s, [{ type: 'web_results', id: 'w', query: 'Boston weather', aboutThreadId: null, results: [] }, { type: 'assistant_text', text: 'About 40 degrees.', final: true, threadId: null, webId: 'w' }, { type: 'turn_done' }]);
    s = vm.commitLiveUser(s, 'Who is Dana?', 'm');
    s = vm.applyUIEvents(s, [{ type: 'assistant_text', text: 'The course head.', final: true, threadId: 'm' }, { type: 'turn_done' }]);
    const lines = st.conversationLines(s.voice.lane, 'm');
    const kinds = lines.map((x) => (x.kind === 'divider' ? `divider ${x.subject}` : x.kind === 'assistant' ? `ai ${x.role}` : x.kind));
    assert.deepEqual(kinds, ['ai summary', 'divider web:w', 'user', 'ai answer', 'user', 'ai answer']);
  });

  // ── review round: revisits, pointers, pending rows, the final decides ───────
  const lane = await load('src/lib/agent/lane.ts');
  const introduce = (extra = []) => vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: { ...maya, summary } }, { type: 'speak', kind: 'intro', text: said, ref: { threadId: 'm' }, summary: { ...summary, spans } }, { type: 'turn_done' }, ...extra]);

  await test('revisit: "Back to Maya Chen’s email — …" (canned, or an older server\'s intro) never replaces the summary; it is an AI line', () => {
    for (const kind of ['canned', 'intro']) {
      const s = introduce([{ type: 'speak', kind, text: 'Back to Maya Chen’s email — Lab update.', ref: { threadId: 'm' } }, { type: 'turn_done' }]);
      const v = st.summaryOf(s, 'm');
      assert.deepEqual(v.sentences.map((x) => x.text), summary.sentences.map((x) => x.text), kind);
      assert.ok(v.sentences[0].span, 'still the spoken summary with its ranges');
      const back = s.voice.lane.filter((x) => x.kind === 'assistant').at(-1);
      assert.equal(back.role, 'line', `${kind}: a line, not a summary`);
      assert.equal(s.voice.cards.m.spokenKey, st.summaryOf(s, 'm').key, 'the card keeps the summary that carried ranges');
    }
    assert.equal(vm.introPrefixLength('Back to Maya Chen’s email — Lab update.'), 'Back to Maya Chen’s email — '.length);
    assert.equal(vm.introPrefixLength('Your message to Bob: asks about lunch.'), 'Your message to Bob: '.length);
  });

  await test('revisit: a re-spoken summary is accepted with ranges or when it is the cached one (tinted, whole); a different later intro is not (it stays an AI line)', () => {
    // with ranges
    let s = introduce([{ type: 'speak', kind: 'intro', text: said, ref: { threadId: 'm' }, summary: { ...summary, spans } }]);
    let lines = s.voice.lane.filter((x) => x.kind === 'assistant' && x.role === 'summary');
    assert.equal(st.summaryOf(s, 'm').key, lines.at(-1).key, 'the newest spoken one, with its ranges');
    // an older server: the cached words again, no ranges
    s = introduce([{ type: 'speak', kind: 'intro', text: said, ref: { threadId: 'm' } }]);
    lines = s.voice.lane.filter((x) => x.kind === 'assistant' && x.role === 'summary');
    const v = st.summaryOf(s, 'm');
    assert.equal(v.key, lines.at(-1).key, 'matches the cached summary: accepted');
    assert.equal(v.sentences[0].quote, summary.sentences[0].quote);
    assert.ok(v.spokenAt >= lines.at(-1).at);
    // a later intro with other words and no ranges: not the summary
    s = introduce([{ type: 'speak', kind: 'intro', text: 'From Maya Chen — Something else entirely.', ref: { threadId: 'm' } }]);
    lines = s.voice.lane.filter((x) => x.kind === 'assistant' && x.role === 'summary');
    assert.equal(st.summaryOf(s, 'm').key, lines[0].key, 'the first one stays');
    // "Your message to …" (Greg wrote the latest): the prefix is stripped
    const mine = vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: maya }, { type: 'speak', kind: 'intro', text: 'Your message to Bob: asks about lunch on Friday.', ref: { threadId: 'm' } }]);
    assert.deepEqual(st.summaryOf(mine, 'm').sentences.map((x) => x.text), ['asks about lunch on Friday.']);
  });

  await test('pointers: a cached quote is reused only for the sentence with the same words, never by position', () => {
    const other = 'From Maya Chen — Thursday moves to Science Center 304. She needs two demo-day volunteers by the 14th. Pizza is on her.';
    const s = vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: { ...maya, summary: { ...summary, sentences: summary.sentences.slice(0, 2) } } }, { type: 'speak', kind: 'intro', text: other, ref: { threadId: 'm' } }]);
    const v = st.summaryOf(s, 'm');
    assert.deepEqual(v.sentences.map((x) => x.quote ?? null), [summary.sentences[1].quote, summary.sentences[0].quote, null], 'by the words (the order changed); a sentence with other words gets none');
  });

  await test('pinned: two unsubscribes → one row, the newest, "· 2" (its Undo stops the newest); an unsubscribe older than a pending send keeps its row with the send\'s', () => {
    let s = vm.initialAgentView('voice');
    const t0 = Date.now();
    s = vm.applyUIEvents(s, [
      { type: 'pending_action', pending: { id: 'u1', kind: 'unsubscribe', threadId: 'k1', label: 'Unsubscribing from Klarna', commitAt: t0 + 10_000 } },
      { type: 'pending_action', pending: { id: 'u2', kind: 'unsubscribe', threadId: 'k2', label: 'Unsubscribing from Shopify', commitAt: t0 + 12_000 } },
    ]);
    let rows = lane.pinned(s, t0);
    assert.deepEqual(rows.map((r) => [r.type, r.pending?.id, r.count]), [['pending', 'u2', 2]]);
    // a send armed AFTER the unsubscribes: both rows keep an Undo (the draft is off screen); older first
    s = vm.applyUIEvent(s, { type: 'send_pending', pending: { draftId: 'd1', to: ['maya@x.edu'], subject: 'Re', commitAt: t0 + 60_000, createdAt: t0 + 30_000 } });
    rows = lane.pinned(s, t0);
    assert.deepEqual(rows.map((r) => r.type), ['pending', 'sending']);
    // the draft on screen: the send's Undo is its footer
    assert.deepEqual(lane.pinned(s, t0, { draftOnScreen: true }).map((r) => r.type), ['pending']);
    // a failure too: three rows, never a receipt over them
    s = vm.applyUIEvent(s, { type: 'action', action: 'archive', threadIds: ['m'], label: "Archived 'x' from Maya Chen" });
    s = { ...s, voice: { ...s.voice, failures: [{ id: 'f', what: "Couldn't archive", attempts: 1, at: t0 }] } };
    assert.deepEqual(lane.pinned(s, Date.now()).map((r) => r.type), ['failure', 'pending', 'sending']);
  });

  await test('the final decides (C0.2): a provisional line that ends as an "ack" leaves one record — the receipt\'s words, no AI line', () => {
    let s = vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: maya }, { type: 'turn_done' }]);
    s = vm.commitLiveUser(s, 'Archive it and tell me.', 'm');
    s = vm.applyUIEvents(s, [
      { type: 'action', action: 'archive', threadIds: ['m'], label: "Archived 'x' from Maya Chen", undo: { id: 'u', expiresAt: Date.now() + 60_000 } },
      { type: 'assistant_text', text: 'Done — archived, and the next one is from Parth about', final: false, threadId: 'm' },
      { type: 'assistant_text', text: 'Archived.', final: true, threadId: 'm', purpose: 'ack' },
    ]);
    const ai = s.voice.lane.filter((x) => x.kind === 'assistant');
    const rec = s.voice.lane.filter((x) => x.kind === 'receipt');
    assert.equal(ai.length, 0, 'no AI line left behind');
    assert.ok(rec.at(-1).ackKey, 'the receipt carries the words');
  });

  await test('evidence (C0.2): an answer\'s final evidence rides on its lane line', () => {
    let s = introduce();
    s = vm.commitLiveUser(s, 'When did Dana agree?', 'm');
    s = vm.applyUIEvents(s, [{ type: 'assistant_text', text: 'On the 24th.', final: false, threadId: 'm' }, { type: 'assistant_text', text: 'On the 24th.', final: true, threadId: 'm', evidence: [{ threadId: 'd', messageId: 'd1', quote: 'the 12th at 5 pm works for me' }] }]);
    const line = s.voice.lane.filter((x) => x.kind === 'assistant').at(-1);
    assert.deepEqual(line.evidence, [{ threadId: 'd', messageId: 'd1', quote: 'the 12th at 5 pm works for me' }]);
  });

  await test('the final decides (C0.2): words that start like an ack and grow into an answer end as one AI line, the receipt keeps no words', () => {
    let s = vm.applyUIEvents(vm.initialAgentView('voice'), [focus, { type: 'item', header: maya }, { type: 'turn_done' }]);
    s = vm.commitLiveUser(s, 'Archive it — and what was it about?', 'm');
    s = vm.applyUIEvents(s, [
      { type: 'action', action: 'archive', threadIds: ['m'], label: "Archived 'x' from Maya Chen", undo: { id: 'u', expiresAt: Date.now() + 60_000 } },
      { type: 'assistant_text', text: 'Archived.', final: false, threadId: 'm' },
      { type: 'assistant_text', text: ' It was about the room change on Thursday and the new writeup deadline?', final: false, threadId: 'm' },
      { type: 'assistant_text', text: 'Archived. It was about the room change on Thursday and the new writeup deadline?', final: true, threadId: 'm' },
    ]);
    const ai = s.voice.lane.filter((x) => x.kind === 'assistant');
    const rec = s.voice.lane.filter((x) => x.kind === 'receipt').at(-1);
    assert.equal(ai.length, 1);
    assert.equal(rec.ackKey, undefined, 'not also on the receipt');
  });
}
