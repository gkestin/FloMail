/**
 * Voice model bake-off (docs/VOICE-V3.md §6.7): which model should be
 * VOICE_DEFAULT_MODEL_ID? — the fastest one that never speaks its reasoning.
 *
 * Sends what production sends: the REAL stable system prompt, the REAL voice
 * tool list, the REAL request layout (tools → system → receipts + thread block
 * + state block + utterance, same cache breakpoints, same per-model request
 * options) — imported from src/ through jiti. Only the email is a fixture.
 * Each utterance is asked as the SECOND turn on the open thread, so the
 * numbers include the prompt-cache read a live turn gets.
 *
 *   ANTHROPIC_API_KEY=sk-… node scripts/voice/model-bakeoff.mjs [model …]
 *   RUNS=3 ANTHROPIC_API_KEY=sk-… node scripts/voice/model-bakeoff.mjs claude-haiku-5-5
 *   DRY_RUN=1 node scripts/voice/model-bakeoff.mjs      # no network: print the request that would be sent
 *
 * Needs nothing but ANTHROPIC_API_KEY (no Firebase, no Gmail). Prints, per
 * model and utterance: ms to first text, ms to first tool block, the tool,
 * cache read/write tokens, whether text came before the tool, and a LEAK flag
 * when the text starts like narrated reasoning ("The user…", "I'll…",
 * "I need to…", "Let me check the…") — every word is spoken in voice mode.
 */
import { createJiti } from 'jiti';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const stubs = path.join(root, 'scripts', 'stubs');
const jiti = createJiti(import.meta.url, {
  alias: {
    '@/lib/server/firebase-admin': path.join(stubs, 'firebase-admin.cjs'),
    '@/lib/server/google-tokens': path.join(stubs, 'google-tokens.cjs'),
    '@': path.join(root, 'src'),
    'server-only': path.join(root, 'scripts', 'noop.cjs'),
  },
});
const src = (file) => jiti.import(path.join(root, 'src', file));
const { buildStableSystem, threadOpenedBlock, stateBlock } = await src('lib/agent/prompt.ts');
const { buildModelRequest, countBreakpoints } = await src('lib/agent/request.ts');
const { toAnthropicTools, toolsForMode } = await src('lib/agent/tools/index.ts');
const { VOICE_MODEL_CHOICES, modelRequestOptions } = await src('lib/agent/models.ts');

const KEY = process.env.ANTHROPIC_API_KEY;
const DRY_RUN = process.env.DRY_RUN === '1';
if (!KEY && !DRY_RUN) {
  console.error('ANTHROPIC_API_KEY is not set (DRY_RUN=1 prints the request without calling the API).');
  process.exit(1);
}
const MODELS = process.argv.slice(2).length ? process.argv.slice(2) : VOICE_MODEL_CHOICES.map((c) => c.id);
const RUNS = Math.max(1, Number.parseInt(process.env.RUNS || '1', 10) || 1);
const MAX_TOKENS = 400;
const LEAK = /^(the user\b|i['’]ll\b|i need to\b|let me check the\b)/i;

// ---- fixture: the user, one thread, the session state ----------------------
const me = 'greg@example.com';
const tz = 'America/New_York';
const now = new Date();
const thread = {
  id: 'fixture-thread-1',
  subject: 'Happy Thanksgiving!!!',
  snippet: 'Hi Greg, Happy Thanksgiving! I just wanted to take a moment to say thank you…',
  lastMessageDate: now.toISOString(),
  isRead: false,
  labels: ['INBOX', 'UNREAD'],
  participants: [{ name: 'Parth Nikumbh', email: 'parth@example.edu' }, { name: 'Greg Kestin', email: me }],
  messages: [
    {
      id: 'fixture-message-1', threadId: 'fixture-thread-1', messageId: '<fixture-1@example.edu>', snippet: '', subject: 'Happy Thanksgiving!!!',
      date: new Date(now.getTime() - 3 * 3600_000).toISOString(), from: { name: 'Parth Nikumbh', email: 'parth@example.edu' }, to: [{ name: 'Greg Kestin', email: me }],
      isRead: false, labels: ['INBOX', 'UNREAD'],
      body: 'Hi Greg,\n\nHappy Thanksgiving! I just wanted to take a moment to say thank you for the class this semester. It has been a wonderful few months and I learned a lot about physics and about teaching.\n\nIf you have time next week, I would love to stop by office hours to talk about research opportunities for the spring.\n\nBest,\nParth',
    },
  ],
};
const focus = { folder: 'inbox', threadId: thread.id, queue: [thread.id, 'fixture-thread-2', 'fixture-thread-3'], index: 0, queueSource: 'folder' };
const session = { focus };
const text = (t) => ({ type: 'text', text: t });
const state = () => text(stateBlock({ now, tz, session, thread }));

const system = buildStableSystem({
  mode: 'voice', userEmail: me, userName: 'Greg Kestin',
  draftingPreferences: { userName: 'Greg Kestin', tones: ['friendly'], length: 'brief', signOffStyle: 'best' },
  styleProfileText: 'Writes short, warm emails. Rarely uses exclamation marks. Signs off "Best, Greg".',
});
const tools = toAnthropicTools(toolsForMode('voice'));
const opened = text(threadOpenedBlock({ threadId: thread.id, thread, focus, userEmail: me, now, tz }));
const FIRST_TURN = { role: 'user', content: [opened, state(), text("What's this one?")] };

/** [utterance, the tool a good voice agent calls first (null = answer in words)] */
const UTTERANCES = [
  ['Archive it.', 'archive_email'],
  ['Skip.', 'go_to_next_email'],
  ["What's this about?", null],
  ['Reply saying thank you and that I enjoyed having him in class.', 'prepare_draft'],
  ['Snooze it till Monday.', 'snooze_email'],
  ['Read it.', 'read_email_aloud'],
  ['Who is this?', null],
  ['Star it.', 'star_email'],
  ['Is there anything I need to do about this?', null],
  ['Next.', 'go_to_next_email'],
];
/** Actions that must not be announced before the tool result (narration policy). */
const SILENT_FIRST = new Set(['archive_email', 'go_to_next_email', 'snooze_email', 'read_email_aloud', 'star_email']);

// ---- one streamed call, timed from the moment the request is sent ----------
async function call(model, messages) {
  const body = { model, max_tokens: MAX_TOKENS, stream: true, ...buildModelRequest({ system, tools, receipts: [], messages }), ...modelRequestOptions(model, 'voice') };
  const t0 = performance.now();
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) return { error: `HTTP ${res.status} ${(await res.text()).slice(0, 300)}` };
  const out = { firstText: null, firstTool: null, tool: null, textBeforeTool: '', text: '', usage: {}, total: 0 };
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let i = buffer.indexOf('\n\n'); i >= 0; i = buffer.indexOf('\n\n')) {
      const line = buffer.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
      buffer = buffer.slice(i + 2);
      if (!line) continue;
      const event = JSON.parse(line.slice(6));
      const at = performance.now() - t0;
      if (event.type === 'message_start') out.usage = { ...event.message.usage };
      if (event.type === 'content_block_start' && event.content_block.type === 'tool_use' && out.firstTool === null) {
        out.firstTool = at;
        out.tool = event.content_block.name;
        out.textBeforeTool = out.text.trim();
      }
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        if (out.firstText === null) out.firstText = at;
        out.text += event.delta.text;
      }
      if (event.type === 'message_delta') out.usage.output_tokens = event.usage?.output_tokens;
    }
  }
  out.total = performance.now() - t0;
  return out;
}

const ms = (v) => (v === null || v === undefined ? '   -' : String(Math.round(v)).padStart(4));
const median = (values) => {
  const sorted = values.filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

async function bakeOne(model) {
  console.log(`\n== ${model}  request options: ${JSON.stringify(modelRequestOptions(model, 'voice'))}`);
  // Turn 1 on the thread: writes the cache (tools + system for 1 h, the conversation for 5 min).
  const warm = await call(model, [FIRST_TURN]);
  if (warm.error) {
    console.log(`   ${warm.error}`);
    return null;
  }
  console.log(`   warm-up: firstText=${ms(warm.firstText)}ms cacheW=${warm.usage.cache_creation_input_tokens} cacheR=${warm.usage.cache_read_input_tokens} in=${warm.usage.input_tokens}`);
  const firstReply = { role: 'assistant', content: [text(warm.text.trim() || 'From Parth: a thank-you note for the class; he would like to talk about research in the spring.')] };
  const rows = [];
  for (const [utterance, expected] of UTTERANCES) {
    for (let run = 0; run < RUNS; run++) {
      const r = await call(model, [FIRST_TURN, firstReply, { role: 'user', content: [state(), text(utterance)] }]);
      if (r.error) {
        console.log(`   ${utterance.padEnd(34)} ${r.error}`);
        continue;
      }
      const spokenFirst = r.tool ? r.textBeforeTool : r.text.trim();
      const leak = LEAK.test(spokenFirst);
      const rightTool = (r.tool || null) === expected;
      const narratedAction = !!r.tool && SILENT_FIRST.has(r.tool) && !!r.textBeforeTool;
      rows.push({ ...r, leak, rightTool, narratedAction, firstOutput: Math.min(r.firstText ?? Infinity, r.firstTool ?? Infinity) });
      console.log(
        `   ${utterance.slice(0, 34).padEnd(34)} text=${ms(r.firstText)}ms tool=${ms(r.firstTool)}ms ${String(r.tool || '(words)').padEnd(18)} cacheR=${String(r.usage.cache_read_input_tokens ?? 0).padStart(6)} cacheW=${String(r.usage.cache_creation_input_tokens ?? 0).padStart(5)}` +
          ` ${rightTool ? 'ok  ' : 'TOOL?'} ${leak ? 'LEAK ' : ''}${narratedAction ? 'TALKS-FIRST ' : ''}${JSON.stringify(spokenFirst.slice(0, 70))}`,
      );
    }
  }
  if (!rows.length) return null;
  return {
    model,
    firstOutput: median(rows.map((r) => r.firstOutput)),
    firstText: median(rows.map((r) => r.firstText)),
    firstTool: median(rows.map((r) => r.firstTool)),
    leaks: rows.filter((r) => r.leak).length,
    wrongTools: rows.filter((r) => !r.rightTool).length,
    narrated: rows.filter((r) => r.narratedAction).length,
    cacheHit: rows.filter((r) => (r.usage.cache_read_input_tokens || 0) > 0).length,
    calls: rows.length,
  };
}

if (DRY_RUN) {
  const messages = [FIRST_TURN, { role: 'assistant', content: [text('From Parth: a thank-you note.')] }, { role: 'user', content: [state(), text('Archive it.')] }];
  const request = buildModelRequest({ system, tools, receipts: [], messages });
  const chars = JSON.stringify(request).length;
  console.log(`models: ${MODELS.join(', ')}`);
  for (const model of MODELS) console.log(`  ${model}: ${JSON.stringify(modelRequestOptions(model, 'voice'))}`);
  console.log(`tools: ${request.tools.length} (cache breakpoint on "${request.tools[request.tools.length - 1].name}")`);
  console.log(`system: 1 block, ${system.length} chars · messages: ${request.messages.length} · cache breakpoints: ${countBreakpoints(request)} · request ≈ ${Math.round(chars / 3.5)} tokens`);
  console.log(JSON.stringify(request.messages[request.messages.length - 1], null, 2));
  process.exit(0);
}

console.log(`Voice model bake-off — ${tools.length} tools, system ${system.length} chars, thread block ${opened.text.length} chars, ${UTTERANCES.length} utterances × ${RUNS} run(s)`);
const results = [];
for (const model of MODELS) {
  const result = await bakeOne(model);
  if (result) results.push(result);
}

console.log('\n== summary (median ms to the first thing the user would hear or see happen)');
for (const r of results) {
  console.log(
    `   ${r.model.padEnd(20)} first output ${ms(r.firstOutput)}ms · first text ${ms(r.firstText)}ms · first tool ${ms(r.firstTool)}ms · cache hits ${r.cacheHit}/${r.calls} · reasoning leaks ${r.leaks} · talks before a fast action ${r.narrated} · unexpected tool ${r.wrongTools}`,
  );
}
const clean = results.filter((r) => r.leaks === 0).sort((a, b) => (a.firstOutput ?? Infinity) - (b.firstOutput ?? Infinity));
console.log(clean.length ? `\nFastest model that never spoke its reasoning: ${clean[0].model}  → VOICE_DEFAULT_MODEL_ID in src/lib/agent/models.ts` : '\nEvery model leaked reasoning at least once — tighten MODE_VOICE in src/lib/agent/prompt.ts before choosing.');
