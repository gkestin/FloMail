/**
 * Immediate, undoable actions on the focus thread: archive, move_to_inbox,
 * star, unstar, and undo_last_action (which also reverses snooze/unsnooze —
 * see snooze.ts for their undo handlers).
 */
import { mailOf, type MailBackend } from '../mail-backend';
import { undoBatch } from '@/lib/intelligence/batch';
import type { EmailThread } from '@/types';
import { ACTION_UNDO_WINDOW_MS, UNDO_STACK_MAX, UNDO_STACK_MAX_AGE_MS, sendIsPending, type SessionFocus, type UndoEntry, type AgentContext, type AgentTool, type JSONSchema, type LastAction, type ToolResult, type UndoableActionKind, type AgentSession } from '../types';
import { actionAck, spokenDuration, undoAck } from '../speech-policy';
import { MORE_PROPERTY, alreadyDone, boolArg, clockOf, describeThread, errorText, fail, isToolResult, ok, requireTargetThread, spokenFirstName, spokenOtherName, stringArg, undoableText, voiceResult } from './helpers';
import { NO_ADVANCE, advanceAfterRemoval, advanceTarget, arriveAt, continueInVoice, isVoiceQueue, reinsertAfterCurrent, setFocus, unflag } from './focus';
import { persistLastAction, persistUndoState, pruneUndoStack, recordAction, speakAck } from './record';
import { getSession } from '../session';
import { newestPending, pendingUnsubscribesOf } from '../pending';
import { undoSnooze, undoUnsnooze } from './snooze';
import { cancelSend } from './send';

interface SimpleAction {
  kind: UndoableActionKind;
  verb: string;
  /** Said when the email is already in the target state (no error, nothing changed). */
  already: string;
  requiresLabel?: string;
  forbidsLabel?: string;
  run: (mail: MailBackend, threadId: string) => Promise<void>;
  stateIfFailed: string;
}

const SIMPLE_ACTIONS: Record<'archive' | 'move_to_inbox' | 'star' | 'unstar' | 'mark_read' | 'mark_unread', SimpleAction> = {
  mark_read: { kind: 'mark_read', verb: 'Marked read', already: 'Already read', requiresLabel: 'UNREAD', run: (m, id) => m.modify(id, { remove: ['UNREAD'] }), stateIfFailed: 'still unread' },
  mark_unread: { kind: 'mark_unread', verb: 'Marked unread', already: 'Already unread', forbidsLabel: 'UNREAD', run: (m, id) => m.modify(id, { add: ['UNREAD'] }), stateIfFailed: 'still read' },
  archive: { kind: 'archive', verb: 'Archived', already: 'Already archived', requiresLabel: 'INBOX', run: (m, id) => m.archive(id), stateIfFailed: 'still in your inbox' },
  move_to_inbox: { kind: 'move_to_inbox', verb: 'Moved to inbox', already: 'Already in the inbox', forbidsLabel: 'INBOX', run: (m, id) => m.moveToInbox(id), stateIfFailed: 'still archived' },
  star: { kind: 'star', verb: 'Starred', already: 'Already starred', forbidsLabel: 'STARRED', run: (m, id) => m.star(id), stateIfFailed: 'still not starred' },
  unstar: { kind: 'unstar', verb: 'Unstarred', already: 'Not starred', requiresLabel: 'STARRED', run: (m, id) => m.unstar(id), stateIfFailed: 'still starred' },
};

/** True when the thread is already where the action would put it. */
function isAlreadyDone(action: SimpleAction, thread: EmailThread): boolean {
  const labels = thread.labels || [];
  if (action.requiresLabel && !labels.includes(action.requiresLabel)) return true;
  return !!action.forbidsLabel && labels.includes(action.forbidsLabel);
}

/** Keeps the thread fetched for this turn truthful, so a repeated call in the same turn is a no-op too. */
function applyLabelChange(action: SimpleAction, thread: EmailThread): void {
  const labels = new Set(thread.labels || []);
  if (action.requiresLabel) labels.delete(action.requiresLabel);
  if (action.forbidsLabel) labels.add(action.forbidsLabel);
  thread.labels = [...labels];
}

async function runSimple(ctx: AgentContext, key: keyof typeof SIMPLE_ACTIONS, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const action = SIMPLE_ACTIONS[key];
  const thread = await requireTargetThread(ctx, args);
  if (isToolResult(thread)) return thread;
  if (isAlreadyDone(action, thread)) return alreadyDone(ctx, action.already, action.kind, thread.id);
  try {
    await action.run(mailOf(ctx), thread.id);
  } catch (e) {
    return { ...fail(`Could not ${key.replace(/_/g, ' ')}: ${errorText(e)}. The email is ${action.stateIfFailed}.`), retryable: true };
  }
  applyLabelChange(action, thread);
  await recordAction(ctx, { kind: action.kind, threadIds: [thread.id], label: `${action.verb} ${describeThread(thread)}` });
  // Back in the inbox: a handled email of the voice queue is "to go" again.
  if (key === 'move_to_inbox' && ctx.session.focus.handled?.includes(thread.id)) setFocus(ctx, unflag(ctx.session.focus, [thread.id]));
  const inFocus = thread.id === ctx.session.focus.threadId;
  speakAck(ctx, thread.id, actionAck({ kind: action.kind as Exclude<UndoableActionKind, 'batch'>, inFocus, who: spokenFirstName(thread) }, ctx.attention, ctx.voiceStyle));
  const advance = leavesCurrentList(ctx, key) ? await advanceAfterRemoval(ctx, [thread.id]) : NO_ADVANCE;
  const content = `${action.verb} ${describeThread(thread)}. ${undoableText(ctx)}${advance.hint}`;
  if (ctx.mode !== 'voice') return ok(content, advance.moved);
  return { content, ...continueInVoice(ctx, advance, boolArg(args, 'more')) };
}

/** Archive/snooze take the thread out of the inbox list; move_to_inbox takes it out of an archive/all list. */
function leavesCurrentList(ctx: AgentContext, key: keyof typeof SIMPLE_ACTIONS): boolean {
  const folder = ctx.session.focus.folder;
  if (key === 'archive') return folder === 'inbox';
  if (key === 'move_to_inbox') return folder === 'archive';
  return false;
}

const INVERSE: Partial<Record<UndoableActionKind, (mail: MailBackend, threadId: string) => Promise<void>>> = {
  archive: (m, id) => m.moveToInbox(id),
  move_to_inbox: (m, id) => m.archive(id),
  star: (m, id) => m.unstar(id),
  unstar: (m, id) => m.star(id),
  mark_read: (m, id) => m.modify(id, { add: ['UNREAD'] }),
  mark_unread: (m, id) => m.modify(id, { remove: ['UNREAD'] }),
};

/**
 * Reverse a batch. confirm_batch (lib/intelligence/tools.ts) stores executeBatch's
 * undoData `{ action, threadIds, snoozeLabelId? }` on lastAction; undoBatch reads
 * exactly that shape. Fall back to lastAction.threadIds when the stored list is empty.
 */
type Reversible = Pick<LastAction, 'kind' | 'threadIds' | 'undoData'>;

async function reverseBatch(ctx: AgentContext, last: Reversible): Promise<void> {
  const stored = last.undoData ?? {};
  const undoData: Record<string, unknown> = {
    ...stored,
    action: stored.action ?? 'archive',
    threadIds: Array.isArray(stored.threadIds) && stored.threadIds.length > 0 ? stored.threadIds : last.threadIds,
  };
  const result = await undoBatch({ uid: ctx.uid, accessToken: ctx.accessToken, undoData });
  if (result.failed.length > 0 && result.count === 0) throw new Error('none of the threads could be reversed');
  if (result.failed.length > 0) ctx.emit({ type: 'notice', text: `${result.label}; ${result.failed.length} could not be reversed.` });
}

async function reverse(ctx: AgentContext, last: Reversible): Promise<void> {
  if (last.kind === 'snooze') return undoSnooze(ctx, last);
  if (last.kind === 'unsnooze') return undoUnsnooze(ctx, last);
  if (last.kind === 'batch') return reverseBatch(ctx, last);
  if (last.kind === 'label' || last.kind === 'unlabel' || last.kind === 'follow_up') {
    const { reverseFiling } = await import('./filing');
    return reverseFiling(ctx, last);
  }
  const fn = INVERSE[last.kind];
  if (!fn) throw new Error('Nothing to reverse.');
  for (const id of last.threadIds) await fn(mailOf(ctx), id);
}

/** A batch undo refreshes at most this many cards (the rest refresh when they are opened). */
const MAX_ITEMS_AFTER_UNDO = 20;

/** Keeps a thread fetched this turn truthful after a reversal (its card is about to be shown again). */
function reflectReversal(thread: EmailThread, entry: Pick<UndoEntry, 'kind' | 'undoData'>): void {
  const labels = new Set(thread.labels || []);
  const kind = entry.kind === 'batch' ? String(entry.undoData?.action ?? 'archive') : entry.kind;
  if (kind === 'archive' || kind === 'snooze') labels.add('INBOX');
  if (kind === 'move_to_inbox' || kind === 'unsnooze') labels.delete('INBOX');
  if (kind === 'mark_read') labels.add('UNREAD');
  if (kind === 'mark_unread') labels.delete('UNREAD');
  if (kind === 'label' && entry.undoData?.archived) labels.add('INBOX');
  if (kind === 'star') labels.delete('STARRED');
  if (kind === 'unstar') labels.add('STARRED');
  thread.labels = [...labels];
}

/**
 * Pure (docs/VOICE-UX.md §7.4): is the undone email "the one just left"? Only for
 * the newest entry, when the action took the email in focus out of a voice queue
 * and the focus is still where that took it (nothing moved on since).
 */
export function isJustLeft(entry: UndoEntry, focus: SessionFocus, newest: boolean): boolean {
  const from = entry.focusFrom;
  if (!newest || !from || !entry.threadIds.includes(from) || !isVoiceQueue(focus) || focus.threadId === from) return false;
  const at = focus.queue.indexOf(from);
  if (at < 0) return false;
  const target = advanceTarget(focus.queue, new Set([...(focus.handled || []), ...entry.threadIds]), at);
  return (target < 0 ? undefined : focus.queue[target]) === focus.threadId;
}

/**
 * Voice "undo" (docs/VOICE-UX.md §11): reverses the newest entry of the undo
 * stack (or the one a receipt's Undo names) — up to UNDO_STACK_MAX actions of
 * the last UNDO_STACK_MAX_AGE_MS, one at a time. If it is the email just left
 * it comes back into focus (undone{refocused:true} → ack → focus → navigate →
 * item, no re-introduction); otherwise it goes back into the queue right after
 * the current email and the focus does not move.
 */
async function undoFromStack(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  // The stack and the pending items are written through, so the live document is the only source of truth.
  const live = await getSession(ctx.uid, ctx.session.id).catch(() => null);
  if (!live) return { ...fail("Couldn't check what is waiting — nothing was undone. Say undo again."), retryable: true };
  const now = Date.now();
  const stack = pruneUndoStack(live.undoStack, now);
  const undoId = stringArg(args, 'undo_id');
  const pendingFirst = await undoPending(ctx, live, stack, undoId);
  if (pendingFirst) return pendingFirst;
  const entry = undoId ? stack.find((e) => e.id === undoId) : stack[stack.length - 1];
  if (!entry) {
    // A receipt's Undo the server refuses is a failure the screen keeps (L7); a bare "undo" with nothing left is an answer.
    if (undoId) return { content: `ERROR: That action can no longer be undone (only the last ${UNDO_STACK_MAX} actions of the past ${spokenDuration(UNDO_STACK_MAX_AGE_MS)} can). It stays as it is.`, spoken: 'Too late to undo that one.' };
    return voiceResult(ctx, 'Nothing to undo: there is no recent action.', 'Nothing to undo.', false);
  }
  try {
    await reverse(ctx, entry);
  } catch (e) {
    return fail(`Could not undo "${entry.label}": ${errorText(e)}.`);
  }
  const lastIsThis = !!live?.lastAction && live.lastAction.at === entry.at && live.lastAction.label === entry.label;
  await persistUndoState(ctx, { undoStack: stack.filter((e) => e.id !== entry.id), ...(lastIsThis ? { lastAction: null } : {}) }).catch((e) => console.error('[agent/undo] undo stack write failed', e));
  const threads = await Promise.all(entry.threadIds.map((id) => ctx.getThread(id).catch(() => null)));
  for (const t of threads) if (t) reflectReversal(t, entry);
  const focus = ctx.session.focus;
  const refocused = isJustLeft(entry, focus, entry === stack[stack.length - 1]);
  ctx.emit({ type: 'undone', label: entry.label, kind: entry.kind, undoId: entry.id, threadIds: entry.threadIds, refocused });
  const first = entry.threadIds[0];
  const who = entry.kind === 'follow_up' ? spokenOtherName(threads[0], ctx.userEmail) : spokenFirstName(threads[0]);
  if (first) speakAck(ctx, first, undoAck({ kind: entry.kind, who, count: entry.threadIds.length }, ctx.attention, ctx.voiceStyle));
  const back = unflag(focus, entry.threadIds);
  let where = '';
  if (refocused && entry.focusFrom) {
    setFocus(ctx, { ...back, threadId: entry.focusFrom, index: back.queue.indexOf(entry.focusFrom) });
    ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: entry.focusFrom } });
    await arriveAt(ctx, entry.focusFrom);
    where = ' It is on screen again.';
  } else if (entry.threadIds.length === 1 && first && first !== focus.threadId && (entry.kind === 'archive' || entry.kind === 'snooze') && isVoiceQueue(focus)) {
    setFocus(ctx, reinsertAfterCurrent(back, first));
    where = ' It is back in the list, right after the email on screen.';
  } else if (back !== focus) {
    setFocus(ctx, back);
  }
  // The other emails that came back get a fresh card header (inInbox, starred …), so the screen is right without a refetch.
  for (const id of entry.threadIds.slice(0, MAX_ITEMS_AFTER_UNDO)) if (!(refocused && id === entry.focusFrom)) await arriveAt(ctx, id);
  ctx.log({ kind: 'undo', label: `Undid: ${entry.label}`, threadId: first });
  return { content: `Undone: ${entry.label}.${where}`, endTurn: true };
}

/**
 * Pending items first (docs/VOICE-TOOLS.md §14.1), in both modes: an undo naming a pending item
 * (`undo_id`) stops that one; a bare undo stops the NEWEST pending item — an unsubscribe, the
 * reminder riding on the send, or the send. One a committer holds is answered truthfully ("too
 * late"). Null when nothing pending is meant (the undo stack / lastAction is next).
 */
async function undoPending(ctx: AgentContext, live: AgentSession, stack: UndoEntry[], undoId: string | undefined): Promise<ToolResult | null> {
  if (undoId) {
    const named = pendingUnsubscribesOf(live).find((p) => p.id === undoId);
    if (named) return (await import('./unsubscribe')).cancelUnsubscribe(ctx, named, stack, live);
    if (!/^unsub-/.test(undoId)) return null;
    // Not pending any more: what became of it.
    const was = live.unsubscribeOutcomes?.[undoId]?.status;
    const line = was === 'cancelled' ? 'That one is already stopped.' : was === 'failed' ? "That one didn't go through — the email is back in your inbox." : 'Too late — you are already unsubscribed.';
    return { content: `Nothing to undo: ${line}`, spoken: line, endTurn: true };
  }
  const first = newestPending(live);
  if (first?.kind === 'unsubscribe') return (await import('./unsubscribe')).cancelUnsubscribe(ctx, first.item, stack, live);
  if (first?.kind === 'reminder') return (await import('./filing')).removeSendReminder(ctx);
  // A send (one a committer holds goes to cancelSend too, which answers "too late"): never another action meanwhile (VOICE-UX §7.7, §11).
  if (first?.kind === 'send') return { ...(await cancelSend(ctx)), endTurn: true };
  return null;
}

/** Text mode (and the undo banner): pending items first, then the last action, within ACTION_UNDO_WINDOW_MS. Voice walks the undo stack. */
export async function undoLastAction(ctx: AgentContext, args: Record<string, unknown> = {}): Promise<ToolResult> {
  if (ctx.mode === 'voice') return undoFromStack(ctx, args);
  // lastAction and the pending items are written through, so the live document is the only source of truth
  // (an action recorded by a still-running turn is visible here).
  const live = await getSession(ctx.uid, ctx.session.id).catch(() => null);
  if (!live) return fail("Couldn't check what can be undone — nothing was changed. Try again.");
  const pendingFirst = await undoPending(ctx, live, [], stringArg(args, 'undo_id'));
  if (pendingFirst) {
    const { endTurn: _e, spoken: _s, ...rest } = pendingFirst;
    void _e;
    void _s;
    return rest;
  }
  const last = live.lastAction;
  // Nothing to undo is an answer, not an error.
  if (!last) return { content: 'Nothing to undo: there is no recent action.' };
  if (last.undoUntil < Date.now()) {
    return { content: `Nothing to undo: the undo window for "${last.label}" closed at ${clockOf(ctx, last.undoUntil)}. It stays as it is.` };
  }
  try {
    await reverse(ctx, last);
  } catch (e) {
    return fail(`Could not undo "${last.label}": ${errorText(e)}.`);
  }
  await persistLastAction(ctx, null).catch((e) => console.error('[agent/undo] lastAction clear failed', e));
  ctx.emit({ type: 'undone', label: last.label, kind: last.kind, threadIds: last.threadIds });
  ctx.log({ kind: 'undo', label: `Undid: ${last.label}`, threadId: last.threadIds[0] });
  // Say which of the two undoable things this was: a send may still be on its way out.
  const pending = live.pendingSend;
  const stillSending = sendIsPending(pending) ? ` The email to ${pending.to.join(', ')} is still going out — say "undo send" to stop it.` : '';
  return { content: `Undone: ${last.label}.${stillSending}` };
}

const EMPTY_SCHEMA: JSONSchema = { type: 'object', properties: {}, required: [] };

export const archiveEmailTool: AgentTool = {
  name: 'archive_email',
  description: 'Archive the open email (remove from inbox). Safe to repeat: if it is already archived the result says so and nothing changes.',
  input_schema: { type: 'object', properties: { ...MORE_PROPERTY }, required: [] },
  statusLabel: 'Archiving…',
  execute: async (ctx, args) => runSimple(ctx, 'archive', args),
};

export const moveToInboxTool: AgentTool = {
  name: 'move_to_inbox',
  description: 'Move an archived email back to the inbox (unarchive). Safe to repeat.',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Moving to inbox…',
  execute: async (ctx, args) => runSimple(ctx, 'move_to_inbox', args),
};

export const starEmailTool: AgentTool = {
  name: 'star_email',
  description: 'Star / flag the open email as important.',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Starring…',
  execute: async (ctx, args) => runSimple(ctx, 'star', args),
};

export const unstarEmailTool: AgentTool = {
  name: 'unstar_email',
  description: 'Remove the star from the open email.',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Unstarring…',
  execute: async (ctx, args) => runSimple(ctx, 'unstar', args),
};

export const markReadTool: AgentTool = {
  name: 'mark_read',
  description: 'Mark the email read (internal; mail_act mark_read).',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Marking it read…',
  internal: true,
  execute: async (ctx, args) => runSimple(ctx, 'mark_read', args),
};

export const markUnreadTool: AgentTool = {
  name: 'mark_unread',
  description: 'Mark the email unread (internal; mail_act mark_unread).',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Marking it unread…',
  internal: true,
  execute: async (ctx, args) => runSimple(ctx, 'mark_unread', args),
};

export const undoLastActionTool: AgentTool = {
  name: 'undo_last_action',
  description: `Reverse the most recent archive / star / snooze / move / batch. Voice: the last ${UNDO_STACK_MAX} actions of the past ${spokenDuration(UNDO_STACK_MAX_AGE_MS)} can be undone one after the other, newest first, and while a send is pending a bare "undo" means undo_send. Text: within ${spokenDuration(ACTION_UNDO_WINDOW_MS)}; a bare "undo" means the NEWER of that action and a pending send (undo_send). "Undo the archive" means this tool. If there is nothing to undo the result says so.`,
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Undoing…',
  execute: async (ctx, args) => undoLastAction(ctx, args),
};
