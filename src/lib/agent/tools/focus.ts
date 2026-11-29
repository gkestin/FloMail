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
import { cachedIntroEntry } from '../intros';
import { readStateOf } from '../intro-text';
import { gistOf, introFacts, itemHeader } from '../item';
import { introLine, introPrefix, revisitLine } from '../speech-policy';
import { isRevisit } from '../revisits';
import type { AgentContext, InboxBrief, SessionFocus } from '../types';
import { describeThread } from './helpers';

export interface QueueRemoval {
  focus: SessionFocus;
  /** The open thread was removed and the focus moved (to `focus.threadId`, or the inbox when undefined). */
  moved: boolean;
}

/**
 * A queue the SERVER owns, where handled emails are flagged, not removed: the voice
 * session's own queue (taken from the client once, on `open`) and a results set being
 * walked (docs/VOICE-TOOLS.md §14.16).
 */
export function isVoiceQueue(focus: Pick<SessionFocus, 'queueSource'>): boolean {
  return focus.queueSource === 'voice' || focus.queueSource === 'results';
}

/**
 * Pure: the queue position to move to when the email at `from` is done — the
 * first unhandled one after it, else the nearest unhandled one before it; -1
 * when everything is handled (back to the inbox).
 */
export function advanceTarget(queue: readonly string[], handled: ReadonlySet<string>, from: number): number {
  for (let i = from + 1; i < queue.length; i++) if (!handled.has(queue[i])) return i;
  for (let i = Math.min(from, queue.length) - 1; i >= 0; i--) if (!handled.has(queue[i])) return i;
  return -1;
}

/** Pure, voice queue: flag `removed` as handled (they stay in the queue) and advance past the open thread if it was one. */
export function flagHandled(focus: SessionFocus, removed: readonly string[]): QueueRemoval {
  const handled = [...new Set([...(focus.handled || []), ...removed.filter((id) => focus.queue.includes(id))])];
  const current = focus.threadId;
  if (!current || !removed.includes(current)) return { focus: { ...focus, handled, index: current ? focus.queue.indexOf(current) : -1 }, moved: false };
  const target = advanceTarget(focus.queue, new Set(handled), focus.queue.indexOf(current));
  if (target < 0) return { focus: { ...focus, handled, threadId: undefined, index: -1 }, moved: true };
  return { focus: { ...focus, handled, threadId: focus.queue[target], index: target }, moved: true };
}

/** Pure, voice queue: `ids` are not handled any more (undo, move to inbox). */
export function unflag(focus: SessionFocus, ids: readonly string[]): SessionFocus {
  if (!focus.handled?.length) return focus;
  return { ...focus, handled: focus.handled.filter((id) => !ids.includes(id)) };
}

/**
 * Pure: `id` goes back into the queue right after the email in focus (the
 * focus does not move); at the front when nothing is open (VOICE-UX §7.4).
 */
export function reinsertAfterCurrent(focus: SessionFocus, id: string): SessionFocus {
  const rest = focus.queue.filter((q) => q !== id);
  const at = focus.threadId ? rest.indexOf(focus.threadId) + 1 : 0;
  const queue = [...rest.slice(0, at), id, ...rest.slice(at)];
  return { ...focus, queue, index: focus.threadId ? queue.indexOf(focus.threadId) : -1 };
}

/**
 * Pure, voice queue: `threadId` is in the queue — if it was not (opened by hand from
 * search, an inbox row, a thread outside the list), it is inserted right after
 * position `after` (-1 = at the front), unhandled.
 */
export function withThreadInQueue(focus: SessionFocus, threadId: string, after: number): SessionFocus {
  if (focus.queueSource !== 'voice' || focus.queue.includes(threadId)) return focus;
  const at = Math.min(Math.max(after + 1, 0), focus.queue.length);
  const queue = [...focus.queue.slice(0, at), threadId, ...focus.queue.slice(at)];
  return { ...focus, queue, index: focus.threadId ? queue.indexOf(focus.threadId) : -1 };
}

/** Pure focus math: drop `removed` from the queue (voice queue: flag them) and advance past the open thread if it was removed. */
export function removeFromQueue(focus: SessionFocus, removed: readonly string[]): QueueRemoval {
  if (isVoiceQueue(focus)) return flagHandled(focus, removed);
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
  const [thread, cached, brief] = await Promise.all([
    ctx.getThread(threadId).catch(() => null),
    voice ? cachedIntroEntry(ctx, threadId).catch(() => null) : Promise.resolve(null),
    voice ? briefOnce(ctx) : Promise.resolve(null),
  ]);
  const cachedIntro = cached?.line ?? null;
  if (voice && thread) {
    const header = itemHeader(thread, {
      focus: ctx.session.focus,
      gist: gistOf(cachedIntro),
      brief: brief?.items.find((i) => i.threadId === threadId) ?? null,
      draftThreadId: ctx.session.draft?.threadId,
      summary: cached?.summary,
      readState: readStateOf(thread, ctx.userEmail),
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
export function continueHint(ctx: AgentContext, arrival?: Arrival, afterMove: boolean | 'back' = true): string {
  if (ctx.mode !== 'voice') return '';
  if (arrival?.thread && isRevisit(ctx.session, arrival.thread)) return ' The user has heard this email earlier in this conversation and nothing is new: do not introduce or summarize it again. The app has already confirmed the action — do not confirm it.';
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
export function introLineFor(ctx: AgentContext, arrival: Arrival | undefined, afterMove: boolean | 'back'): string | null {
  if (!arrival?.thread) return arrival?.cachedIntro ?? null;
  // Already introduced in this session and unchanged: no intro — the revisit line (loop.ts sayIntro says it in Full only).
  if (ctx.mode === 'voice' && isRevisit(ctx.session, arrival.thread)) return revisitText(ctx, arrival.thread);
  const facts = introFacts(arrival.thread, ctx.userEmail, gistOf(arrival.cachedIntro));
  return facts ? introLine(facts, { attention: ctx.attention, style: ctx.voiceStyle, afterMove }) : null;
}

/** "Back to Maya Chen’s email — Lab update." (the Full form; Brief says nothing, loop.ts sayIntro). */
export function revisitText(ctx: AgentContext, thread: EmailThread): string {
  const facts = introFacts(thread, ctx.userEmail);
  return (facts && revisitLine(facts, { attention: 'eyes-free', style: ctx.voiceStyle })) || 'Back to that email.';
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

/** The threads that follow the open one in the queue (the first ones when nothing is open), handled ones skipped: what prefetch warms. */
export function nextQueued(focus: SessionFocus, count = 3): string[] {
  const start = focus.threadId ? focus.queue.indexOf(focus.threadId) + 1 : 0;
  const handled = new Set(focus.handled || []);
  return focus.queue.slice(start).filter((id) => !handled.has(id)).slice(0, count);
}

/** Emits the new focus (it is the session's from now on). */
export function setFocus(ctx: AgentContext, focus: SessionFocus): void {
  ctx.session.focus = focus;
  ctx.patchSession({ focus });
  ctx.emit({ type: 'focus', focus });
}
