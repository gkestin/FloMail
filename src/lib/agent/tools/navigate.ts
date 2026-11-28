/**
 * Navigation tools compute the target from session.focus.queue and emit
 * `navigate` + the updated `focus`; the client never guesses. When the server
 * has no queue (text mode without a list), a relative `next`/`previous` target
 * lets the client resolve it from its own list.
 *
 * Text mode ends the turn (the screen opens a fresh per-thread chat). Voice
 * mode: when the target's intro is cached the tool finishes the turn with it
 * (one model call); otherwise the loop appends the thread's content after the
 * tool result and the model introduces it in one line.
 */
import type { AgentContext, AgentTool, JSONSchema, SessionFocus, ToolResult } from '../types';
import { LAST_ONE, arriveAt, continueHint, introLineFor, isVoiceQueue, setFocus } from './focus';
import { MORE_PROPERTY, boolArg, describeThread, fail, ok, stringArg, voiceResult } from './helpers';

/** Pure: where next / previous goes from queue position `pos`. Voice queue: "next" skips handled emails; "previous" does not (so it finds them). */
export function stepTarget(focus: Pick<SessionFocus, 'queue' | 'queueSource' | 'handled'>, pos: number, direction: 1 | -1): number {
  if (direction === -1 || !isVoiceQueue(focus)) return pos + direction;
  const handled = new Set(focus.handled || []);
  for (let i = pos + 1; i < focus.queue.length; i++) if (!handled.has(focus.queue[i])) return i;
  return focus.queue.length;
}

/** The end of the list is an answer, not an error. */
function atEdge(ctx: AgentContext, direction: 1 | -1): ToolResult {
  if (direction === 1) return voiceResult(ctx, 'That was the last email in the list. Offer to go back to the inbox.', LAST_ONE, true);
  return voiceResult(ctx, 'This is the first email in the list.', 'This is the first one.', true);
}

async function step(ctx: AgentContext, direction: 1 | -1, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const { queue, index, threadId } = ctx.session.focus;
  const word = direction === 1 ? 'next' : 'previous';
  // A card's skip / previous moves on from that card's email (the one the user was looking at).
  const from = stringArg(args, 'from_thread');
  const fromPos = from ? queue.indexOf(from) : -1;
  const pos = fromPos >= 0 ? fromPos : index >= 0 ? index : threadId ? queue.indexOf(threadId) : -1;
  if (!queue.length || pos < 0) {
    ctx.emit({ type: 'navigate', target: { kind: direction === 1 ? 'next' : 'previous' } });
    ctx.log({ kind: 'navigate', label: `Moved to the ${word} email` });
    return ok(`Moving to the ${word} email. The screen will show it; do not describe it (you cannot see it yet).`, true);
  }
  const target = stepTarget(ctx.session.focus, pos, direction);
  if (target < 0 || target >= queue.length) return atEdge(ctx, direction);
  const nextId = queue[target];
  setFocus(ctx, { ...ctx.session.focus, threadId: nextId, index: target });
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: nextId } });
  const arrival = await arriveAt(ctx, nextId);
  const label = arrival.thread ? describeThread(arrival.thread) : 'the next email';
  ctx.log({ kind: 'navigate', label: `Opened ${label}`, threadId: nextId });
  const content = `Now viewing ${label} (${target + 1} of ${queue.length}).`;
  if (ctx.mode !== 'voice') return ok(content, true);
  const intro = introLineFor(ctx, arrival, true);
  if (!intro || boolArg(args, 'more')) return ok(`${content}${continueHint(ctx, arrival, true)}`);
  return { content, intro: { threadId: nextId, text: intro }, endTurn: true };
}

async function goToInbox(ctx: AgentContext): Promise<ToolResult> {
  const folder = ctx.session.focus.folder;
  // Exits triage: drop the priority queue so the client's folder list can take over again.
  // The voice queue stays (with what was handled): "Start" on the inbox card picks it up again.
  const focus = ctx.session.focus;
  setFocus(ctx, isVoiceQueue(focus) ? { ...focus, threadId: undefined, index: -1 } : { ...focus, threadId: undefined, index: -1, queue: [], queueSource: 'folder' });
  ctx.emit({ type: 'navigate', target: { kind: 'inbox', folder } });
  ctx.log({ kind: 'navigate', label: 'Went back to the inbox' });
  if (ctx.mode === 'voice') return { content: 'Back at the inbox list.', spoken: 'Back at the inbox.', endTurn: true };
  return ok('Back at the inbox list. Ask how you can help.', true);
}

async function openThread(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const threadId = stringArg(args, 'thread_id');
  if (!threadId) return fail('thread_id is required (from search_emails results or the queue).');
  const thread = await ctx.getThread(threadId).catch(() => null);
  if (!thread) return fail('Could not open that thread (not found).');
  const index = ctx.session.focus.queue.indexOf(threadId);
  setFocus(ctx, { ...ctx.session.focus, threadId, index });
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId } });
  const arrival = await arriveAt(ctx, threadId);
  ctx.log({ kind: 'navigate', label: `Opened ${describeThread(thread)}`, threadId });
  return ok(`Opened ${describeThread(thread)}.${continueHint(ctx, arrival, false)}`, ctx.mode === 'text');
}

const EMPTY: JSONSchema = { type: 'object', properties: {}, required: [] };
const STEP_SCHEMA: JSONSchema = { type: 'object', properties: { ...MORE_PROPERTY }, required: [] };

export const goToNextEmailTool: AgentTool = {
  name: 'go_to_next_email',
  description: 'Open the next email in the current list. Use for "next", "next one", "move on", "skip".',
  input_schema: STEP_SCHEMA,
  statusLabel: 'Next email…',
  execute: async (ctx, args) => step(ctx, 1, args),
};

export const goToPreviousEmailTool: AgentTool = {
  name: 'go_to_previous_email',
  description: 'Open the previous email in the current list. Use for "previous", "go back one", "last one".',
  input_schema: STEP_SCHEMA,
  statusLabel: 'Previous email…',
  execute: async (ctx, args) => step(ctx, -1, args),
};

export const goToInboxTool: AgentTool = {
  name: 'go_to_inbox',
  description: 'Return to the inbox / folder list.',
  input_schema: EMPTY,
  statusLabel: 'Going to inbox…',
  execute: async (ctx) => goToInbox(ctx),
};

export const openThreadTool: AgentTool = {
  name: 'open_thread',
  description: 'Open a specific email thread on screen by its thread id (e.g. one found with search_emails).',
  input_schema: { type: 'object', properties: { thread_id: { type: 'string', description: 'Gmail thread id.' } }, required: ['thread_id'] },
  statusLabel: 'Opening email…',
  execute: openThread,
};
