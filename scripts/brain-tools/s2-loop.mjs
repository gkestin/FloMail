/** S2 — tool-loop mechanics: callId, early tool_started from the stream, tool_status, skipped, read-only calls in parallel, abort, what / trace, spokenLabel. */
import path from 'node:path';

export async function run({ test, testAsync, assert, jiti, root, turn, doc, addThread, focusOn, gmail }) {
  await testAsync('S2 · the real Anthropic stream: onToolStart fires at content_block_start with the id and name, before the arguments are complete', async () => {
    const { anthropicProvider } = await jiti.import(path.join(root, 'src/lib/agent/providers/anthropic.ts'));
    const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const body = sse([
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_stream_1', name: 'search_mail', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"person":"Ma' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'ya"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } },
      { type: 'message_stop' },
    ]);
    const seen = [];
    const realFetch = globalThis.fetch;
    const key = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-test-local';
    globalThis.fetch = async (url, init) => (String(url).includes('api.anthropic.com') ? new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': 'r1' } }) : realFetch(url, init));
    try {
      const step = await anthropicProvider.step({
        modelId: 'claude-haiku-5-5', mode: 'voice', system: 'S', tools: [], receipts: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'Find Maya.' }] }], maxTokens: 50,
        onText: () => seen.push('text'),
        onToolStart: (id, name) => seen.push(`start ${id} ${name}`),
        onToolInput: (id, partial) => seen.push(`input ${id} ${partial}`),
      });
      assert.deepEqual(seen, ['start toolu_stream_1 search_mail', 'input toolu_stream_1 {"person":"Ma', 'input toolu_stream_1 ya"}']);
      assert.deepEqual(step.toolCalls, [{ id: 'toolu_stream_1', name: 'search_mail', args: { person: 'Maya' } }]);
    } finally {
      globalThis.fetch = realFetch;
      if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = key;
    }
  });

  await testAsync('S2 · early start: tool_started (callId = tool_use id, readOnly, spokenLabel) goes out while the model is still writing — before its final text — and tool_status refines the label', async () => {
    addThread('s2a', 'Sarah Chen <sarah@corp.com>', 'Budget', 'Can we meet about the budget?');
    const t = await turn({ sessionId: 'voice:s2-early', userText: 'Look for the other budget emails from Sarah.', focusPatch: focusOn('s2a') }, [
      { text: 'One sec.', toolCalls: [{ id: 'toolu_s2_1', name: 'search_emails', args: { query: 'from:sarah budget' } }] },
      { text: 'Only this one.' },
    ]);
    assert.deepEqual(t.types.slice(0, 5), ['assistant_text', 'tool_started', 'assistant_text', 'tool_status', 'tool_finished']);
    assert.deepEqual(t.of('tool_started')[0], { type: 'tool_started', name: 'search_emails', label: 'Searching mail…', threadId: 's2a', callId: 'toolu_s2_1', readOnly: true, spokenLabel: 'One sec — searching your mail.' });
    assert.deepEqual(t.of('tool_status')[0], { type: 'tool_status', callId: 'toolu_s2_1', label: 'Searching emails for "from:sarah budget"…' });
    const done = t.of('tool_finished')[0];
    assert.deepEqual([done.callId, done.ok, done.label], ['toolu_s2_1', true, 'Searching emails for "from:sarah budget"…']);
    // v2: the action rides on every event of the run; the trace is the human record (T8)
    addThread('s2b', 'Bob Stone <bob@corp.com>', 'Lunch', 'Lunch Friday?');
    const v = await turn({ sessionId: 'voice:s2-v2', toolset: 'v2', userText: 'Star this one, it matters.', focusPatch: focusOn('s2b'), voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_s2_2', name: 'mail_act', args: { action: 'star' } }] }]);
    assert.deepEqual(v.of('tool_started')[0], { type: 'tool_started', name: 'mail_act', label: 'Working…', threadId: 's2b', callId: 'toolu_s2_2' });
    assert.deepEqual(v.of('tool_status')[0], { type: 'tool_status', callId: 'toolu_s2_2', label: 'Starring…' });
    const fin = v.of('tool_finished')[0];
    assert.deepEqual([fin.name, fin.action, fin.callId, fin.ok], ['mail_act', 'star', 'toolu_s2_2', true]);
    assert.match(fin.trace, /^Starred 'Lunch' from Bob Stone/);
  });

  await testAsync('S2 · read-only calls lead the step together (Promise.all), reported in call order; a mutating call after them runs alone', async () => {
    addThread('s2c', 'Dana Wu <dana@corp.com>', 'Numbers', 'The numbers are in.');
    let inFlight = 0;
    let peak = 0;
    gmail.hook = async (u, method) => {
      if (method !== 'GET' || !/\/threads\?/.test(u)) return;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 60));
      inFlight -= 1;
    };
    const started = Date.now();
    const t = await turn({ sessionId: 'voice:s2-par', userText: 'Find mail from Dana and from Bob, then archive this.', focusPatch: focusOn('s2c'), voice: { reflex: false } }, [
      { toolCalls: [{ id: 'toolu_p1', name: 'search_emails', args: { query: 'from:dana' } }, { id: 'toolu_p2', name: 'search_emails', args: { query: 'from:bob' } }, { id: 'toolu_p3', name: 'archive_email', args: {} }] },
    ]);
    gmail.hook = null;
    assert.equal(peak, 2, 'both searches were in flight at once');
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(t.of('tool_finished').map((e) => e.callId), ['toolu_p1', 'toolu_p2', 'toolu_p3'], 'reported in call order');
    assert.deepEqual(t.of('action').map((e) => e.threadIds), [['s2c']]);
  });

  await testAsync('S2 · a read-only run the user cancels (the signal aborts mid-fetch): no tool_finished, nothing said, nothing changed; a later turn is normal', async () => {
    addThread('s2d', 'Carol Diaz <carol@legal.com>', 'Contract', 'Ready to sign.');
    const sid = 'voice:s2-abort';
    await turn({ sessionId: sid, event: 'open', focusPatch: focusOn('s2d'), voice: { attention: 'screen' } });
    const ledger = doc(sid).ledger.length;
    const controller = new AbortController();
    gmail.hook = async (u) => {
      if (/\/threads\?/.test(u)) controller.abort();
    };
    const t = await turn({ sessionId: sid, userText: 'Find the contract emails.', signal: controller.signal }, [{ toolCalls: [{ id: 'toolu_ab_ro', name: 'search_emails', args: { query: 'contract' } }] }]);
    gmail.hook = null;
    assert.deepEqual(t.types, ['tool_started', 'tool_status', 'turn_metrics', 'turn_done']);
    assert.equal(t.of('tool_started')[0].readOnly, true, 'the client need not wait for it');
    assert.equal(doc(sid).ledger.length, ledger);
    assert.match(doc(sid).segment.messagesJson, /Cancelled: the user moved on before it finished/);
    const after = await turn({ sessionId: sid, userText: 'What is this?' }, [{ text: 'A contract, ready to sign.' }]);
    assert.deepEqual(after.types, ['assistant_text', 'assistant_text', 'turn_metrics', 'turn_done']);
  });

  await testAsync('S2 · a failed action says what was not done (tool_finished.what) for the client\'s "Couldn\'t …" line', async () => {
    addThread('s2e', 'Parth Nikumbh <parth@example.edu>', 'Project', 'Thursday?');
    gmail.fail = (u, method) => method === 'POST' && /\/s2e\/modify$/.test(u);
    const t = await turn({ sessionId: 'voice:s2-what', userText: 'Archive it.', focusPatch: focusOn('s2e'), voice: { attention: 'screen' } });
    gmail.fail = null;
    const fin = t.of('tool_finished')[0];
    assert.deepEqual([fin.ok, fin.what, fin.retry?.kind, typeof fin.callId], [false, "archive Parth's email", 'archive', 'string']);
    assert.equal(fin.trace, undefined, 'a failure has no trace line');
  });
}
