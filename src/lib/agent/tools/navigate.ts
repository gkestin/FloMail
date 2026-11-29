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
import { LAST_ONE, arriveAt, continueHint, introLineFor, isVoiceQueue, revisitText, setFocus, withThreadInQueue } from './focus';
import { isRevisit } from '../revisits';
import { MORE_PROPERTY, boolArg, describeThread, fail, ok, stringArg, voiceResult } from './helpers';
import { resultsQueueEnd } from './results';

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
  // Voice queue: an email on screen that is not in it joins it first, so the step is real (never a relative guess).
  if (isVoiceQueue(ctx.session.focus) && ctx.session.focus.threadId && ctx.session.focus.index < 0) {
    setFocus(ctx, withThreadInQueue(ctx.session.focus, ctx.session.focus.threadId, -1));
  }
  const { queue, index, threadId } = ctx.session.focus;
  const word = direction === 1 ? 'next' : 'previous';
  // A card's skip / previous moves on from that card's email (the one the user was looking at).
  const from = stringArg(args, 'from_thread');
  const fromPos = from ? queue.indexOf(from) : -1;
  const pos = fromPos >= 0 ? fromPos : index >= 0 ? index : threadId ? queue.indexOf(threadId) : -1;
  // Voice queue at the inbox (nothing open): "next" starts at its first unhandled email.
  if (isVoiceQueue(ctx.session.focus) && pos < 0) {
    if (direction === -1 || !queue.length) return atEdge(ctx, direction);
    const first = stepTarget(ctx.session.focus, -1, 1);
    if (first >= queue.length) return atEdge(ctx, 1);
    return moveTo(ctx, first, direction, args);
  }
  if (!queue.length || pos < 0) {
    ctx.emit({ type: 'navigate', target: { kind: direction === 1 ? 'next' : 'previous' } });
    ctx.log({ kind: 'navigate', label: `Moved to the ${word} email` });
    return ok(`Moving to the ${word} email. The screen will show it; do not describe it (you cannot see it yet).`, true);
  }
  const target = stepTarget(ctx.session.focus, pos, direction);
  // A results set being walked (docs/VOICE-TOOLS.md §14.6, §14.8): past its end → the next page / the end said;
  // before its first → back to the results card.
  if (ctx.session.focus.queueSource === 'results' && target >= queue.length) return resultsQueueEnd(ctx);
  if (ctx.session.focus.queueSource === 'results' && target < 0) {
    const { goBackTool } = await import('./results');
    return goBackTool.execute(ctx, {});
  }
  if (target < 0 || target >= queue.length) return atEdge(ctx, direction);
  return moveTo(ctx, target, direction, args);
}

async function moveTo(ctx: AgentContext, target: number, direction: 1 | -1, args: Record<string, unknown>): Promise<ToolResult> {
  const { queue } = ctx.session.focus;
  const nextId = queue[target];
  setFocus(ctx, { ...ctx.session.focus, threadId: nextId, index: target });
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: nextId } });
  const arrival = await arriveAt(ctx, nextId);
  const label = arrival.thread ? describeThread(arrival.thread) : 'the next email';
  ctx.log({ kind: 'navigate', label: `Opened ${label}`, threadId: nextId });
  const content = `Now viewing ${label} (${target + 1} of ${queue.length}).`;
  if (ctx.mode !== 'voice') return ok(content, true);
  // "previous" goes back: Full says "Back to Parth —", never "Next, from" (VOICE-UX §8.1).
  const how = direction === 1 ? true : 'back';
  const intro = introLineFor(ctx, arrival, how);
  if (!intro || boolArg(args, 'more')) return ok(`${content}${continueHint(ctx, arrival, how)}`);
  return { content, intro: { threadId: nextId, text: intro }, endTurn: true };
}

async function goToInbox(ctx: AgentContext): Promise<ToolResult> {
  const folder = ctx.session.focus.folder;
  // Exits triage: drop the priority queue so the client's folder list can take over again.
  // The voice queue stays (with what was handled): "Start" on the inbox card picks it up again.
  let focus = ctx.session.focus;
  // Out of a results set: back to the queue under it (§14.2), then to its list.
  if (focus.queueSource === 'results' || focus.subject === 'results' || focus.subject === 'page') {
    if (focus.resultsId) ctx.emit({ type: 'results_closed', id: focus.resultsId });
    const base = (focus.stack || []).find((l) => l.queueSource !== 'results' && l.subject !== 'results' && l.subject !== 'page');
    focus = base ? { ...base } : { folder: focus.folder, queue: [], index: -1, queueSource: 'folder' };
  }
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
  // Voice queue: the opened email joins it right after the one the user was on (so next / previous step from it).
  const focus = withThreadInQueue(ctx.session.focus, threadId, ctx.session.focus.index);
  setFocus(ctx, { ...focus, threadId, index: focus.queue.indexOf(threadId) });
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId } });
  const arrival = await arriveAt(ctx, threadId);
  ctx.log({ kind: 'navigate', label: `Opened ${describeThread(thread)}`, threadId });
  // Reopened, already introduced and unchanged: the app says it (Full) or nothing (Brief) — the model does not re-introduce it.
  if (ctx.mode === 'voice' && !boolArg(args, 'more') && isRevisit(ctx.session, thread)) return { content: `Opened ${describeThread(thread)} again (introduced earlier; nothing new).`, intro: { threadId, text: revisitText(ctx, thread) }, endTurn: true };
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
