/** S10 — voice mode v2 (docs/VOICE-UX-V2.md §10–12): intro / ack purposes, lane notes, short-email reads, triage summaries with pointers, "where does it say that?", AI-added draft phrases. */
import path from 'node:path';
import { makeRunner } from './fixtures.mjs';

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, store, gmail, addThread, focusOn, replyDraft, toolsFixtures } = h;
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const runFixture = makeRunner({ ...h, forgetPeople: people.forgetPeople });
  const { fetchThread } = await jiti.import(path.join(root, 'src/lib/gmail.ts'));
  const notes = await jiti.import(path.join(root, 'src/lib/agent/notes.ts'));
  const loop = await jiti.import(path.join(root, 'src/lib/agent/loop.ts'));
  void store;
  void replyDraft;

  // ── 1 / 6: tool_finished.note and assistant_text.purpose ──
  test('S10 · notes: the change in a few words ("Tuesday → Wednesday", added / removed, rewritten); drafted / updated', () => {
    assert.equal(notes.diffPhrase('See you Tuesday at two.', 'See you Wednesday at two.'), 'Tuesday → Wednesday');
    assert.equal(notes.diffPhrase('Thanks, that works.', 'Thanks, that works. See you then.'), 'added “See you then”');
    assert.equal(notes.diffPhrase('Monday and Friday work.', 'Monday work.'), 'removed “and Friday”');
    assert.equal(notes.diffPhrase('a b c d e f g h i j k l', 'z y x w v u t s r q p o'), 'rewritten');
    assert.equal(notes.diffPhrase('Same text.', 'Same  text.'), null);
    assert.equal(notes.diffPhrase('Meet at the north entrance of the building', 'Meet at the big south side door of the hall building'), 'north entrance of the → big south side …');
    const name = (a) => ({ 'maya@example.edu': 'Maya', 'dana@corp.com': 'Dana' })[a] ?? a.split('@')[0];
    assert.equal(notes.draftedNote({ type: 'reply', to: ['maya@example.edu'] }, name), 'Drafted a reply to Maya');
    assert.equal(notes.draftedNote({ type: 'new', to: ['maya@example.edu', 'dana@corp.com'] }, name), 'Drafted an email to Maya and Dana');
    assert.equal(notes.draftedNote({ type: 'forward', to: ['a@x', 'b@x', 'c@x'] }, name), 'Drafted a forward to 3 people');
    const d = { type: 'reply', to: ['maya@example.edu'], subject: 'Re: x', body: 'See you Tuesday.' };
    assert.equal(notes.updatedNote(d, { ...d, body: 'See you Wednesday.' }, name), 'Updated the draft · Tuesday → Wednesday');
    assert.equal(notes.updatedNote(d, { ...d, to: ['dana@corp.com'] }, name), 'Updated the draft · to Dana');
    assert.equal(notes.updatedNote(d, { ...d, cc: ['dana@corp.com'] }, name), 'Updated the draft · copying Dana');
  });

  await testAsync('S10 · a draft revised by voice: tool_finished.note "Updated the draft · Tuesday → Wednesday" (never the text)', async () => {
    addThread('v10d', 'Maya Chen <maya@example.edu>', 'Meeting', 'Can we meet this week?');
    const sid = 'voice:s10-note';
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Reply that Tuesday works.', focusPatch: focusOn('v10d'), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_v10a', name: 'draft', args: { action: 'reply', body: 'Hi Maya,\n\nTuesday works.\n\nBest,\nGreg' } }] }, { text: 'Drafted.' }]);
    const t = await turn({ sessionId: sid, toolset: 'v2', userText: 'Make it Wednesday.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_v10b', name: 'draft', args: { action: 'revise', body: 'Hi Maya,\n\nWednesday works.\n\nBest,\nGreg' } }] }, { text: 'Changed it to Wednesday — send it?' }]);
    assert.deepEqual(t.of('tool_finished').map((e) => e.note), ['Updated the draft · Tuesday → Wednesday']);
  });

  test('S10 · isShortAck: ≤ 6 words and no question', () => {
    for (const x of ['Done.', 'Starred it.', 'Okay, archived the email for you.']) assert.equal(loop.isShortAck(x), x.split(' ').length <= 6, x);
    assert.equal(loop.isShortAck('Done — anything else?'), false);
    assert.equal(loop.isShortAck(''), false);
  });

  await testAsync('S10 · purpose: short model words after an action are an ack (deltas provisional, the final decides); a question or a long answer is not; read-only calls do not make an action turn', async () => {
    addThread('v10a', 'Dana Wu <dana@corp.com>', 'Numbers', 'The numbers are in.');
    const sid = 'voice:s10-ack';
    const ack = await turn({ sessionId: sid, toolset: 'v2', userText: 'Star it.', focusPatch: focusOn('v10a'), voice: { attention: 'screen', reflex: false } }, [{ toolCalls: [{ id: 'toolu_v10c', name: 'mail_act', args: { action: 'star', more: true } }] }, { text: 'Starred.' }]);
    assert.deepEqual(ack.of('assistant_text').map((e) => [e.final, e.purpose]), [[false, 'ack'], [true, 'ack']]);
    const asked = await turn({ sessionId: sid, toolset: 'v2', userText: 'Unstar it.', voice: { attention: 'screen', reflex: false } }, [{ toolCalls: [{ id: 'toolu_v10d', name: 'mail_act', args: { action: 'unstar', more: true } }] }, { text: 'Unstarred — want me to archive it?' }]);
    assert.deepEqual(asked.of('assistant_text').map((e) => e.purpose), [undefined, undefined]);
    const read = await turn({ sessionId: sid, toolset: 'v2', userText: 'What does it say?', voice: { attention: 'screen', reflex: false } }, [{ toolCalls: [{ id: 'toolu_v10e', name: 'get_email', args: {} }] }, { text: 'The numbers are in.' }]);
    assert.deepEqual(read.of('assistant_text').map((e) => e.purpose), [undefined, undefined], 'nothing changed: an answer');
  });

  // ── 2: a short email's intro is the email read (v2 screen) ──
  await testAsync('S10 · introReadOf: "From Parth — <the body verbatim>" → the read plan of the latest message with the lead; a gist, a long email or another line → none', async () => {
    addThread('v10s', 'Parth Nikumbh <parth@example.edu>', 'Project', 'Can we meet Thursday about my project?');
    addThread('v10l', 'Maya Chen <maya@example.edu>', 'Lab', Array.from({ length: 80 }, (_, i) => `word${i}`).join(' '));
    const short = await fetchThread('tok', 'v10s');
    const long = await fetchThread('tok', 'v10l');
    const read = loop.introReadOf(short, 'greg@example.com', 'From Parth Nikumbh — Can we meet Thursday about my project?');
    assert.deepEqual([read.lead, read.plan.threadId, read.plan.which, read.startAt], ['From Parth Nikumbh —', 'v10s', 'latest', { message: 0, block: 0, sentence: 0 }]);
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'Next, from Parth Nikumbh — Can we meet Thursday about my project?').lead, 'Next, from Parth Nikumbh —');
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'Can we meet Thursday about my project?').lead, undefined, 'intros "short": no prefix, no lead');
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'From Parth Nikumbh — wants to meet Thursday.'), null, 'a gist is a summary, not the email');
    assert.equal(loop.introReadOf(short, 'greg@example.com', 'Ready when you are.'), null);
    assert.equal(loop.introReadOf(long, 'greg@example.com', `From Maya Chen — ${long.messages[0].body}`), null, '> 60 words');
  });

  for (const f of toolsFixtures.filter((x) => x.milestone === 'S10')) {
    await testAsync(`S10 · contract fixture "${f.name}": the real loop emits the contract's events`, async () => {
      const out = await runFixture(f, { file: f.file });
      if (f.name === 'tools-v2-short-intro') {
        assert.ok(out.every((events) => !events.some((e) => e.type === 'speak' && e.kind === 'intro')), 'no speak intro holding the body');
        const cursor = store.get('users/ufx/agentSessions/voice:fx-v2-short').readCursor;
        assert.deepEqual([cursor.threadId, cursor.state], ['fx-bob', 'reading'], 'the read cursor follows the intro read');
      }
    });
  }

  await testAsync('S10 · without voice.ui "v2" (the v1 screen) a short email keeps its speak intro', async () => {
    addThread('v10v', 'Bob Stone <bob@corp.com>', 'Lunch', 'Lunch on Friday?');
    const t = await turn({ sessionId: 'voice:s10-v1', toolset: 'v2', event: 'open', focusPatch: focusOn('v10v'), voice: { attention: 'screen' } });
    assert.deepEqual([t.of('reading').length, t.of('speak').map((e) => [e.kind, e.text])], [0, [['intro', 'From Bob Stone — Lunch on Friday?']]]);
  });

  // ── 3: triage summaries with pointers, new since last read, one-line intros for read mail ──
  const it = await jiti.import(path.join(root, 'src/lib/agent/intro-text.ts'));
  const intros = await jiti.import(path.join(root, 'src/lib/agent/intros.ts'));
  const T = Date.parse('2026-11-27T15:00:00Z');
  const msg = (id, from, hoursAgo, body, labels = ['INBOX', 'UNREAD']) => ({ id, threadId: 'th', subject: 'Demo day', snippet: '', date: new Date(T - hoursAgo * 3_600_000).toISOString(), from, to: [{ email: 'greg@example.com' }], body, labels, isRead: !labels.includes('UNREAD') });
  const maya = { name: 'Maya Chen', email: 'maya@example.edu' };
  const greg = { name: 'Greg', email: 'greg@example.com' };

  test('S10 · readStateOf: read = no UNREAD label or written by Greg; new = from others after the newest such message; nothing new = seen', () => {
    const t = (messages) => ({ id: 'th', subject: 'Demo day', messages });
    const all = it.readStateOf(t([msg('a', maya, 50, 'x', ['INBOX']), msg('b', maya, 2, 'y', ['INBOX'])]), 'greg@example.com');
    assert.deepEqual([all.seen, all.newCount, all.lastReadAt], [true, 0, T - 2 * 3_600_000]);
    const one = it.readStateOf(t([msg('a', maya, 50, 'x', ['INBOX']), msg('b', maya, 2, 'y')]), 'greg@example.com');
    assert.deepEqual([one.seen, one.newCount, one.lastReadAt, one.newIds], [false, 1, T - 50 * 3_600_000, ['b']]);
    const replied = it.readStateOf(t([msg('a', maya, 70, 'x'), msg('g', greg, 48, 'mine', ['SENT']), msg('b', maya, 30, 'y'), msg('c', { name: 'Dana', email: 'dana@corp.com' }, 3, 'z')]), 'greg@example.com');
    assert.deepEqual([replied.newCount, replied.lastReadAt, replied.newIds], [2, T - 48 * 3_600_000, ['b', 'c']], 'his own reply is where his knowledge ends');
    const never = it.readStateOf(t([msg('a', maya, 9, 'x'), msg('b', maya, 5, 'y'), msg('c', maya, 1, 'z')]), 'greg@example.com');
    assert.deepEqual([never.seen, never.newCount, never.lastReadAt], [false, 3, undefined]);
  });

  test('S10 · pointers: a quote is kept only as an exact substring after normalizing case, whitespace, quotes and dashes — returned as the ORIGINAL passage; numbers must be copied', () => {
    const text = 'Hi Greg,\n\nWe need two demo-day volunteers by the 14th — can you help?\nThe “run-through” is in SC 304.';
    assert.equal(it.locateQuote(text, 'we need two Demo-Day volunteers by the 14th'), 'We need two demo-day volunteers by the 14th');
    assert.equal(it.locateQuote(text, 'the "run-through" is in  SC 304'), 'The “run-through” is in SC 304');
    assert.equal(it.locateQuote(text, 'by the 14th - can you help'), 'by the 14th — can you help');
    assert.equal(it.locateQuote(text, 'we need three volunteers'), null, 'not in the email: dropped');
    assert.equal(it.locateQuote(text, 'SC'), null, 'too short to point at anything');
    assert.equal(it.numbersVerbatim('She needs two volunteers by the 14th.', text), true);
    assert.equal(it.numbersVerbatim('She needs two volunteers by the 15th.', text), false);
    assert.equal(it.numbersVerbatim('The run-through is in SC 304.', text), true);
  });

  test('S10 · summaryDraft: triage sentences (≤ 30 words), invented numbers dropped, pointers fixed to the passage, ask / category / one-line form; a thread read up to a point opens with "Two new since …"', () => {
    const thread = { id: 'th', subject: 'Demo day', messages: [msg('a', maya, 100, 'Kickoff notes for the demo.', ['INBOX']), msg('b', maya, 30, 'We need two demo-day volunteers by the 14th — can you help?'), msg('c', maya, 2, 'Also: the run-through is in SC 304 at 4 pm on Thursday.')] };
    const row = it.introRow(thread, 'greg@example.com');
    assert.deepEqual([row.read.newCount, row.newMessages.map((m) => m.id)], [2, ['b', 'c']]);
    const draft = it.summaryDraft({
      sentences: [
        { text: 'She needs two demo-day volunteers by the 14th', quote: 'we need two demo-day volunteers by the 14th' },
        { text: 'The run-through is at 5 pm.', quote: 'run-through is in SC 304 at 4 pm' },
        { text: 'The run-through is in SC 304 at 4 pm on Thursday.', quote: 'the run-through is in SC 304 at 4 pm on Thursday' },
        { text: 'A fourth sentence never fits.' },
      ],
      line: 'Two demo-day volunteers by the 14th',
      ask: 'Two demo-day volunteers by the 14th.',
      category: 'needs_you',
    }, row, T, 'America/New_York');
    assert.deepEqual(draft.summary.sentences, [
      { text: 'Two new since Monday: She needs two demo-day volunteers by the 14th.', quote: 'We need two demo-day volunteers by the 14th', messageId: 'b' },
      { text: 'The run-through is in SC 304 at 4 pm on Thursday.', quote: 'the run-through is in SC 304 at 4 pm on Thursday', messageId: 'c' },
    ], 'the 5 pm sentence is not in the email: dropped');
    assert.deepEqual([draft.summary.scope, draft.summary.newCount, draft.summary.ask, draft.summary.category, draft.summary.line, draft.summary.messageId], ['new', 2, 'Two demo-day volunteers by the 14th', 'needs_you', 'Two demo-day volunteers by the 14th.', 'c']);
    assert.equal(draft.line, 'From Maya Chen: Two new since Monday: She needs two demo-day volunteers by the 14th. The run-through is in SC 304 at 4 pm on Thursday.');
    const long = it.summaryDraft({ sentences: [{ text: Array.from({ length: 40 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}`).join(' ') }], line: 'x y' }, { ...row, read: { seen: false, newCount: 1 } }, T);
    assert.equal(long.summary.sentences[0].text.split(' ').length, 30);
    assert.equal(it.summaryDraft({ sentences: [{ text: 'Want me to reply?' }], line: '' }, row, T), null, 'questions are not summaries');
    // Read since: the one-line form, its first pointer kept.
    const seen = it.summaryNow(draft.summary, { seen: true, newCount: 0 });
    assert.deepEqual([seen.scope, seen.sentences], ['seen', [{ text: 'Two demo-day volunteers by the 14th.', quote: 'We need two demo-day volunteers by the 14th', messageId: 'b' }]]);
  });

  test('S10 · spokenSummary: each sentence\'s exact range in the speak text, the prefix outside; another line claims none', () => {
    const summary = { sentences: [{ text: 'She needs two volunteers by the 14th.' }, { text: 'It is in SC 304.' }], scope: 'latest', messageId: 'm' };
    const text = 'From Maya Chen — She needs two volunteers by the 14th. It is in SC 304.';
    const spoken = loop.spokenSummary(text, summary);
    assert.deepEqual(spoken.spans.map(([a, b]) => text.slice(a, b)), ['She needs two volunteers by the 14th.', 'It is in SC 304.']);
    assert.equal(spoken.spans[0][0], 'From Maya Chen — '.length);
    assert.equal(loop.spokenSummary('From Maya Chen — something else.', summary), null);
    const lower = loop.spokenSummary('Two new since Monday: she asks. Fine.', { sentences: [{ text: 'two new since Monday: she asks.' }, { text: 'Fine.' }], scope: 'new', messageId: 'm' });
    assert.deepEqual([lower.spans, lower.sentences[0].text], [[[0, 31], [32, 37]], 'Two new since Monday: she asks.'], 'the short-intro style capitalizes the first letter: still aligned');
  });

  const longBody = 'Hi Greg,\n\nWe need two demo-day volunteers by the 14th — can you help? The run-through is in SC 304 at 4 pm on Thursday, and we will walk through the stations, the timing of each group, and what the judges look for. Bring the rubric if you still have it, and tell me if you cannot make it so I can plan around it. Thanks so much for helping every year.\n\nMaya';
  const record = (threadId, lastMessageId) => ({
    lastMessageId,
    intro: 'From Maya Chen: She needs two demo-day volunteers by the 14th. The run-through is in SC 304 at 4 pm on Thursday.',
    at: Date.now(),
    v: 2,
    summary: { sentences: [{ text: 'She needs two demo-day volunteers by the 14th.', quote: 'We need two demo-day volunteers by the 14th', messageId: lastMessageId }, { text: 'The run-through is in SC 304 at 4 pm on Thursday.', quote: 'The run-through is in SC 304 at 4 pm on Thursday', messageId: lastMessageId }], line: 'Two demo-day volunteers by the 14th.', ask: 'Two demo-day volunteers by the 14th', category: 'needs_you', scope: 'latest', messageId: lastMessageId },
  });

  await testAsync('S10 · a long email: the card carries the summary (pointers, ask, category) and the read state; the intro speaks it with per-sentence spans; once read, the one-line intro', async () => {
    addThread('v10m', 'Maya Chen <maya@example.edu>', 'Demo day', longBody);
    gmail.threads.get('v10m').messages[0].labelIds = ['INBOX', 'UNREAD'];
    store.set('users/u1/threadIntros/v10m', record('v10m', 'v10m-m1'));
    const sid = 'voice:s10-sum';
    const t = await turn({ sessionId: sid, toolset: 'v2', event: 'open', focusPatch: focusOn('v10m'), voice: { attention: 'eyes-free', ui: 'v2' } });
    const header = t.of('item')[0].header;
    assert.deepEqual([header.summary.ask, header.summary.category, header.summary.scope, header.readState], ['Two demo-day volunteers by the 14th', 'needs_you', 'latest', { seen: false, newCount: 1 }]);
    const intro = t.of('speak').find((e) => e.kind === 'intro');
    assert.equal(intro.text, 'From Maya Chen — She needs two demo-day volunteers by the 14th. The run-through is in SC 304 at 4 pm on Thursday.');
    assert.deepEqual(intro.summary.spans.map(([a, b]) => intro.text.slice(a, b)), intro.summary.sentences.map((x) => x.text));
    assert.equal(intro.summary.sentences[0].quote, 'We need two demo-day volunteers by the 14th');
    assert.equal(t.of('reading').length, 0, 'a long email is summarized, not read');
    // Greg read it (in Gmail, or here): the one-line intro, same pointer.
    gmail.threads.get('v10m').messages[0].labelIds = ['INBOX'];
    const again = await turn({ sessionId: 'voice:s10-sum2', toolset: 'v2', event: 'open', focusPatch: focusOn('v10m'), voice: { attention: 'eyes-free', ui: 'v2' } });
    const seen = again.of('speak').find((e) => e.kind === 'intro');
    assert.equal(seen.text, 'From Maya Chen — Two demo-day volunteers by the 14th.');
    assert.deepEqual([seen.summary.scope, again.of('item')[0].header.readState.seen], ['seen', true]);
  });

  // ── 4: "where does it say that?" ──
  const read = await jiti.import(path.join(root, 'src/lib/agent/tools/read.ts'));
  const reflex = await jiti.import(path.join(root, 'src/lib/agent/reflex.ts'));

  test('S10 · pickPassage: the model\'s quote (found in a message, else nothing), the sentence asked for or named, the one the client heard, else the last spoken; a sentence without a pointer points at nothing', () => {
    const thread = { messages: [{ id: 'm1', body: 'Old note: the room is SC 210.' }, { id: 'm2', body: 'We need two demo-day volunteers by the 14th — can you help? The run-through is in SC 304.' }] };
    const sentences = [{ text: 'She needs two volunteers by the 14th.', quote: 'We need two demo-day volunteers by the 14th', messageId: 'm2' }, { text: 'The run-through is in SC 304.', quote: 'The run-through is in SC 304', messageId: 'm2' }, { text: 'She thanks you.' }];
    const pick = (ask) => read.pickPassage(thread, sentences, ask);
    assert.equal(pick({}), null, 'the last sentence spoken has no pointer: say so, never a nearby passage');
    assert.deepEqual(pick({ heard: 1 }), { quote: 'The run-through is in SC 304', messageId: 'm2', sentence: 1 });
    assert.deepEqual(pick({ sentence: 0, heard: 1 }), { quote: 'We need two demo-day volunteers by the 14th', messageId: 'm2', sentence: 0 });
    assert.equal(pick({ about: 'the 14th' }).sentence, 0);
    assert.equal(pick({ about: 'the run-through room' }).sentence, 1);
    assert.deepEqual(pick({ quote: 'the room is sc 210' }), { quote: 'the room is SC 210', messageId: 'm1' }, 'the model\'s own quote, as the email has it');
    assert.equal(pick({ quote: 'demo-day volunteers by the 14th' }).sentence, 0, 'a quote inside a pointer is that sentence');
    assert.equal(pick({ quote: 'the room moved to SC 500' }), null, 'a quote found nowhere points at nothing');
    assert.equal(read.pickPassage(thread, [{ text: 'x y', quote: 'not in the email at all', messageId: 'm2' }], {}), null, 'a stale pointer is dropped');
    assert.equal(read.pickPassage(thread, null, {}), null);
    assert.equal(read.passageLine('screen', 'x y'), null, 'Brief: the marked passage is the answer');
    assert.equal(read.passageLine('eyes-free', 'The run-through is in SC 304'), 'It says: “The run-through is in SC 304”');
  });

  test('S10 · reflex: "where does it say that?" / "show me where" → show_passage when a summary of the email on screen was heard; without one, or "where is that?" (a place), the model', () => {
    const state = { hasThread: true, hasDraft: false, sendPending: false, batchPending: false, hasSummary: true };
    for (const x of ['Where does it say that?', 'where did she say that', 'Show me where.', 'Where\'s that from?', 'Where is that in the email?', 'show me the passage']) assert.deepEqual(reflex.matchReflex(x, state), { kind: 'tool', tool: 'show_passage', args: {} }, x);
    assert.equal(reflex.matchReflex('Where does it say that?', { ...state, hasSummary: false }), null);
    assert.equal(reflex.matchReflex('Where is that?', state), null);
    assert.equal(reflex.matchReflex('Where does it say the room changed?', state), null, 'a named claim: the model (it quotes the email)');
  });

  await testAsync('S10 · "where does it say that?" after the summary: the passage of the last sentence heard (Full reads it out, Brief is silent), the client\'s sentence when it says one; the model path (get_email show=source) by sentence words', async () => {
    const sid = 'voice:s10-sum';
    const last = store.get(`users/u1/agentSessions/${sid}`).lastSummary;
    assert.deepEqual([last.threadId, last.sentences.length], ['v10m', 2], 'the spoken summary is remembered');
    const full = await turn({ sessionId: sid, toolset: 'v2', userText: 'Where does it say that?', voice: { attention: 'eyes-free', ui: 'v2' } });
    assert.deepEqual(full.of('passage'), [{ type: 'passage', threadId: 'v10m', messageId: 'v10m-m1', quote: 'The run-through is in SC 304 at 4 pm on Thursday', sentence: 1 }]);
    assert.deepEqual(full.of('speak').map((e) => e.text), ['It says: “The run-through is in SC 304 at 4 pm on Thursday”']);
    assert.equal(full.of('turn_metrics')[0].metrics.path, 'reflex');
    const tapped = await turn({ sessionId: sid, toolset: 'v2', userText: 'Show me where.', voice: { attention: 'screen', ui: 'v2', summarySentence: { threadId: 'v10m', sentence: 0 } } });
    assert.deepEqual([tapped.of('passage')[0].sentence, tapped.of('passage')[0].quote, tapped.of('speak').length], [0, 'We need two demo-day volunteers by the 14th', 0]);
    assert.deepEqual(tapped.of('tool_finished').map((e) => e.note), ['Showed where it says that']);
    const asked = await turn({ sessionId: sid, toolset: 'v2', userText: 'Wait, where does it say they need volunteers by the 14th?', voice: { attention: 'screen', ui: 'v2' } }, [{ toolCalls: [{ id: 'toolu_v10p', name: 'get_email', args: { show: 'source', about: 'volunteers by the 14th' } }] }]);
    assert.deepEqual([asked.of('passage')[0].sentence, asked.calls.length], [0, 1], 'one model call: the tool ends the turn');
    const none = await turn({ sessionId: sid, toolset: 'v2', userText: 'Where does it say the room moved?', voice: { attention: 'screen', ui: 'v2' } }, [{ toolCalls: [{ id: 'toolu_v10q', name: 'get_email', args: { show: 'source', quote: 'the room moved to SC 500' } }] }]);
    assert.deepEqual([none.of('passage').length, none.of('speak').map((e) => e.text)], [0, ['I can’t point to one passage for that.']]);
  });

  // ── 5: AI-added phrases in drafts ──
  const builder = await jiti.import(path.join(root, 'src/lib/agent/draft-builder.ts'));
  const policy = await jiti.import(path.join(root, 'src/lib/agent/speech-policy.ts'));

  test('S10 · keepAdded: only exact substrings of the body (trimmed, never normalized), none inside a longer one, ≤ 5, in body order; carryAdded: the client\'s list re-checked, else the stored one while the body is unchanged', () => {
    const body = 'Hi Maya,\n\nThursday at 3 works. I’ll bring the rubric.\n\nBest,\nGreg';
    assert.deepEqual(builder.keepAdded(body, [' I’ll bring the rubric. ', 'Thursday at 3', 'Thursday', 'I\'ll bring the rubric', 'Friday at 4', 7, 'x']), ['Thursday at 3', 'I’ll bring the rubric.']);
    assert.equal(builder.keepAdded(body, undefined), undefined);
    assert.deepEqual(builder.keepAdded(body, ['nope']), []);
    assert.equal(builder.keepAdded('a1 a2 a3 a4 a5 a6 a7', ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']).length, 5);
    const stored = { to: ['m@x'], subject: 's', body, type: 'reply', added: ['Thursday at 3'] };
    assert.deepEqual(builder.carryAdded(stored, { ...stored, added: undefined }).added, ['Thursday at 3'], 'the card sends no list: kept while the body is the same');
    assert.equal('added' in builder.carryAdded(stored, { ...stored, added: undefined, body: `${body} Thanks!` }), false, 'a hand edit ends them');
    assert.equal('added' in builder.carryAdded(stored, { ...stored, added: [] }), false, 'the card says none are left');
    assert.deepEqual(builder.carryAdded(stored, { ...stored, added: ['Thursday at 3', 'invented'] }).added, ['Thursday at 3']);
  });

  test('S10 · addedClause: one clause, ≤ 3 phrases, each ≤ 12 words, trailing punctuation dropped', () => {
    assert.equal(policy.addedClause([]), null);
    assert.equal(policy.addedClause(['Thursday at 3']), 'I added “Thursday at 3”.');
    assert.equal(policy.addedClause(['Thursday at 3', 'I’ll bring the rubric.']), 'I added “Thursday at 3” and “I’ll bring the rubric”.');
    assert.equal(policy.addedClause(['a b', 'c d', 'e f']), 'I added “a b”, “c d” and “e f”.');
    assert.equal(policy.addedClause(['a b', 'c d', 'e f', 'g h', 'i j']), 'I added “a b”, “c d”, “e f” and two more.');
    assert.equal(policy.addedClause(['one two three four five six seven eight nine ten eleven twelve thirteen']), 'I added “one two three four five six seven eight nine ten…”.');
  });

  await testAsync('S10 · draft added: the draft keeps only exact substrings; Full says them in one clause before "Send it?", Brief does not; a revision announces only its own; the card\'s report keeps them until a hand edit', async () => {
    addThread('v10x', 'Maya Chen <maya@example.edu>', 'Demo day', 'Can you help with demo day?');
    const sid = 'voice:s10-added';
    const body = 'Hi Maya,\n\nYes, I can help. I’ll be there Thursday at 3.\n\nBest,\nGreg';
    const full = await turn({ sessionId: sid, toolset: 'v2', userText: 'Tell her yes.', focusPatch: focusOn('v10x'), voice: { attention: 'eyes-free', ui: 'v2' } }, [
      { toolCalls: [{ id: 'toolu_v10x1', name: 'draft', args: { action: 'reply', body, added: ['I’ll be there Thursday at 3.', 'Friday works too'] } }] },
      { toolCalls: [{ id: 'toolu_v10x2', name: 'read_aloud', args: { what: 'draft' } }] },
    ]);
    assert.deepEqual(full.of('draft')[0].draft.added, ['I’ll be there Thursday at 3.']);
    const asked = full.of('speak').filter((e) => e.kind === 'canned').map((e) => e.text);
    assert.match(asked[asked.length - 1], /^I added “I’ll be there Thursday at 3”\. Send it to Maya[^?]*\?$/);
    assert.deepEqual(store.get(`users/u1/agentSessions/${sid}`).draft.added, ['I’ll be there Thursday at 3.']);
    // A revision in Brief: the card marks the phrases; nothing extra is said.
    const revised = body.replace('Best,', 'I’ll bring the rubric.\n\nBest,');
    const brief = await turn({ sessionId: sid, toolset: 'v2', userText: 'Say I\'ll bring the rubric.', voice: { attention: 'screen', ui: 'v2' } }, [
      { toolCalls: [{ id: 'toolu_v10x3', name: 'draft', args: { action: 'revise', body: revised, added: [] } }] },
      { toolCalls: [{ id: 'toolu_v10x4', name: 'read_aloud', args: { what: 'draft' } }] },
    ]);
    assert.deepEqual(brief.of('draft')[0].draft.added, ['I’ll be there Thursday at 3.'], 'the earlier phrase is still in the body');
    assert.ok(brief.of('speak').every((e) => !/I added/.test(e.text)));
    // Full, a revision that adds one: only that one is announced.
    const again = revised.replace('Thursday at 3.', 'Thursday at 3, in SC 304.');
    const rev = await turn({ sessionId: sid, toolset: 'v2', userText: 'Add where.', voice: { attention: 'eyes-free', ui: 'v2' } }, [
      { toolCalls: [{ id: 'toolu_v10x5', name: 'draft', args: { action: 'revise', body: again, added: ['in SC 304'] } }] },
      { toolCalls: [{ id: 'toolu_v10x6', name: 'read_aloud', args: { what: 'draft' } }] },
    ]);
    assert.deepEqual(rev.of('draft')[0].draft.added, ['in SC 304'], 'the old phrase is no longer in the body as it was');
    assert.ok(rev.of('speak').some((e) => e.text.startsWith('I added “in SC 304”. Send it to Maya')));
    // The card reports the draft with each turn: unchanged → kept; edited by hand → gone.
    const stored = store.get(`users/u1/agentSessions/${sid}`).draft;
    const { added: _a, ...reported } = stored;
    void _a;
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Hold on.', draftPatch: reported, voice: { attention: 'screen', ui: 'v2' } });
    assert.deepEqual(store.get(`users/u1/agentSessions/${sid}`).draft.added, ['in SC 304']);
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Hold on.', draftPatch: { ...reported, body: `${reported.body} Thanks!` }, voice: { attention: 'screen', ui: 'v2' } });
    assert.equal(store.get(`users/u1/agentSessions/${sid}`).draft.added, undefined);
  });

  // LAST in the suite: the fast-model client keeps the (fake) key once it has been made.
  await testAsync('S10 · the intro pipeline end to end (ensureIntros → one fast-model call → the v2 record): the triage prompt, the output budget, quotes checked against the email, the summary and its one-line form stored', async () => {
    addThread('v10g', 'Maya Chen <maya@example.edu>', 'Demo day', longBody);
    gmail.threads.get('v10g').messages[0].labelIds = ['INBOX', 'UNREAD'];
    const requests = [];
    const key = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-test-local';
    gmail.external = async (u, init) => {
      if (!u.includes('api.anthropic.com/v1/messages')) return null;
      requests.push(JSON.parse(init.body));
      const input = { intros: [{ thread_id: 'v10g', sentences: [{ text: 'She needs two demo-day volunteers by the 14th.', quote: 'we need two demo-day volunteers by the 14th' }, { text: 'The run-through is Thursday at 4 pm in SC 304.', quote: 'run-through is on Friday' }], line: 'Two demo-day volunteers by the 14th', ask: 'Two demo-day volunteers by the 14th', category: 'needs_you' }] };
      return new Response(JSON.stringify({ id: 'msg_v10g', type: 'message', role: 'assistant', model: 'claude-haiku', content: [{ type: 'tool_use', id: 'toolu_g', name: 'write_intros', input }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 600, output_tokens: 180 } }), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'r-v10g' } });
    };
    try {
      const made = await intros.ensureIntros({ uid: 'u1', accessToken: 'tok', userEmail: 'greg@example.com', threadIds: ['v10g'], tz: 'America/New_York' });
      assert.equal(requests.length, 1, 'one call');
      const req = requests[0];
      assert.deepEqual([req.max_tokens, req.tool_choice, req.tools[0].name], [900, { type: 'tool', name: 'write_intros' }, 'write_intros']);
      assert.match(req.system, /LEAD with what is asked of Greg and by when/);
      assert.match(req.system, /Copy numbers, dates, times, amounts and names exactly/);
      assert.ok(req.system.length / 4 < 800, `fixed prompt ≈ ${Math.round(req.system.length / 4)} tokens`);
      assert.match(req.messages[0].content, /Thread v10g\nFrom: Maya Chen <maya@example\.edu>\nSubject: Demo day\nMessages in thread: 1 · Greg has not read this thread\./);
      assert.match(req.messages[0].content, /We need two demo-day volunteers by the 14th/);
      const entry = made.get('v10g');
      assert.deepEqual(entry.summary.sentences, [
        { text: 'She needs two demo-day volunteers by the 14th.', quote: 'We need two demo-day volunteers by the 14th', messageId: 'v10g-m1' },
        { text: 'The run-through is Thursday at 4 pm in SC 304.' },
      ], 'a quote not in the email loses its pointer (the sentence\'s numbers are all in the email)');
      assert.deepEqual([entry.summary.ask, entry.summary.category, entry.summary.scope, entry.readState.seen], ['Two demo-day volunteers by the 14th', 'needs_you', 'latest', false]);
      assert.equal(entry.line, 'From Maya Chen: She needs two demo-day volunteers by the 14th. The run-through is Thursday at 4 pm in SC 304.');
      const stored = store.get('users/u1/threadIntros/v10g');
      assert.deepEqual([stored.v, stored.lastMessageId, stored.summary.line, stored.summary.sentences.length], [2, 'v10g-m1', 'Two demo-day volunteers by the 14th.', 2]);
      // The next prefetch reuses the record: no second call.
      await intros.ensureIntros({ uid: 'u1', accessToken: 'tok', userEmail: 'greg@example.com', threadIds: ['v10g'] });
      assert.equal(requests.length, 1, 'cached');
    } finally {
      gmail.external = null;
      if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = key;
    }
  });
}
