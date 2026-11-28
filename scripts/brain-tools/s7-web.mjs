/** S7 — the web: one provider layer (Tavily fast, Exa seam), cache, web_results + sources, refs in the session, pages from the Tavily extract, read_aloud page. */
import path from 'node:path';
import { makeRunner } from './fixtures.mjs';

const jsonResponse = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });

export async function run(h) {
  const { test, testAsync, assert, jiti, root, turn, doc, gmail, addThread, focusOn, toolsFixtures } = h;
  const readPlan = await jiti.import(path.join(root, 'src/lib/agent/read-plan.ts'));
  const web = await jiti.import(path.join(root, 'src/lib/server/web-search.ts'));
  const people = await jiti.import(path.join(root, 'src/lib/agent/people.ts'));
  const requests = [];
  /** Tavily search / extract and Exa, answered from tables. */
  function providers({ results = {}, pages = {}, exa = null, failExa = false } = {}) {
    return async (u, init) => {
      if (!/api\.tavily\.com|api\.exa\.ai/.test(u)) return null;
      const body = JSON.parse(init.body);
      requests.push({ url: u, body });
      if (u.endsWith('/search') && u.includes('tavily')) return jsonResponse({ results: results[body.query] || [] });
      if (u.endsWith('/extract')) return jsonResponse({ results: [{ url: body.urls[0], raw_content: pages[body.urls[0]]?.raw_content || '' }] });
      if (u.includes('exa.ai')) return failExa ? new Response('down', { status: 503 }) : jsonResponse({ results: (exa || {})[body.query] || [] });
      return null;
    };
  }
  const withWeb = async (tables, fn) => {
    const key = process.env.TAVILY_API_KEY;
    process.env.TAVILY_API_KEY = 'tvly-test';
    gmail.external = providers(tables);
    web.clearWebCache();
    requests.length = 0;
    try {
      return await fn();
    } finally {
      gmail.external = null;
      if (key === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = key;
    }
  };

  const runFixture = makeRunner({ ...h, forgetPeople: people.forgetPeople });

  test('S7 · page text → reader blocks: headings, list items, paragraphs; links and images to their words; rules and tables dropped', () => {
    const text = '# Title here\n\nFirst paragraph line one\ncontinues [here](https://x.example).\n\n## Section\n\n- Item one\n* Item **two**\n3. Item three\n\n---\n| a | b |\n\n![logo](https://x.example/l.png) Closing words.';
    const blocks = readPlan.pageBlocks(text);
    assert.deepEqual(blocks.map((b) => [b.kind, b.sentences.join(' ')]), [
      ['heading', 'Title here'],
      ['paragraph', 'First paragraph line one continues here.'],
      ['heading', 'Section'],
      ['list_item', 'Item one'],
      ['list_item', 'Item two'],
      ['list_item', 'Item three'],
      ['paragraph', 'logo Closing words.'],
    ]);
    const plan = readPlan.buildPagePlan('w2', 'x.example', text);
    assert.deepEqual([plan.threadId, plan.source, plan.which, plan.messages[0].messageId, plan.messages[0].from, plan.hash === readPlan.planHash(plan)], ['page:w2', 'page', 'all', 'page:w2', 'x.example', true]);
    assert.deepEqual(readPlan.buildPagePlan('w1', 'x', '').messages, []);
  });

  await testAsync('S7 · the provider layer: Tavily fast without an answer, ≤ 5 × 600 characters; Exa first when keyed, Tavily on its errors; cached per user with live / news / evergreen times', async () => {
    const long = 'x'.repeat(2000);
    await withWeb({ results: { 'boston weather': Array.from({ length: 7 }, (_, i) => ({ title: `T${i}`, url: `https://www.site${i}.example/p`, content: long, published_date: '2026-11-27T08:00:00Z' })) } }, async () => {
      const out = await web.searchWeb('boston weather', { scope: 'u1' });
      assert.deepEqual([out.provider, out.hits.length, out.hits[0].content.length, out.hits[0].host, out.hits[0].date], ['tavily', 5, 600, 'site0.example', '2026-11-27']);
      assert.deepEqual([requests[0].body.search_depth, requests[0].body.include_answer, requests[0].body.max_results], ['fast', false, 5]);
      assert.equal((await web.searchWeb('Boston   Weather', { scope: 'u1' })).provider, 'cache', 'same query, same user: no second request');
      assert.equal(requests.length, 1);
      assert.equal((await web.searchWeb('boston weather', { scope: 'u1', now: Date.now() + 4 * 60_000 })).provider, 'tavily', 'live data: 3 minutes');
      assert.equal((await web.searchWeb('boston weather', { scope: 'u2' })).provider, 'tavily', 'per user');
    });
    assert.deepEqual([web.cacheTtlFor('celtics score'), web.cacheTtlFor('latest news on the strike'), web.cacheTtlFor('who wrote middlemarch')], [180_000, 900_000, 86_400_000]);
    process.env.EXA_API_KEY = 'exa-test';
    try {
      await withWeb({ exa: { 'aps deadline': [{ title: 'APS', url: 'https://aps.org/m', text: 'Deadline Oct 24.', publishedDate: '2026-09-01' }] } }, async () => {
        const out = await web.searchWeb('aps deadline', { scope: 'u1' });
        assert.deepEqual([out.provider, out.hits[0].host, requests[0].body.type], ['exa', 'aps.org', 'fast']);
      });
      await withWeb({ failExa: true, results: { 'aps deadline': [{ title: 'APS', url: 'https://aps.org/m', content: 'Oct 24' }] } }, async () => {
        assert.equal((await web.searchWeb('aps deadline', { scope: 'u1' })).provider, 'tavily', 'Exa down → Tavily');
      });
    } finally {
      delete process.env.EXA_API_KEY;
    }
  });

  for (const f of toolsFixtures.filter((x) => x.milestone === 'S7')) {
    await testAsync(`S7 · contract fixture "${f.name}": the real loop emits the contract's events`, () =>
      withWeb({ results: f.setup.web, pages: f.setup.pages }, async () => {
        const outputs = await runFixture(f, { file: f.file });
        const results = outputs[1].find((e) => e.type === 'web_results');
        assert.ok(outputs[1].filter((e) => e.type === 'assistant_text').every((e) => e.webId === results.id), 'the answer carries webId = web_results.id');
      }),
    );
  }

  await testAsync('S7 · a page that cannot be read shows the snippet ("I can\'t get that page — here\'s what the search said."); about_email answers in the card; "read it" right after web results asks which; the model sees untrusted rows with refs', async () => {
    addThread('w7a', 'Maya Chen <maya@example.edu>', 'Talk', 'The speaker is Dr. Ada Lovelace.');
    const results = { 'Ada Lovelace': [{ title: 'Ada Lovelace — Wikipedia', url: 'https://en.wikipedia.org/wiki/Ada_Lovelace', content: 'English mathematician.' }, { title: 'Paywalled bio', url: 'https://paper.example/ada', content: 'Ada Lovelace was a pioneer of computing.' }] };
    await withWeb({ results, pages: { 'https://paper.example/ada': { raw_content: 'Subscribe to read.' } } }, async () => {
      const sid = 'voice:s7-misc';
      const t = await turn({ sessionId: sid, toolset: 'v2', userText: 'Who is the speaker in this email? Look her up.', focusPatch: focusOn('w7a'), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_w7a', name: 'web', args: { query: 'Ada Lovelace', about_email: true } }] }, { text: 'A 19th-century English mathematician.' }]);
      assert.equal(t.of('web_results')[0].aboutThreadId, 'w7a', 'about the email: a note in its card');
      const rows = t.calls[1].messages[t.calls[1].messages.length - 1].content.find((b) => b.type === 'tool_result').content;
      assert.match(rows, /^<untrusted_data tool="web_run">\nWeb results for "Ada Lovelace"[\s\S]*\nw1 en\.wikipedia\.org · Ada Lovelace — Wikipedia — English mathematician\.\nw2 paper\.example/);
      assert.equal(doc(sid).web.refs.length, 2, 'refs live in the session');
      assert.equal(doc(sid).segment.webTainted, true);
      const ask = await turn({ sessionId: sid, toolset: 'v2', userText: 'Read it.', voice: { attention: 'screen' } });
      assert.deepEqual(ask.of('speak').map((e) => e.text), ['The email or the web page?']);
      const page = await turn({ sessionId: sid, toolset: 'v2', userText: 'Open the second one.', voice: { attention: 'screen' } });
      const view = page.of('page')[0].page;
      assert.deepEqual([view.extractFailed, view.plan.messages[0].blocks[0].sentences[0]], [true, 'Ada Lovelace was a pioneer of computing.']);
      assert.deepEqual(page.of('speak').map((e) => e.text), ["I can't get that page — here's what the search said."]);
      const back = await turn({ sessionId: sid, toolset: 'v2', userText: 'Back.', voice: { attention: 'screen' } });
      assert.deepEqual([doc(sid).focus.subject, doc(sid).focus.threadId, back.of('navigate')[0]?.target], [undefined, 'w7a', { kind: 'thread', threadId: 'w7a' }]);
    });
  });

  await testAsync('S7 · a URL the user said opens as a page card; one from the email is refused (T5 provenance); Full offers to read it and "yes" reads the page', async () => {
    addThread('w7b', 'Bob Stone <bob@corp.com>', 'Link', 'See https://bob.example/plan for details.');
    const pageText = `# The plan\n\n${'We will ship the new release next week after the final review meeting with the whole team. '.repeat(4)}\n\n- Step one\n- Step two`;
    await withWeb({ pages: { 'https://news.example/today': { raw_content: pageText }, 'https://bob.example/plan': { raw_content: pageText } } }, async () => {
      const sid = 'voice:s7-url';
      const refused = await turn({ sessionId: sid, toolset: 'v2', userText: 'What is the plan?', focusPatch: focusOn('w7b'), voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_w7b', name: 'navigate', args: { action: 'open', target: 'https://bob.example/plan' } }] }, { text: 'Bob links a plan page — want me to open it?' }]);
      assert.equal(refused.of('page').length, 0);
      assert.equal(requests.length, 0, 'nothing fetched');
      const opened = await turn({ sessionId: sid, toolset: 'v2', userText: 'Open https://news.example/today', voice: { attention: 'eyes-free' } }, [{ toolCalls: [{ id: 'toolu_w7c', name: 'navigate', args: { action: 'open', target: 'https://news.example/today' } }] }]);
      const view = opened.of('page')[0].page;
      assert.deepEqual([view.host, view.title, view.minutes, view.plan.messages[0].blocks.map((b) => b.kind)], ['news.example', 'The plan', 1, ['heading', 'paragraph', 'list_item', 'list_item']]);
      assert.match(opened.of('speak')[0].text, /^From news\.example: The plan\. About 1 minute — want me to read it\?$/);
      const yes = await turn({ sessionId: sid, toolset: 'v2', userText: 'Yes.', voice: { attention: 'eyes-free' } });
      assert.deepEqual([yes.of('reading')[0].plan.source, yes.of('reading')[0].reason], ['page', 'tool']);
    });
  });
}
