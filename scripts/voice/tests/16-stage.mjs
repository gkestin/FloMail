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

  await test('stage A: a long email with a summary → the conversation is the stage, the summary full, no overlay, no side column', () => {
    assert.deepEqual(view({}), { stage: 'conversation', summary: 'full', side: false, overlay: false });
    assert.deepEqual(view({ desktop: true }), { stage: 'conversation', summary: 'full', side: false, overlay: false });
    // Before its summary arrives a long email is already on the conversation stage (no system-made jump later).
    assert.equal(view({ summary: false }).stage, 'conversation');
  });

  await test('stage B: a short email (≤ 60 words) without a summary is its own document; its intro read in place keeps it there', () => {
    assert.deepEqual(view({ wordCount: 22, summary: false }), { stage: 'email', summary: 'none', side: false, overlay: false });
    assert.equal(view({ wordCount: 22, summary: false, introRead: true }).stage, 'email');
    // Desktop: no conversation yet → no side column (§12.4).
    assert.equal(view({ wordCount: 22, summary: false, desktop: true }).side, false);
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
}
