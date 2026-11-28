/** S8 — the client integration's follow-ups (C0.1): page reading reports and resume, archive_rows, speech tied to result rows. */
import path from 'node:path';
import { makeRunner } from './fixtures.mjs';

const jsonResponse = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, store, gmail, addThread, focusOn, toolsFixtures, http, parseVoiceExtras } = h;
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const web = await jiti.import(path.join(root, 'src/lib/server/web-search.ts'));
  const runFixture = makeRunner({ ...h, forgetPeople: people.forgetPeople });

  test('S8 · a page reading report is accepted (threadId page:<ref> with source page and that pageRef); a mismatched one is dropped; email reports are unchanged', () => {
    const base = { hash: '12:abc', place: { message: 0, block: 2, sentence: 0 }, state: 'paused', at: 5 };
    assert.deepEqual(http.parseReadingReport({ ...base, threadId: 'page:w2', source: 'page', pageRef: 'w2' }), { threadId: 'page:w2', hash: '12:abc', place: { message: 0, block: 2, sentence: 0 }, state: 'paused', at: 5, source: 'page', pageRef: 'w2', which: 'all' });
    assert.equal(http.parseReadingReport({ ...base, threadId: 'page:w2', source: 'page', pageRef: 'w3' }), undefined);
    assert.equal(http.parseReadingReport({ ...base, threadId: 'page:w2' }), undefined, 'a page id only with source page');
    assert.equal(http.parseReadingReport({ ...base, threadId: 'page:../x', source: 'page', pageRef: 'w2' }), undefined);
    assert.equal(http.parseReadingReport({ ...base, threadId: 't1' }).threadId, 't1');
    assert.deepEqual(parseVoiceExtras({ reading: { ...base, threadId: 'page:w2', source: 'page', pageRef: 'w2' } }).reading.pageRef, 'w2', 'through the turn request too');
    assert.deepEqual(http.parseCardAction({ kind: 'archive_rows', refs: ['r2', 'r3', 'x9', 'r2'] }), { kind: 'archive_rows', refs: ['r2', 'r3'] });
    assert.equal(http.parseCardAction({ kind: 'archive_rows' }).refs, undefined);
  });

  for (const f of toolsFixtures.filter((x) => x.milestone === 'S8')) {
    await testAsync(`S8 · contract fixture "${f.name}": the real loop emits the contract's events`, async () => {
      const out = await runFixture(f, { file: f.file });
      const results = out[1].find((e) => e.type === 'results').results;
      const lines = out[1].filter((e) => e.type === 'speak');
      assert.deepEqual(lines.map((e) => e.ref), [{ resultsId: results.id }, { threadId: 'fx-dana', resultsId: results.id, row: 'r1' }], 'the count line names the set, the intro its row');
    });
  }

  await testAsync('S8 · archive_rows: after the fixture\'s undo both are back in the inbox; a set that is gone refuses', async () => {
    const sid = 'voice:fx-catch-fyi';
    assert.ok(['fx-promo', 'fx-news'].every((id) => gmail.threads.get(id).messages.at(-1).labelIds.includes('INBOX')));
    const gone = await turn({ uid: 'ufx', sessionId: sid, toolset: 'v2', event: 'card_action', voice: { attention: 'eyes-free', cardAction: { kind: 'archive_rows', refs: ['r2'], resultsId: 'res-nothere' } } });
    assert.equal(gone.of('action').length, 0);
    assert.match(gone.of('speak').map((e) => e.text).join(' '), /Those results are gone/);
  });

  await testAsync('S8 · speech tied to rows: Full labels are one segment per row with its ref; the Brief count line carries the set; walking a results queue names each row', async () => {
    store.set('users/u1/agentIndex/people', { entries: [{ name: 'Maya Chen', email: 'maya@example.edu', count: 9, last: Date.now() }], updatedAt: Date.now() });
    people.forgetPeople('u1');
    for (const [id, subject] of [['s8a', 'Lab schedule'], ['s8b', 'Lab rubric'], ['s8c', 'Lab safety']]) addThread(id, 'Maya Chen <maya@example.edu>', subject, `${subject} details.`);
    addThread('s8cur', 'Sam Lee <sam@x.com>', 'Lunch', 'Lunch?');
    gmail.search.set('from:(maya@example.edu) lab', ['s8a', 's8b', 's8c']);
    const full = await turn({ sessionId: 'voice:s8-full', toolset: 'v2', userText: 'Find the emails from Maya about the lab.', focusPatch: focusOn('s8cur'), voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_s8a', name: 'search_mail', args: { person: 'Maya', about: 'lab' } }] }]);
    const id = full.of('results')[0].results.id;
    assert.deepEqual(full.of('speak').map((e) => [e.text.replace(/^[^,]+, /, ''), e.ref]), [
      ['Three from Maya about lab:', { resultsId: id }],
      ['Lab schedule.', { resultsId: id, row: 'r1', threadId: 's8a' }],
      ['Lab rubric.', { resultsId: id, row: 'r2', threadId: 's8b' }],
      ['Lab safety.', { resultsId: id, row: 'r3', threadId: 's8c' }],
    ]);
    const brief = await turn({ sessionId: 'voice:s8-brief', toolset: 'v2', userText: 'Find the emails from Maya about the lab.', focusPatch: focusOn('s8cur'), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_s8b', name: 'search_mail', args: { person: 'Maya', about: 'lab' } }] }]);
    assert.deepEqual(brief.of('speak').map((e) => e.ref), [{ resultsId: brief.of('results')[0].results.id }]);
    const open = await turn({ sessionId: 'voice:s8-brief', toolset: 'v2', userText: 'Open the first one.', voice: { attention: 'screen' } });
    assert.deepEqual(open.of('speak').find((e) => e.kind === 'intro').ref, { threadId: 's8a', resultsId: brief.of('results')[0].results.id, row: 'r1' });
    const next = await turn({ sessionId: 'voice:s8-brief', toolset: 'v2', userText: 'Next.', voice: { attention: 'screen' } });
    assert.deepEqual(next.of('speak').find((e) => e.kind === 'intro').ref.row, 'r2');
    gmail.search.clear();
  });

  await testAsync('S8 · reading a page: the client\'s page report moves the page cursor; "keep reading" resumes there; the state block says a page is being read; a search mid-read does not move the focus', async () => {
    const pageText = `# Plan\n\n${'First paragraph about the release and its schedule for everyone. '.repeat(2)}\n\n${'Second paragraph about the review meeting with the team next week. '.repeat(2)}\n\n${'Third paragraph about the launch and what comes after it in spring. '.repeat(2)}`;
    const key = process.env.TAVILY_API_KEY;
    process.env.TAVILY_API_KEY = 'tvly-test';
    web.clearWebCache();
    gmail.external = async (u, init) => {
      if (u.includes('api.tavily.com/search')) return jsonResponse({ results: [{ title: 'Plan', url: 'https://plan.example/p', content: 'The plan.' }] });
      if (u.includes('api.tavily.com/extract')) return jsonResponse({ results: [{ url: JSON.parse(init.body).urls[0], raw_content: pageText }] });
      return null;
    };
    try {
      addThread('s8p', 'Bob Stone <bob@corp.com>', 'Plan', 'See the plan.');
      const sid = 'voice:s8-page';
      await turn({ sessionId: sid, toolset: 'v2', userText: 'Look up the plan page.', focusPatch: focusOn('s8p'), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_s8p', name: 'web', args: { query: 'the plan' } }] }, { text: 'Found it.' }]);
      await turn({ sessionId: sid, toolset: 'v2', userText: 'Open the first one.', voice: { attention: 'screen' } });
      const read = await turn({ sessionId: sid, toolset: 'v2', userText: 'Read it.', voice: { attention: 'screen' } });
      const plan = read.of('reading')[0].plan;
      assert.deepEqual([plan.threadId, read.of('reading')[0].reason], ['page:w1', 'tool']);
      const report = { threadId: 'page:w1', source: 'page', pageRef: 'w1', hash: plan.hash, place: { message: 0, block: 2, sentence: 0 }, state: 'paused', at: Date.now() };
      const q = await turn({ sessionId: sid, toolset: 'v2', userText: 'When is the review?', voice: parseVoiceExtras({ attention: 'screen', reading: report }) }, [{ text: 'Next week.' }]);
      const state = q.calls[0].messages.at(-1).content.find((b) => b.type === 'text' && b.text.startsWith('<state>')).text;
      assert.match(state, /The user is listening to the page \(plan\.example\) being read aloud — paused at paragraph 3 of 4\./);
      assert.deepEqual(doc(sid).readCursor.place, report.place, 'the page cursor follows the reader');
      const go = await turn({ sessionId: sid, toolset: 'v2', userText: 'Keep reading.', voice: { attention: 'screen' } });
      assert.deepEqual([go.of('reading')[0].reason, go.of('reading')[0].startAt], ['resume', report.place]);
      const again = await turn({ sessionId: sid, toolset: 'v2', userText: 'Keep going please and tell me more.', voice: parseVoiceExtras({ attention: 'screen', reading: { ...report, state: 'reading' } }) }, [{ toolCalls: [{ id: 'toolu_s8r', name: 'read_aloud', args: { what: 'resume' } }] }]);
      assert.deepEqual([again.of('reading')[0].plan.threadId, again.of('reading')[0].reason], ['page:w1', 'resume'], 'the model\'s resume on the page card continues the page');
      gmail.search.set('from:(maya@example.edu)', ['s8a']);
      const mid = await turn({ sessionId: sid, toolset: 'v2', userText: 'Find mail from Maya.', voice: parseVoiceExtras({ attention: 'screen', reading: { ...report, state: 'reading' } }) }, [{ toolCalls: [{ id: 'toolu_s8m', name: 'search_mail', args: { person: 'Maya' } }] }]);
      assert.deepEqual([mid.of('focus').length, doc(sid).focus.subject], [0, 'page'], 'reading wins: the hit goes in the aside');
      gmail.search.clear();
    } finally {
      gmail.external = null;
      if (key === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = key;
    }
  });
}
