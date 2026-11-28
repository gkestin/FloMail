/**
 * One owner for navigation after an action: the server. When archive / snooze /
 * move / batch take threads out of the current list, the ids leave
 * `focus.queue`; if the open thread was among them the focus advances to the
 * thread that followed it (or back to the inbox) and `focus` + `navigate`
 * events tell the screen. The client never guesses (UX-INTENT: keep the flow going).
 */
import { cachedIntroFor } from '../intros';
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

export interface Advance {
  /** Sentence for the model: what is on screen now. */
  hint: string;
  /** The open thread left the list and the focus moved. */
  moved: boolean;
  /** Where the focus moved to (undefined = back at the list). */
  threadId?: string;
}

const NO_ADVANCE: Advance = { hint: '', moved: false };

/**
 * Applies the removal to the session, emits `focus` (+ `navigate` when the
 * focus moved) and returns the sentence the tool should hand to the model.
 * In text mode the screen opens a fresh per-thread chat, so the caller ends
 * the turn. In voice mode the next thread's content is appended after the
 * tool result (loop.ts) — or, when its intro is cached, the tool finishes the
 * turn itself (`continueInVoice`).
 */
export async function advanceAfterRemoval(ctx: AgentContext, removed: readonly string[]): Promise<Advance> {
  const { focus, moved } = removeFromQueue(ctx.session.focus, removed);
  ctx.session.focus = focus;
  ctx.patchSession({ focus });
  ctx.emit({ type: 'focus', focus });
  if (!moved) return NO_ADVANCE;
  if (!focus.threadId) {
    ctx.emit({ type: 'navigate', target: { kind: 'inbox', folder: focus.folder } });
    ctx.log({ kind: 'navigate', label: 'Back at the inbox (list finished)' });
    return { hint: ' That was the last one in the list; the screen is back at the inbox. Say so briefly.', moved: true };
  }
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: focus.threadId } });
  const label = await describeTarget(ctx, focus.threadId);
  ctx.log({ kind: 'navigate', label: `Opened ${label.split(' — ')[0]}`, threadId: focus.threadId });
  const pos = focus.queue.length ? ` (${focus.index + 1} of ${focus.queue.length})` : '';
  return { hint: ` Now viewing ${label}${pos}.${continueHint(ctx)}`, moved: true, threadId: focus.threadId };
}

/** Voice keeps going (the new thread's content follows the tool result); text hands over to the screen. */
export function continueHint(ctx: AgentContext): string {
  return ctx.mode === 'voice' ? ' Its content follows this result: confirm in a few words, give one line of gist (who it is from, what they want), then stop. Do not ask "next one?".' : '';
}

export const LAST_ONE = 'That was the last one.';

/**
 * One model call per action (docs/VOICE-V3.md §6.2). Given the spoken
 * confirmation of what the tool just did ("Archived — 'Budget' from Sarah."),
 * decides whether the tool can finish the turn by itself:
 *  - nothing moved, or the list is finished → yes, the confirmation is the whole reply;
 *  - the next thread's intro is cached → yes, "<confirmation> <intro>";
 *  - otherwise → no: the model continues and introduces the next thread from its content.
 * `more` (the user asked for a further step in the same request) always keeps the turn.
 */
export async function continueInVoice(ctx: AgentContext, confirmation: string, advance: Advance, more: boolean): Promise<{ spoken: string; endTurn: boolean }> {
  if (!advance.moved) return { spoken: confirmation, endTurn: !more };
  if (!advance.threadId) return { spoken: `${confirmation} ${LAST_ONE}`.trim(), endTurn: !more };
  const intro = await cachedIntroFor(ctx, advance.threadId);
  if (!intro) return { spoken: confirmation, endTurn: false };
  return { spoken: `${confirmation} ${intro}`.trim(), endTurn: !more };
}

export { NO_ADVANCE };

/** The threads that follow the open one in the queue (the first ones when nothing is open): what prefetch warms. */
export function nextQueued(focus: SessionFocus, count = 3): string[] {
  const start = focus.threadId ? focus.queue.indexOf(focus.threadId) + 1 : 0;
  return focus.queue.slice(start, start + count);
}
