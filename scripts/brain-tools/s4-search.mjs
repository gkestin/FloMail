/** S4 — MailBackend, search_mail (people index, dates, one relaxation, refs, lastList), the focus stack, results queues, catch-up. */
import path from 'node:path';
import { makeRunner } from './fixtures.mjs';

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, store, gmail, addThread, focusOn, toolsFixtures, runTurn, CollectSink, scripted } = h;
  const dates = await jiti.import(path.join(root, 'src/lib/agent/mail-dates.ts'));
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const results = await jiti.import(path.join(root, 'src/lib/agent/tools/results.ts'));
  const runFixture = makeRunner({ ...h, forgetPeople: people.forgetPeople });

  test('S4 · dates in the user\'s time zone → epoch seconds (Gmail reads date strings as Pacific); fuzzy spans widen by a week', () => {
    const tz = 'America/New_York';
    const now = Date.parse('2026-11-27T15:38:00Z'); // Fri 10:38 AM EST
    const lastMonth = dates.compileWhen({ phrase: 'last month' }, now, tz);
    assert.equal(new Date(lastMonth.core.after).toISOString(), '2026-10-01T04:00:00.000Z', 'Oct 1 midnight EDT');
    assert.equal(new Date(lastMonth.core.before).toISOString(), '2026-11-01T04:00:00.000Z');
    assert.equal(lastMonth.after, lastMonth.core.after - 7 * 86_400_000);
    assert.deepEqual(dates.dateOperators(lastMonth), [`after:${Math.floor(lastMonth.after / 1000)}`, `before:${Math.floor(lastMonth.before / 1000)}`]);
    assert.equal(new Date(dates.compileWhen({ phrase: 'yesterday' }, now, tz).after).toISOString(), '2026-11-26T05:00:00.000Z');
    assert.equal(new Date(dates.compileWhen({ phrase: 'since Monday' }, now, tz).after).toISOString(), '2026-11-23T05:00:00.000Z');
    assert.equal(new Date(dates.compileWhen({ phrase: 'since 9' }, now, tz).after).toISOString(), '2026-11-27T14:00:00.000Z');
    assert.equal(new Date(dates.compileWhen({ phrase: 'in November' }, now, tz).core.after).toISOString(), '2026-11-01T04:00:00.000Z');
    assert.equal(new Date(dates.compileWhen({ after: '2026-11-03', before: '2026-11-03' }, now, tz).before).toISOString(), '2026-11-04T05:00:00.000Z');
    assert.equal(dates.compileWhen({ phrase: 'when the moon is full' }, now, tz), null);
    assert.equal(new Date(dates.catchUpSince(Date.parse('2026-11-26T20:00:00Z'), now, tz)).toISOString(), '2026-11-27T14:00:00.000Z', 'later of the last session and 9 AM');
    assert.equal(dates.catchUpSince(Date.parse('2026-11-27T15:00:00Z'), now, tz), Date.parse('2026-11-27T15:00:00Z'));
    assert.deepEqual([dates.spokenDay(Date.parse('2026-11-24T14:00:00Z'), now, tz), dates.spokenDay(Date.parse('2026-11-03T15:00:00Z'), now, tz), dates.spokenDay(Date.parse('2025-09-15T15:00:00Z'), now, tz)], ['Tuesday', 'November 3', 'September 15, 2025']);
  });

  test('S4 · people: spelling AND sound ("Maia", "Myra" → Maya), the registrar, an address; two strong candidates → ask; automated senders never indexed', () => {
    const now = Date.parse('2026-11-27T15:38:00Z');
    const entries = [
      { name: 'Maya Chen', email: 'maya@example.edu', count: 12, last: now - 86_400_000 },
      { name: 'Registrar', email: 'registrar@college.edu', count: 3, last: now - 5 * 86_400_000 },
      { name: 'Mark Mayer', email: 'mark@example.com', count: 1, last: now - 300 * 86_400_000 },
    ];
    for (const said of ['Maya', 'Maia', 'Mya Chen', 'maya chen']) assert.equal(people.resolvePerson(said, entries, now).matches[0]?.email, 'maya@example.edu', said);
    assert.equal(people.resolvePerson('the registrar', entries, now).matches[0].email, 'registrar@college.edu');
    assert.equal(people.resolvePerson('maya@example.edu', entries, now).matches[0].email, 'maya@example.edu');
    assert.deepEqual(people.resolvePerson('Bartholomew', entries, now).matches, []);
    const two = [...entries, { name: 'Maya Patel', email: 'mpatel@corp.com', count: 11, last: now - 86_400_000 }];
    assert.equal(people.resolvePerson('Maya', two, now).ambiguous, true);
    assert.equal(people.resolvePerson('Maya Chen', two, now).ambiguous, false);
    assert.equal(people.soundKey('Kristin'), people.soundKey('Christine').replace(/^K/, 'K'));
    const merged = people.mergePeople([{ email: 'a@x.com', count: 2, last: 1 }], [{ email: 'A@x.com', at: 5 }, { email: 'noreply@shop.com', at: 6 }, { name: 'Bo', email: 'bo@y.com', at: 7 }]);
    assert.deepEqual(merged.map((e) => [e.email, e.count, e.last]), [['a@x.com', 3, 5], ['bo@y.com', 1, 7]]);
  });

  test('S4 · one compiled query: resolved addresses, where, has, flags, keywords without filler, dates as epoch seconds; spam / trash only when asked; labels code-written from subjects', () => {
    const span = { after: 1_700_000_000_000, before: 1_700_086_400_000, label: 'last week' };
    const c = results.compileQuery({ person: 'Maya', about: 'the lab schedule', has: ['attachment'], unread: true }, [{ email: 'maya@example.edu' }, { email: 'maya.chen@gmail.com' }], span);
    assert.equal(c.q, 'from:(maya@example.edu OR maya.chen@gmail.com) has:attachment is:unread lab schedule after:1700000000 before:1700086400');
    assert.equal(c.withoutDates, 'from:(maya@example.edu OR maya.chen@gmail.com) has:attachment is:unread lab schedule');
    assert.equal(results.compileQuery({ person: 'Dana', direction: 'to', where: 'sent' }, [], null).q, 'to:(Dana) in:sent');
    assert.equal(results.compileQuery({ about: 'invoice', where: 'archive' }, [], null).q, '-in:inbox -in:sent invoice');
    assert.equal(results.compileQuery({ about: 'invoice', where: 'label:Receipts' }, [], null).q, 'label:"Receipts" invoice');
    assert.equal(results.compileQuery({ about: 'invoice' }, [], null).q, 'invoice', 'all mail: Gmail leaves spam and trash out unless asked');
    assert.equal(results.compileQuery({ about: 'invoice', where: 'spam_trash' }, [], null).q, '{in:spam in:trash} invoice');
    assert.equal(results.compileQuery({ raw_query: 'in:sent label:physics older_than:30d', person: 'x' }, [], null).q, 'in:sent label:physics older_than:30d');
    assert.deepEqual(['Re: Fwd: [Physics 101] Lab safety training today', 'December lab schedule + room change', ''].map(results.rowLabel), ['Lab safety training today', 'December lab schedule room change', 'no subject']);
    assert.equal(results.searchStatus({ person: 'Maya', about: 'the lab' }), 'Searching all mail for Maya · lab…');
    assert.equal(results.searchStatus({ person: 'Dana', where: 'sent' }), 'Searching Sent for Dana…');
  });

  for (const f of toolsFixtures.filter((x) => x.milestone === 'S4')) {
    await testAsync(`S4 · contract fixture "${f.name}": the real loop emits the contract's events`, () => runFixture(f, { file: f.file }));
  }

  // A backend with realistic latencies (§10.2): list 250 ms, thread headers 120 ms each (in parallel), thread 180 ms.
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  function fakeBackend(threads, matches, calls) {
    const meta = (t) => ({ id: t.id, subject: t.subject, snippet: t.snippet, messages: t.messages, labelIds: [...new Set(t.messages.flatMap((m) => m.labelIds))], lastMessageAt: t.messages[t.messages.length - 1].date });
    return () => ({
      kind: 'fake',
      async search(q, options = {}) {
        calls.push(`search ${q}`);
        await delay(250);
        if (options.signal?.aborted) throw new Error('aborted');
        const ids = matches(q);
        return { messages: ids.map((id) => ({ id: `${id}-m1`, threadId: id })), estimate: ids.length };
      },
      async threadHeaders(ids) {
        calls.push(`headers ${ids.length}`);
        await delay(120);
        return ids.map((id) => meta(threads.get(id)));
      },
      async messageHeaders() {
        return [];
      },
      async getThread(id) {
        await delay(180);
        const t = threads.get(id);
        return t ? { id, subject: t.subject, snippet: t.snippet, lastMessageDate: new Date(t.messages[0].date).toISOString(), isRead: true, labels: t.messages[0].labelIds, participants: [], messages: t.messages.map((m) => ({ id: m.id, threadId: id, snippet: '', subject: t.subject, date: new Date(m.date).toISOString(), from: m.from, to: m.to, body: t.snippet, isRead: true, labels: m.labelIds })) } : null;
      },
      modify: async () => calls.push('modify'),
      archive: async () => calls.push('modify'),
      moveToInbox: async () => calls.push('modify'),
      star: async () => calls.push('modify'),
      unstar: async () => calls.push('modify'),
      labels: async () => [],
      clearUnsnoozedLabel: async () => undefined,
      drafts: {},
    });
  }
  const now = Date.now();
  const m = (id, from, name, subject, snippet, at, labels = ['INBOX']) => [id, { id, subject, snippet, messages: [{ id: `${id}-m1`, threadId: id, from: { name, email: from }, to: [{ email: 'greg@example.com' }], cc: [], subject, snippet, date: at, labelIds: labels }] }];
  const fakeThreads = new Map([
    m('fk-cur', 'sam@x.com', 'Sam Lee', 'Lunch', 'Lunch on Friday?', now - 3_600_000),
    m('fk-1', 'maya@example.edu', 'Maya Chen', 'December lab schedule', 'Thursday moves to SC 304', now - 3 * 86_400_000),
    m('fk-2', 'maya@example.edu', 'Maya Chen', 'Coffee?', 'Coffee next week?', now - 9 * 86_400_000),
    m('fk-3', 'news@shop.com', 'Shop', 'Lab coats on sale', 'Sale', now - 2 * 86_400_000, ['INBOX', 'CATEGORY_PROMOTIONS']),
    m('fk-old', 'maya@example.edu', 'Maya Chen', 'Lab safety training', 'Everyone must finish', now - 80 * 86_400_000, []),
  ]);
  const seedPeople = (uid) => {
    store.set(`users/${uid}/agentIndex/people`, { entries: [{ name: 'Maya Chen', email: 'maya@example.edu', count: 12, last: now }, { name: 'Maya Patel', email: 'mpatel@corp.com', count: 2, last: now - 200 * 86_400_000 }], updatedAt: now });
    people.forgetPeople(uid);
  };

  await testAsync('S4 · latency (fake backend: list 250 ms, headers 120 ms, model 400 ms): "find the email from Maya about the lab" — first spoken word ≤ 1.5 s; one list + one headers call; T2 (no second model call)', async () => {
    seedPeople('u1');
    const calls = [];
    const matches = (q) => (q === 'from:(maya@example.edu) lab' ? ['fk-1'] : []);
    addThread('fk-cur', 'Sam Lee <sam@x.com>', 'Lunch', 'Lunch on Friday?');
    const sink = new CollectSink();
    const stamps = [];
    const origEmit = sink.emit.bind(sink);
    const t0 = Date.now();
    sink.emit = (e) => {
      stamps.push([e.type, Date.now() - t0]);
      origEmit(e);
    };
    const model = scripted([{ run: () => delay(400), toolCalls: [{ id: 'toolu_lat', name: 'search_mail', args: { person: 'Maya', about: 'the lab', intent: 'find' } }] }]);
    await runTurn({ uid: 'u1', userEmail: 'greg@example.com', mode: 'voice', sessionId: 'voice:s4-latency', tz: 'America/New_York', sink, provider: model.provider, toolset: 'v2', userText: 'Find the email from Maya about the lab.', focusPatch: focusOn('fk-cur'), voice: { attention: 'screen' }, mail: fakeBackend(fakeThreads, matches, calls) });
    const firstSpeak = stamps.find(([type]) => type === 'speak');
    assert.ok(firstSpeak && firstSpeak[1] <= 1500, `first spoken word at ${firstSpeak?.[1]} ms`);
    assert.deepEqual(calls.filter((c) => !c.startsWith('modify')), ['search from:(maya@example.edu) lab', 'headers 1']);
    assert.equal(model.calls.length, 1, 'the line is code-written: one model call');
    const ev = sink.events;
    assert.deepEqual(ev.filter((e) => e.type === 'speak').map((e) => [e.kind, e.text]).slice(0, 1), [['canned', 'Found it.']], 'one clear hit opens with "Found it."');
    assert.equal(doc('voice:s4-latency').focus.threadId, 'fk-1');
  });

  await testAsync('S4 · zero hits → ONE relaxation (drop the date), reported in words, the trace and the filter line; never into spam or trash', async () => {
    seedPeople('u1');
    const calls = [];
    const matches = (q) => (q.startsWith('from:(maya@example.edu) lab after:') ? [] : q === 'from:(maya@example.edu) lab' ? ['fk-old'] : []);
    const t = await turn({ sessionId: 'voice:s4-relax', toolset: 'v2', userText: 'Find Maya\'s lab email from last week.', focusPatch: focusOn('fk-cur'), voice: { attention: 'eyes-free' }, mail: fakeBackend(fakeThreads, matches, calls) }, [{ toolCalls: [{ id: 'toolu_rel', name: 'search_mail', args: { person: 'Maya', about: 'lab', when: { phrase: 'last week' }, intent: 'find' } }] }]);
    assert.equal(calls.filter((c) => c.startsWith('search')).length, 2);
    assert.ok(calls.every((c) => !/in:spam|in:trash/.test(c)));
    const r = t.of('results')[0].results;
    assert.equal(r.relaxed, 'dropped “last week”');
    assert.match(t.of('tool_finished')[0].trace, /\(dropped “last week” to find them\)$/);
    assert.match(t.of('speak')[0].text, /^Nothing last week — Found it — from /);
    assert.deepEqual(r.rows[0].badges, ['archived']);
    // nothing at all, even relaxed: "none" means none
    const none = await turn({ sessionId: 'voice:s4-relax', toolset: 'v2', userText: 'Find the email from Maya about the budget.', voice: { attention: 'screen' }, mail: fakeBackend(fakeThreads, () => [], []) }, [{ toolCalls: [{ id: 'toolu_none', name: 'search_mail', args: { person: 'Maya', about: 'the budget' } }] }]);
    assert.deepEqual(none.of('speak').map((e) => e.text), ['Nothing from Maya about the budget.']);
    assert.equal(none.of('results')[0].results.rows.length, 0);
  });

  await testAsync('S4 · two strong candidates → one question before any search; ranking: the person over a promo with the keyword; a read in progress never moves the focus (the aside)', async () => {
    store.set('users/u1/agentIndex/people', { entries: [{ name: 'Maya Chen', email: 'maya@example.edu', count: 5, last: now }, { name: 'Maya Patel', email: 'mpatel@corp.com', count: 5, last: now }], updatedAt: now });
    people.forgetPeople('u1');
    const calls = [];
    const ask = await turn({ sessionId: 'voice:s4-ask', toolset: 'v2', userText: 'Find the email from Maya.', focusPatch: focusOn('fk-cur'), voice: { attention: 'screen' }, mail: fakeBackend(fakeThreads, () => ['fk-1'], calls) }, [{ toolCalls: [{ id: 'toolu_ask', name: 'search_mail', args: { person: 'Maya' } }] }]);
    assert.deepEqual(ask.of('speak').map((e) => e.text), ['Maya Chen or Maya Patel?']);
    assert.equal(calls.length, 0, 'no search before the answer');
    seedPeople('u1');
    const ranked = results.rank(
      [fakeThreads.get('fk-3'), fakeThreads.get('fk-1')].map((t) => ({ ...t, labelIds: t.messages[0].labelIds, lastMessageAt: t.messages[0].date })),
      new Map([['fk-3', 'fk-3-m1'], ['fk-1', 'fk-1-m1']]),
      { person: 'Maya', about: 'lab' },
      [{ email: 'maya@example.edu', score: 1, count: 1, last: 0 }],
      null,
      'greg@example.com',
    );
    assert.deepEqual(ranked.map((r) => r.thread.id), ['fk-1', 'fk-3']);
    // reading: the hits go in the aside, the focus stays on the email being read
    const sid = 'voice:s4-reading';
    await turn({ sessionId: sid, event: 'open', focusPatch: focusOn('fk-cur'), voice: { attention: 'eyes-free' } });
    const reading = { threadId: 'fk-cur', which: 'latest', hash: 'h', place: { message: 0, block: 0, sentence: 0 }, state: 'reading', at: Date.now() };
    const r = await turn({ sessionId: sid, toolset: 'v2', userText: 'Find the email from Maya.', voice: { attention: 'eyes-free', reading }, mail: fakeBackend(fakeThreads, () => ['fk-1', 'fk-2'], []) }, [{ toolCalls: [{ id: 'toolu_read', name: 'search_mail', args: { person: 'Maya' } }] }]);
    assert.equal(doc(sid).focus.threadId, 'fk-cur');
    assert.equal(r.of('focus').length, 0);
    assert.match(r.of('speak').map((e) => e.text).join(' '), /^Two from Maya: [\w ]+, December lab schedule\. [\w ]+, Coffee\.$/, 'one segment per row (C0.1)');
  });

  await testAsync('S4 · intent "answer": the rows go to the model, the app says nothing; the state block lists the refs; a client focus patch cannot touch the results queue or the stack', async () => {
    seedPeople('u1');
    const sid = 'voice:s4-answer';
    const t = await turn({ sessionId: sid, toolset: 'v2', userText: 'When did Maya last write about coffee or the lab?', focusPatch: focusOn('fk-cur', ['fk-cur']), voice: { attention: 'screen' }, mail: fakeBackend(fakeThreads, () => ['fk-1', 'fk-2'], []) }, [
      { toolCalls: [{ id: 'toolu_ans', name: 'search_mail', args: { person: 'Maya', intent: 'answer' } }] },
      { text: 'Three days ago, about the lab schedule.' },
    ]);
    assert.equal(t.calls.length, 2);
    assert.deepEqual(t.of('speak').length, 0);
    const result = t.calls[1].messages[t.calls[1].messages.length - 1].content.find((b) => b.type === 'tool_result').content;
    assert.match(result, /r1 Maya Chen · \w+ · “December lab schedule” · Thursday moves to SC 304 · 1 msg · inbox/);
    assert.doesNotMatch(result, /fk-1/, 'no ids for the model (T4)');
    assert.equal(doc(sid).focus.subject, 'results');
    const next = await turn({ sessionId: sid, toolset: 'v2', userText: 'Which one is newer?', focusPatch: { folder: 'inbox', queue: ['x', 'y'], queueSource: 'folder', stack: [], subject: 'email' }, mail: fakeBackend(fakeThreads, () => [], []) }, [{ text: 'The first.' }]);
    const state = next.calls[0].messages[next.calls[0].messages.length - 1].content.find((b) => b.type === 'text' && b.text.startsWith('<state>')).text;
    assert.match(state, /On screen: the results card a mail search “Maya Chen · all mail · 2”:\nr1 Maya Chen/);
    assert.deepEqual([doc(sid).focus.subject, doc(sid).focus.queueSource, doc(sid).focus.stack.length], ['results', 'results', 1], 'the server owns the results queue and the stack');
  });

  await testAsync('S4 · "archive it" on a result walks on to the next result; "Already archived." for an archived one; inbox from a result goes back to the queue under it', async () => {
    seedPeople('u1');
    for (const [id, t] of fakeThreads) addThread(id, `${t.messages[0].from.name} <${t.messages[0].from.email}>`, t.subject, t.snippet);
    gmail.threads.get('fk-old').messages[0].labelIds = [];
    const sid = 'voice:s4-walk';
    await turn({ sessionId: sid, event: 'open', focusPatch: focusOn('fk-cur', ['fk-cur']), voice: { attention: 'eyes-free' } });
    gmail.search.set('from:(maya@example.edu)', ['fk-1', 'fk-2', 'fk-old', 'fk-3']);
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Show me everything from Maya.', voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_walk', name: 'search_mail', args: { person: 'Maya' } }] }]);
    assert.deepEqual([doc(sid).focus.queueSource, doc(sid).focus.index], ['results', 0]);
    const first = doc(sid).focus.threadId;
    const a = await turn({ sessionId: sid, toolset: 'v2', userText: 'Archive it.', voice: { attention: 'eyes-free' } });
    assert.deepEqual(a.of('action').map((e) => e.threadIds), [[first]]);
    assert.equal(doc(sid).focus.index, 1, 'on to the next result');
    while (doc(sid).focus.threadId !== 'fk-old') await turn({ sessionId: sid, toolset: 'v2', userText: 'Next.', voice: { attention: 'eyes-free' } });
    const already = await turn({ sessionId: sid, toolset: 'v2', userText: 'Archive it.', voice: { attention: 'eyes-free' } });
    assert.match(already.of('speak').map((e) => e.text).join(' '), /Already archived/);
    const inbox = await turn({ sessionId: sid, toolset: 'v2', userText: 'Go to the inbox.', voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_inbox', name: 'navigate', args: { action: 'inbox' } }] }]);
    assert.equal(inbox.of('results_closed').length, 1);
    assert.deepEqual([doc(sid).focus.queueSource, doc(sid).focus.queue, doc(sid).focus.stack], ['voice', ['fk-cur'], undefined]);
    gmail.search.clear();
  });

  await testAsync('S4 · the person index: the nightly job and the voice-open top-up harvest To/Cc of sent mail (automated addresses dropped)', async () => {
    const { runPeopleIndexJob } = await jiti.import(path.join(root, 'src/lib/server/jobs/people-index.ts'));
    store.delete('users/u9/agentIndex/people');
    const sent = {
      kind: 'fake',
      search: async (q) => (q === 'in:sent' ? { messages: [{ id: 's1', threadId: 'st1' }, { id: 's2', threadId: 'st2' }], estimate: 2 } : { messages: [], estimate: 0 }),
      messageHeaders: async (ids) => ids.map((id) => ({ id, threadId: 't', from: { email: 'greg@example.com' }, to: [{ name: 'Maya Chen', email: 'maya@example.edu' }], cc: id === 's2' ? [{ email: 'noreply@shop.com' }, { name: 'Dana Wu', email: 'dana@corp.com' }] : [], subject: '', snippet: '', date: now, labelIds: ['SENT'] })),
    };
    assert.equal(await people.harvestPeople('u9', sent, 'greg@example.com', 500), 4);
    const index = store.get('users/u9/agentIndex/people');
    assert.deepEqual(index.entries.map((e) => [e.email, e.count]), [['maya@example.edu', 2], ['dana@corp.com', 1]]);
    index.updatedAt = now - 30 * 3_600_000;
    // Only u9 may be stale here: fixtures stamp their indexes at a fixed fixture time, which turns stale a day later.
    for (const key of [...store.keys()]) if (key.endsWith('/agentIndex/people') && key !== 'users/u9/agentIndex/people') store.delete(key);
    const out = await runPeopleIndexJob({ now: new Date(now), log: () => undefined, backendFor: async () => sent, userEmailOf: async () => 'greg@example.com' });
    assert.deepEqual([out.scanned, out.harvested], [1, 1]);
    assert.ok(store.get('users/u9/agentIndex/people').updatedAt >= now);
  });
}
