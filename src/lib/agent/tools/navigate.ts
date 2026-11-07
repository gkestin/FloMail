/**
 * Navigation tools compute the target from session.focus.queue and emit
 * `navigate` + the updated `focus`; the client never guesses. When the server
 * has no queue (text mode without a list), a relative `next`/`previous` target
 * lets the client resolve it from its own list.
 *
 * Text mode ends the turn (the screen opens a fresh per-thread chat). Voice
 * mode continues: the loop rebuilds the prompt around the new thread so the
 * agent can introduce it in the same breath ("Next up, Sarah about …").
 */
import type { AgentContext, AgentTool, JSONSchema, SessionFocus, ToolResult } from '../types';
import { describeThread, fail, ok, stringArg } from './helpers';

function setFocus(ctx: AgentContext, focus: SessionFocus): void {
  ctx.session.focus = focus;
  ctx.patchSession({ focus });
  ctx.emit({ type: 'focus', focus });
}

async function describeTarget(ctx: AgentContext, threadId: string): Promise<string> {
  const thread = await ctx.getThread(threadId).catch(() => null);
  return thread ? describeThread(thread) : 'the next email';
}

async function step(ctx: AgentContext, direction: 1 | -1): Promise<ToolResult> {
  const { queue, index, threadId } = ctx.session.focus;
  const word = direction === 1 ? 'next' : 'previous';
  const pos = index >= 0 ? index : threadId ? queue.indexOf(threadId) : -1;
  if (!queue.length || pos < 0) {
    ctx.emit({ type: 'navigate', target: { kind: direction === 1 ? 'next' : 'previous' } });
    ctx.log({ kind: 'navigate', label: `Moved to the ${word} email` });
    return ok(`Moving to the ${word} email. The screen will show it; do not describe it (you cannot see it yet).`, true);
  }
  const target = pos + direction;
  if (target < 0) return fail('This is the first email in the list.');
  if (target >= queue.length) return fail('That was the last email in the list. Offer to go back to the inbox.');
  const nextId = queue[target];
  setFocus(ctx, { ...ctx.session.focus, threadId: nextId, index: target });
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: nextId } });
  const label = await describeTarget(ctx, nextId);
  ctx.log({ kind: 'navigate', label: `Opened ${label}`, threadId: nextId });
  return ok(`Now viewing ${label} (${target + 1} of ${queue.length}).${continueHint(ctx)}`, ctx.mode === 'text');
}

/** Voice keeps going (prompt is rebuilt around the new thread); text hands over to the screen. */
function continueHint(ctx: AgentContext): string {
  return ctx.mode === 'voice' ? ' Its content is now in your context: introduce it in one sentence and offer to read it.' : '';
}

async function goToInbox(ctx: AgentContext): Promise<ToolResult> {
  const folder = ctx.session.focus.folder;
  // Exits triage: drop the priority queue so the client's folder list can take over again.
  setFocus(ctx, { ...ctx.session.focus, threadId: undefined, index: -1, queue: [], queueSource: 'folder' });
  ctx.emit({ type: 'navigate', target: { kind: 'inbox', folder } });
  ctx.log({ kind: 'navigate', label: 'Went back to the inbox' });
  return ok('Back at the inbox list. Ask how you can help.', ctx.mode === 'text');
}

async function openThread(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const threadId = stringArg(args, 'thread_id');
  if (!threadId) return fail('thread_id is required (from search_emails results or the queue).');
  const thread = await ctx.getThread(threadId).catch(() => null);
  if (!thread) return fail('Could not open that thread (not found).');
  const index = ctx.session.focus.queue.indexOf(threadId);
  setFocus(ctx, { ...ctx.session.focus, threadId, index });
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId } });
  ctx.log({ kind: 'navigate', label: `Opened ${describeThread(thread)}`, threadId });
  return ok(`Opened ${describeThread(thread)}.${continueHint(ctx)}`, ctx.mode === 'text');
}

const EMPTY: JSONSchema = { type: 'object', properties: {}, required: [] };

export const goToNextEmailTool: AgentTool = {
  name: 'go_to_next_email',
  description: 'Open the next email in the current list. Use for "next", "next one", "move on", "skip".',
  input_schema: EMPTY,
  statusLabel: 'Next email…',
  execute: async (ctx) => step(ctx, 1),
};

export const goToPreviousEmailTool: AgentTool = {
  name: 'go_to_previous_email',
  description: 'Open the previous email in the current list. Use for "previous", "go back one", "last one".',
  input_schema: EMPTY,
  statusLabel: 'Previous email…',
  execute: async (ctx) => step(ctx, -1),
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
