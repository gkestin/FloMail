/**
 * One owner for navigation after an action: the server. When archive / snooze /
 * move / batch take threads out of the current list, the ids leave
 * `focus.queue`; if the open thread was among them the focus advances to the
 * thread that followed it (or back to the inbox) and `focus` + `navigate`
 * events tell the screen. The client never guesses (UX-INTENT: keep the flow going).
 */
import type { AgentContext, SessionFocus } from '../types';
import { describeThread } from './helpers';

export interface QueueRemoval {
  focus: SessionFocus;
  /** The open thread was removed and the focus moved (to `focus.threadId`, or the inbox when undefined). */
  moved: boolean;
}

/** Pure focus math: drop `removed` from the queue and advance past the open thread if it was removed. */
export function removeFromQueue(focus: SessionFocus, removed: readonly string[]): QueueRemoval {
  const gone = new Set(removed);
  const queue = focus.queue.filter((id) => !gone.has(id));
  const current = focus.threadId;
  if (!current || !gone.has(current)) {
    const index = current ? queue.indexOf(current) : -1;
    return { focus: { ...focus, queue, index }, moved: false };
  }
  if (!queue.length) return { focus: { ...focus, queue, threadId: undefined, index: -1 }, moved: true };
  const oldIndex = focus.queue.indexOf(current);
  const nextIndex = Math.min(Math.max(oldIndex, 0), queue.length - 1);
  return { focus: { ...focus, queue, threadId: queue[nextIndex], index: nextIndex }, moved: true };
}

async function describeTarget(ctx: AgentContext, threadId: string): Promise<string> {
  const thread = await ctx.getThread(threadId).catch(() => null);
  if (!thread) return 'the next email';
  const snippet = (thread.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `${describeThread(thread)}${snippet ? ` — "${snippet}"` : ''}`;
}

/**
 * Applies the removal to the session, emits `focus` (+ `navigate` when the
 * focus moved) and returns the sentence the tool should hand to the model.
 * In text mode the screen opens a fresh per-thread chat, so the caller ends
 * the turn; in voice mode the loop rebuilds the prompt around the new thread
 * and the agent introduces it in the same breath.
 */
export async function advanceAfterRemoval(ctx: AgentContext, removed: readonly string[]): Promise<{ hint: string; moved: boolean }> {
  const { focus, moved } = removeFromQueue(ctx.session.focus, removed);
  ctx.session.focus = focus;
  ctx.patchSession({ focus });
  ctx.emit({ type: 'focus', focus });
  if (!moved) return { hint: '', moved: false };
  if (!focus.threadId) {
    ctx.emit({ type: 'navigate', target: { kind: 'inbox', folder: focus.folder } });
    ctx.log({ kind: 'navigate', label: 'Back at the inbox (list finished)' });
    return { hint: ' That was the last one in the list; the screen is back at the inbox. Say so briefly.', moved: true };
  }
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: focus.threadId } });
  const label = await describeTarget(ctx, focus.threadId);
  ctx.log({ kind: 'navigate', label: `Opened ${label.split(' — ')[0]}`, threadId: focus.threadId });
  const pos = focus.queue.length ? ` (${focus.index + 1} of ${focus.queue.length})` : '';
  const voiceHint = ctx.mode === 'voice' ? ' Its content is now in your context: introduce it in one sentence and offer to read it. Do not ask "next one?".' : '';
  return { hint: ` Now viewing ${label}${pos}.${voiceHint}`, moved: true };
}
