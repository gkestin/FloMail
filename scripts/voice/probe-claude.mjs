// usage: node probe-claude.mjs <model> [thinking:off|default] [effort]
const KEY = process.env.ANTHROPIC_API_KEY;
const model = process.argv[2] || 'claude-haiku-5-5';
const thinking = process.argv[3] || 'default';
const effort = process.argv[4];
const tools = [];
const names = ['prepare_draft','update_draft','discard_draft','send_email','undo_send','archive_email','move_to_inbox','star_email','unstar_email','snooze_email','unsnooze_email','undo_last_action','go_to_next_email','go_to_previous_email','go_to_inbox','open_thread','get_email_content','get_draft_content','show_summary','search_emails','web_search','browse_url','get_session_ledger','get_inbox_brief','start_triage','list_waiting_on','batch_action','confirm_batch','cancel_batch','remember_contact','recall_contact','get_contact_history','learn_my_style'];
for (const n of names) tools.push({ name: n, description: `Tool ${n}. ` + 'Use this tool when the user asks for the corresponding email action; follow the rules in the system prompt about confirmation, undo and narration. '.repeat(3), input_schema: { type: 'object', properties: { thread_id: { type: 'string', description: 'Gmail thread id' }, note: { type: 'string', description: 'Optional note' }, when: { type: 'string', description: 'ISO time or preset id' } }, required: [] } });
tools[tools.length - 1].cache_control = { type: 'ephemeral' };
const stable = 'You are FloMail, a voice-first email assistant. You act through tools; the screen shows what you do. Speak in one to three short sentences, no markdown. '.repeat(60);
const thread = 'OPEN THREAD: From Parth Nikumbh <parth@example.com> Subject: Happy Thanksgiving!!! Body: Hi Greg, Happy Thanksgiving! I just wanted to take a moment to say thank you for the class. ' + 'It has been a wonderful semester and I learned a lot about physics and teaching. '.repeat(20);
async function call(user, label) {
  const body = { model, max_tokens: 400, stream: true, tools,
    system: [{ type: 'text', text: stable, cache_control: { type: 'ephemeral' } }, { type: 'text', text: thread, cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Now: Friday 4:42 PM America/New_York.' }],
    messages: [{ role: 'user', content: user }] };
  if (thinking === 'off') body.thinking = { type: 'disabled' };
  if (effort) body.output_config = { effort };
  const t0 = performance.now();
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) { console.log(label, 'HTTP', r.status, (await r.text()).slice(0, 400)); return; }
  const dec = new TextDecoder(); let buf = ''; let firstByte = null, firstText = null, firstTool = null, order = [], text = '', usage = {}, toolName = null, stop = null;
  for await (const chunk of r.body) {
    if (firstByte === null) firstByte = performance.now() - t0;
    buf += dec.decode(chunk, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) {
      const ev = buf.slice(0, i); buf = buf.slice(i + 2);
      const line = ev.split('\n').find((l) => l.startsWith('data: ')); if (!line) continue;
      const d = JSON.parse(line.slice(6));
      if (d.type === 'message_start') usage = { ...d.message.usage };
      if (d.type === 'content_block_start') { order.push(d.content_block.type); if (d.content_block.type === 'tool_use') { toolName = d.content_block.name; if (firstTool === null) firstTool = performance.now() - t0; } }
      if (d.type === 'content_block_delta' && d.delta.type === 'text_delta') { if (firstText === null) firstText = performance.now() - t0; text += d.delta.text; }
      if (d.type === 'message_delta') { stop = d.delta.stop_reason; usage.output_tokens = d.usage?.output_tokens; }
    }
  }
  const total = performance.now() - t0;
  console.log(`${label}: firstByte=${Math.round(firstByte)}ms firstText=${firstText === null ? '-' : Math.round(firstText)}ms firstToolBlock=${firstTool === null ? '-' : Math.round(firstTool)}ms total=${Math.round(total)}ms order=[${order}] tool=${toolName} stop=${stop} in=${usage.input_tokens} cacheW=${usage.cache_creation_input_tokens} cacheR=${usage.cache_read_input_tokens} out=${usage.output_tokens} text=${JSON.stringify(text.slice(0, 90))}`);
}
console.log(`== ${model} thinking=${thinking} effort=${effort || 'default'}`);
await call('Archive it.', 'cold ');
await call('Archive it.', 'warm1');
await call('What is this email about, in one sentence?', 'warm2');
await call('Reply saying thank you and that I enjoyed having him in class.', 'warm3');
