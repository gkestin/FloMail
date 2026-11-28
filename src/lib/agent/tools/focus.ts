/**
 * One owner for navigation after an action: the server. When archive / snooze /
 * move / batch take threads out of the current list, the ids leave
 * `focus.queue`; if the open thread was among them the focus advances to the
 * thread that followed it (or back to the inbox) and `focus` + `navigate`
 * events tell the screen. The client never guesses (UX-INTENT: keep the flow going).
 *
 * Voice (docs/VOICE-UX.md §16.1): every arrival on an email also emits `item`
 * (its card header, from the thread fetched here anyway) before tool_finished,
 * and the intro of the new email is its own segment after it.
 */
import { getCachedBrief } from '@/lib/intelligence/brief';
import type { EmailThread } from '@/types';
import { cachedIntroFor } from '../intros';
import { gistOf, introFacts, itemHeader } from '../item';
import { introLine, introPrefix } from '../speech-policy';
import type { AgentContext, InboxBrief, SessionFocus } from '../types';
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

function snippetLabel(thread: EmailThread | null): string {
  if (!thread) return 'the next email';
  const snippet = (thread.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `${describeThread(thread)}${snippet ? ` — "${snippet}"` : ''}`;
}

/** The inbox brief, read at most once per turn (for the card's category). */
const briefs = new WeakMap<AgentContext, Promise<InboxBrief | null>>();
function briefOnce(ctx: AgentContext): Promise<InboxBrief | null> {
  let p = briefs.get(ctx);
  if (!p) {
    p = getCachedBrief(ctx.uid).catch(() => null);
    briefs.set(ctx, p);
  }
  return p;
}

export interface Arrival {
  thread: EmailThread | null;
  /** The cached intro line of the thread (prefetch keeps it warm), if any. */
  cachedIntro: string | null;
}

/**
 * The email `threadId` just came into focus: fetch it (per-turn cache) and its
 * cached intro together and, in voice mode, emit its `item` card. Never throws.
 */
export async function arriveAt(ctx: AgentContext, threadId: string): Promise<Arrival> {
  const voice = ctx.mode === 'voice';
  const [thread, cachedIntro, brief] = await Promise.all([
    ctx.getThread(threadId).catch(() => null),
    voice ? cachedIntroFor(ctx, threadId).catch(() => null) : Promise.resolve(null),
    voice ? briefOnce(ctx) : Promise.resolve(null),
  ]);
  if (voice && thread) {
    const header = itemHeader(thread, {
      focus: ctx.session.focus,
      gist: gistOf(cachedIntro),
      brief: brief?.items.find((i) => i.threadId === threadId) ?? null,
      draftThreadId: ctx.session.draft?.threadId,
    });
    if (header) ctx.emit({ type: 'item', header });
  }
  return { thread, cachedIntro };
}

export interface Advance {
  /** Sentence for the model: what is on screen now. */
  hint: string;
  /** The open thread left the list and the focus moved. */
  moved: boolean;
  /** Where the focus moved to (undefined = back at the list). */
  threadId?: string;
  /** The thread it moved to and its cached intro, fetched on arrival. */
  arrival?: Arrival;
}

const NO_ADVANCE: Advance = { hint: '', moved: false };

/**
 * Applies the removal to the session, emits `focus` (+ `navigate` and, in voice,
 * `item` when the focus moved) and returns the sentence the tool should hand to
 * the model. In text mode the screen opens a fresh per-thread chat, so the
 * caller ends the turn. In voice mode the next thread's content is appended
 * after the tool result (loop.ts) — or, when its intro is known, the tool
 * finishes the turn itself (`continueInVoice`).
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
  const arrival = await arriveAt(ctx, focus.threadId);
  const label = snippetLabel(arrival.thread);
  ctx.log({ kind: 'navigate', label: `Opened ${label.split(' — ')[0]}`, threadId: focus.threadId });
  const pos = focus.queue.length ? ` (${focus.index + 1} of ${focus.queue.length})` : '';
  return { hint: ` Now viewing ${label}${pos}.${continueHint(ctx, arrival, true)}`, moved: true, threadId: focus.threadId, arrival };
}

/**
 * Voice keeps going (the new thread's content follows the tool result); text hands
 * over to the screen. The model is given the exact opening words of the intro
 * (the speech policy's prefix: "Next, from Maya Chen —", or what the user's
 * preferences make of it), so its line sounds like the app's own.
 */
export function continueHint(ctx: AgentContext, arrival?: Arrival, afterMove = true): string {
  if (ctx.mode !== 'voice') return '';
  const facts = arrival?.thread ? introFacts(arrival.thread, ctx.userEmail) : null;
  const opening = facts ? introPrefix(facts, { attention: ctx.attention, style: ctx.voiceStyle, afterMove }) : '';
  const how = opening ? `in one line that starts "${opening} — " followed by its gist (what they say or want)` : 'in one line (who it is from, what they want)';
  return ` Its content follows this result. The app has already confirmed the action to the user — do not confirm it. Introduce this email ${how}, then stop. Do not ask "next one?".`;
}

export const LAST_ONE = 'That was the last one.';

/**
 * The line that introduces an email that just came into focus, when it can be
 * said without a model call (speech-policy.ts introLine: the body verbatim when
 * short, the cached gist when long). Null when only a model can write it.
 */
export function introLineFor(ctx: AgentContext, arrival: Arrival | undefined, afterMove: boolean): string | null {
  if (!arrival?.thread) return arrival?.cachedIntro ?? null;
  const facts = introFacts(arrival.thread, ctx.userEmail, gistOf(arrival.cachedIntro));
  return facts ? introLine(facts, { attention: ctx.attention, style: ctx.voiceStyle, afterMove }) : null;
}

export interface VoiceContinuation {
  endTurn: boolean;
  /** A canned line after tool_finished ("That was the last one."). */
  spoken?: string;
  /** The intro of the email now in focus: its own segment after tool_finished. */
  intro?: { threadId: string; text: string };
}

/**
 * One model call per action (docs/VOICE-V3.md §6.2). The app has already
 * acknowledged the action (its `ack` segment); this decides how the turn goes on:
 *  - nothing moved → done;
 *  - the list is finished → "That was the last one.";
 *  - the next email's intro is known → it becomes the turn's last segment;
 *  - otherwise → the model continues and introduces the next email from its content.
 * `more` (the user asked for a further step in the same request) always keeps the turn.
 */
export function continueInVoice(ctx: AgentContext, advance: Advance, more: boolean): VoiceContinuation {
  if (!advance.moved) return { endTurn: !more };
  if (!advance.threadId) return { spoken: LAST_ONE, endTurn: !more };
  const intro = introLineFor(ctx, advance.arrival, true);
  if (!intro) return { endTurn: false };
  return more ? { endTurn: false } : { intro: { threadId: advance.threadId, text: intro }, endTurn: true };
}

export { NO_ADVANCE };

/** The threads that follow the open one in the queue (the first ones when nothing is open): what prefetch warms. */
export function nextQueued(focus: SessionFocus, count = 3): string[] {
  const start = focus.threadId ? focus.queue.indexOf(focus.threadId) + 1 : 0;
  return focus.queue.slice(start, start + count);
}
