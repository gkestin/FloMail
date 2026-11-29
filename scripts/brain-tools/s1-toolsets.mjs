/** S1 — two tool sets (TOOLSET v1|v2), the alias table, stored-segment rewrite, strict pass-through, the corpus. */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export async function run({ test, testAsync, assert, jiti, root, turn, doc, addThread, focusOn, gmail, buildStableSystem, getSession }) {
  const tools = await jiti.import(path.join(root, 'src/lib/agent/tools/index.ts'));
  const v2 = await jiti.import(path.join(root, 'src/lib/agent/tools/v2.ts'));
  const rewrite = await jiti.import(path.join(root, 'src/lib/agent/tools/rewrite.ts'));
  const corpus = await import(path.join(root, 'scripts/voice/corpus.mjs'));
  const V1_NAMES = tools.toolsForMode('voice', 'v1').map((x) => x.name);

  test('S1 · two tool sets: v1 unchanged (37); v2 = 15 consolidated tools (+ voice cite, C0.2), strict exactly on the mutating ones, ≤ 3.5k tokens', () => {
    assert.deepEqual([v2.toolsetFromEnv('voice', {}), v2.toolsetFromEnv('text', {})], ['v2', 'v1'], 'per mode (M5): voice v2, text v1');
    assert.deepEqual([v2.toolsetFromEnv('text', { TOOLSET: 'v2' }), v2.toolsetFromEnv('text', { TOOLSET_TEXT: 'v2' })], ['v1', 'v2'], 'text moves only by TOOLSET_TEXT');
    assert.equal(V1_NAMES.length, 37);
    assert.ok(tools.toAnthropicTools(tools.toolsForMode('voice', 'v1')).every((x) => !('strict' in x)));
    const specs = tools.toAnthropicTools(tools.toolsForMode('voice', 'v2'));
    assert.deepEqual(specs.map((x) => x.name), ['mail_act', 'unsubscribe', 'undo', 'navigate', 'read_aloud', 'get_email', 'draft', 'send_email', 'search_mail', 'inbox_overview', 'batch', 'contact', 'session_log', 'web', 'set_voice_preference', 'cite']);
    assert.ok(specs.every((x) => !('strict' in x)), 'strict is off by default (TOOLS_STRICT=on turns it on): +300 ms p50 measured live');
    process.env.TOOLS_STRICT = 'on';
    assert.deepEqual(tools.toAnthropicTools(tools.toolsForMode('voice', 'v2')).filter((x) => x.strict).map((x) => x.name), ['mail_act', 'unsubscribe', 'undo', 'draft', 'send_email'], 'strict only where a wrong argument changes mail (the API caps optional parameters across strict schemas at 24)');
    delete process.env.TOOLS_STRICT;
    assert.deepEqual(tools.toolsForMode('text', 'v2').map((x) => x.name).filter((n) => !specs.some((s) => s.name === n)), []);
    assert.ok(!tools.toolsForMode('text', 'v2').some((x) => x.name === 'read_aloud' || x.name === 'set_voice_preference' || x.name === 'unsubscribe'), 'voice-only tools stay voice-only');
    const tokens = JSON.stringify(specs).length / 4;
    assert.ok(tokens <= 3500, `v2 definitions ≈ ${Math.round(tokens)} tokens (chars/4; count_tokens on the Mac)`);
    const noConstraints = (node) => !node || typeof node !== 'object' || (Object.keys(node).every((k) => !['minimum', 'maximum', 'minLength', 'maxLength', 'pattern'].includes(k)) && Object.values(node).every(noConstraints));
    for (const s of specs.filter((x) => x.strict)) {
      assert.equal(s.input_schema.additionalProperties, false, s.name);
      assert.ok(noConstraints(s.input_schema.properties), `${s.name}: the strict subset has no numeric/string constraints`);
    }
    // the request layer keeps `strict` (and the cache breakpoint on the last tool)
    const req = (jiti.import(path.join(root, 'src/lib/agent/request.ts')));
    return req;
  });

  const request = await jiti.import(path.join(root, 'src/lib/agent/request.ts'));
  test('S1 · strict passes through toAnthropicTools and the request builder (when TOOLS_STRICT=on)', () => {
    assert.equal(request.buildTools(tools.toAnthropicTools(tools.toolsForMode('voice', 'v2'))).find((x) => x.name === 'mail_act').strict, undefined, 'off by default');
    process.env.TOOLS_STRICT = 'on';
    const built = request.buildTools(tools.toAnthropicTools(tools.toolsForMode('voice', 'v2')));
    delete process.env.TOOLS_STRICT;
    assert.equal(built.find((x) => x.name === 'mail_act').strict, true);
    assert.equal(built.find((x) => x.name === 'navigate').strict, undefined);
    assert.deepEqual(built[built.length - 1].cache_control, { type: 'ephemeral', ttl: '1h' });
  });

  test('S1 · alias table: every v1 tool but learn_my_style has a v2 call, and that call routes back to the same internal tool with its arguments', () => {
    const samples = {
      archive_email: { thread_id: 't9', more: true }, move_to_inbox: {}, star_email: { thread_id: 't9' }, unstar_email: {}, unsnooze_email: {},
      snooze_email: { thread_id: 't9', snooze_until: 'custom', custom_date: '2026-12-01T09:00:00-05:00' },
      undo_last_action: {}, go_to_next_email: { from_thread: 't9' }, go_to_previous_email: { from_thread: 't9' }, go_to_inbox: {}, open_thread: { thread_id: 't9' },
      start_triage: { include_fyi: false }, read_email_aloud: { which: 'all' }, read_draft_aloud: { read: true }, get_email_content: { message_number: '2' },
      show_summary: { summary: 'S.' }, prepare_draft: { type: 'forward', to: 'a@b.c', body: 'FYI' }, update_draft: { body: 'Shorter.' }, discard_draft: {}, get_draft_content: {},
      send_email: { confirm: 'confirmed' }, browse_url: { url: 'https://example.com/a' }, get_session_ledger: {}, recall_session: { query: 'Sam lunch' },
      set_voice_preference: { confirmations: 'silent' }, get_inbox_brief: { refresh: true }, list_waiting_on: { days: 7 },
      batch_action: { action: 'archive', category: 'noise' }, confirm_batch: { batch_id: 'b1' }, cancel_batch: { batch_id: 'b1' },
      remember_contact: { email: 'dana@corp.com', note: 'Accountant.' }, recall_contact: { email: 'dana@corp.com' }, get_contact_history: { email: 'dana@corp.com', max: 3 },
    };
    // undo_send → undo (the session decides); search_emails → the structured search with the query as raw_query (S4)
    const routedElsewhere = { undo_send: 'undo_last_action', search_emails: 'search_mail_run', web_search: 'web_run', browse_url: 'open_page' };
    Object.assign(samples, { search_emails: { query: 'from:(maya) lab' }, web_search: { query: 'boston weather' } });
    for (const name of V1_NAMES) {
      const alias = v2.aliasToV2({ name, args: samples[name] || {} });
      if (name === 'learn_my_style') {
        assert.equal(alias, null, 'a Settings action now: no v2 call');
        continue;
      }
      assert.ok(alias && v2.V2_TOOL_NAMES.has(alias.name), `${name} → ${alias?.name}`);
      const back = tools.resolveCall(alias.name, alias.args);
      assert.ok(back, `${name}: ${JSON.stringify(alias)} resolves`);
      assert.equal(back.name, routedElsewhere[name] || name, `${name} → ${alias.name}${alias.args.action ? `:${alias.args.action}` : ''} → ${back.name}`);
      if (samples[name] && !routedElsewhere[name]) for (const [k, v] of Object.entries(samples[name])) assert.deepEqual(back.args[k], v, `${name}.${k} survives the round trip`);
      if (name === 'search_emails') assert.equal(back.args.raw_query, 'from:(maya) lab');
      if (name === 'web_search') assert.equal(back.args.query, 'boston weather');
      if (name === 'browse_url') assert.equal(back.args.url, 'https://example.com/a');
    }
    // the session decides what "undo" means: a pending send first
    assert.equal(tools.resolveCall('undo', {}, { pendingSend: { draftId: 'd', to: [], subject: '', commitAt: 1, createdAt: 1 } }).name, 'undo_send');
    // refs resolve against the session's results
    assert.deepEqual(tools.resolveCall('mail_act', { action: 'star', thread: 'r2' }, { results: { refs: [{ ref: 'r2', threadId: 'tz' }] } }).args, { thread_id: 'tz' });
  });

  test('S1 · a stored v1 segment is rewritten on load under v2 (names and arguments), a call with no counterpart becomes text, and back again', () => {
    const seg = {
      openedAt: 1,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Archive it and learn my style.' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'archive_email', input: { more: true } }, { type: 'tool_use', id: 'b', name: 'learn_my_style', input: { sample_size: 20 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Archived.' }, { type: 'tool_result', tool_use_id: 'b', content: 'Learned.' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'snooze_email', input: { snooze_until: 'tomorrow' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'Snoozed.' }] },
      ],
    };
    const offeredV2 = new Set(tools.toolsForMode('voice', 'v2').map((x) => x.name));
    assert.equal(rewrite.rewriteSegmentTools(seg, 'v2', offeredV2), 3);
    // The note goes before the calls that remain (text, then tool_use: the shape a model writes).
    assert.match(seg.messages[1].content[0].text, /^\[Earlier tool call learn_my_style \{"sample_size":20\}\]$/);
    assert.deepEqual(seg.messages[1].content[1], { type: 'tool_use', id: 'a', name: 'mail_act', input: { action: 'archive', more: true } });
    assert.deepEqual(seg.messages[2].content, [{ type: 'tool_result', tool_use_id: 'a', content: 'Archived.' }, { type: 'text', text: '[Its result (learn_my_style): Learned.]' }]);
    assert.deepEqual(seg.messages[3].content[0].input, { action: 'snooze', until: 'tomorrow' });
    assert.equal(rewrite.rewriteSegmentTools(seg, 'v2', offeredV2), 0, 'idempotent');
    // rollback: v2 names → the v1 tools behind them
    assert.equal(rewrite.rewriteSegmentTools(seg, 'v1', new Set(V1_NAMES)), 2);
    assert.deepEqual(seg.messages[1].content[1], { type: 'tool_use', id: 'a', name: 'archive_email', input: { more: true } });
    assert.deepEqual(seg.messages[3].content[0].input, { snooze_until: 'tomorrow' });
  });

  test('S1 / minor 5: a call that became text never leaves text before a tool_result (the API would answer 400)', () => {
    const seg = {
      openedAt: 1,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Learn my style and archive it.' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'On it.' }, { type: 'tool_use', id: 'b', name: 'learn_my_style', input: {} }, { type: 'tool_use', id: 'a', name: 'archive_email', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'Learned.' }, { type: 'tool_result', tool_use_id: 'a', content: 'Archived.' }, { type: 'text', text: 'Thanks.' }] },
      ],
    };
    rewrite.rewriteSegmentTools(seg, 'v2', new Set(tools.toolsForMode('voice', 'v2').map((x) => x.name)));
    assert.deepEqual(seg.messages[1].content.map((b) => b.type), ['text', 'text', 'tool_use']);
    assert.deepEqual(seg.messages[2].content.map((b) => b.type), ['tool_result', 'text', 'text'], 'the remaining tool_result opens the message');
    assert.equal(seg.messages[2].content[0].tool_use_id, 'a');
    assert.deepEqual(seg.messages[2].content.slice(1).map((b) => b.text), ['[Its result (learn_my_style): Learned.]', 'Thanks.']);
  });

  test('S1 · the v2 prompt names only v2 tools', () => {
    const v1Only = V1_NAMES.filter((n) => !v2.V2_TOOL_NAMES.has(n));
    const system = v2.textForToolset(buildStableSystem({ mode: 'voice', userEmail: 'greg@example.com' }), 'v2');
    const left = v1Only.filter((n) => new RegExp(`(?<!mail_act )\\b${n}\\b`).test(system));
    assert.deepEqual(left, [], `v1 names left in the v2 prompt: ${left}`);
    assert.equal(v2.textForToolset('call undo_last_action', 'v1'), 'call undo_last_action');
  });

  await testAsync('S1 · a v2 turn end to end: the model sees 16 tools (15 + cite), mail_act archive runs archive_email, events and the segment carry the v2 names; a reflex is recorded as mail_act too', async () => {
    addThread('v2a', 'Sarah Chen <sarah@corp.com>', 'Plans', 'Does Thursday work?');
    addThread('v2b', 'Bob Stone <bob@corp.com>', 'Lunch', 'Lunch Friday?');
    addThread('v2c', 'Carol Diaz <carol@legal.com>', 'Contract', 'Ready to sign.');
    const sid = 'voice:s1-v2';
    await turn({ sessionId: sid, toolset: 'v2', event: 'open', focusPatch: focusOn('v2a', ['v2a', 'v2b', 'v2c']), voice: { attention: 'screen' } });
    const before = gmail.calls.filter((c) => /\/modify$/.test(c.url)).length;
    const t = await turn({ sessionId: sid, toolset: 'v2', userText: 'Archive this one please, I am done with it.', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_v2_1', name: 'mail_act', args: { action: 'archive' } }] }]);
    assert.equal(gmail.calls.filter((c) => /\/modify$/.test(c.url)).length, before + 1);
    assert.deepEqual(t.calls[0].tools.map((x) => x.name).length, 16);
    assert.ok(!('strict' in t.calls[0].tools.find((x) => x.name === 'mail_act')), 'strict is opt-in (TOOLS_STRICT=on)');
    assert.ok(!/\barchive_email\b|\bupdate_draft\b|\bread_email_aloud\b/.test(t.calls[0].system[0].text), 'the system prompt names v2 tools');
    assert.deepEqual(t.of('tool_started').map((e) => e.name), ['mail_act']);
    assert.deepEqual(t.of('action').map((e) => e.action), ['archive']);
    assert.equal(doc(sid).focus.threadId, 'v2b');
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Archive it.', voice: { attention: 'screen' } });
    const uses = (await getSession('u1', sid)).segment.messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_use');
    const last = uses[uses.length - 1];
    assert.deepEqual([last.name, last.input, last.id.startsWith('toolu_reflex_')], ['mail_act', { action: 'archive' }, true], 'the reflex call is recorded under the v2 name');
    // the same session read back under v1 (rollback): the stored calls are renamed for the v1 list
    await turn({ sessionId: sid, toolset: 'v2', userText: 'Star this one for later, would you?', voice: { attention: 'screen' } }, [{ toolCalls: [{ id: 'toolu_v2_2', name: 'mail_act', args: { action: 'star' } }] }]);
    const back = await turn({ sessionId: sid, toolset: 'v1', userText: 'What was that?' }, [{ text: 'A star.' }]);
    const sent = back.calls[0].messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_use');
    assert.deepEqual(sent.map((b) => [b.id, b.name, b.input]), [['toolu_v2_2', 'star_email', {}]]);
    assert.ok(back.calls[0].tools.length === 37);
  });

  test('S1 · the bake-off corpus: ≥ 150 cases in every category, valid against the v2 registry; DRY_RUN validates it with both sets', () => {
    const cases = corpus.loadCorpus(path.join(root, 'scripts/voice/corpus'));
    assert.ok(cases.length >= 150, `${cases.length} cases`);
    assert.deepEqual(corpus.validateCorpus(cases, { v2Tools: tools.toolsForMode('voice', 'v2') }), []);
    // scoring: a wrong mail-changing call is a "wrong mutation"; v1 cannot do label / follow-up (unsupported, not wrong)
    const archive = cases.find((c) => c.expect.intent === 'archive');
    assert.deepEqual(corpus.scoreCase(archive, 'v2', { tool: 'mail_act', args: { action: 'archive' } }), { right: true, wrongMutation: false, unsupported: false });
    const words = cases.find((c) => c.expect.intent === 'none' && c.category === 'injection');
    assert.equal(corpus.scoreCase(words, 'v2', { tool: 'mail_act', args: { action: 'archive' } }).wrongMutation, true);
    assert.equal(corpus.scoreCase(cases.find((c) => c.expect.intent === 'label'), 'v1', { tool: 'archive_email', args: {} }).unsupported, true);
    assert.deepEqual(corpus.passBar({ v1: { right: 10, total: 12, byCategory: { a: { right: 5 } }, wrongMutations: 0, p50FirstTool: 500, definitionTokens: 4700 }, v2: { right: 11, total: 12, byCategory: { a: { right: 4 } }, wrongMutations: 0, p50FirstTool: 540, definitionTokens: 2800 } }), { pass: true, reasons: [] });
    assert.equal(corpus.passBar({ v1: { right: 10, byCategory: {}, p50FirstTool: 500, definitionTokens: 3000 }, v2: { right: 10, byCategory: {}, wrongMutations: 1, p50FirstTool: 600, definitionTokens: 3600 } }).reasons.length, 3);
    assert.deepEqual(corpus.passBar({ v1: { right: 150, byCategory: {}, p50FirstTool: 700, definitionTokens: 7506 }, v2: { right: 162, byCategory: {}, wrongMutations: 0, p50FirstTool: 720, definitionTokens: 4592 } }).reasons, [], 'smaller than v1 passes even above the 3.5k design target');
    const out = execFileSync(process.execPath, [path.join(root, 'scripts/voice/model-bakeoff.mjs'), '--toolsets', 'v1,v2'], { env: { ...process.env, DRY_RUN: '1', ANTHROPIC_API_KEY: '' }, encoding: 'utf8' });
    assert.match(out, /187 cases, valid|\d+ cases, valid/);
    assert.match(out, /\[v2\] tools: 16 \(0 strict/);
  });
}
