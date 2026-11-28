/**
 * Immediate, undoable actions on the focus thread: archive, move_to_inbox,
 * star, unstar, and undo_last_action (which also reverses snooze/unsnooze —
 * see snooze.ts for their undo handlers).
 */
import { archiveThread, moveToInbox, starThread, unstarThread } from '@/lib/gmail';
import { undoBatch } from '@/lib/intelligence/batch';
import type { EmailThread } from '@/types';
import { ACTION_UNDO_WINDOW_MS, sendIsPending, type AgentContext, type AgentTool, type JSONSchema, type LastAction, type ToolResult, type UndoableActionKind } from '../types';
import { actionAck, spokenDuration, undoAck } from '../speech-policy';
import { MORE_PROPERTY, alreadyDone, boolArg, clockOf, describeThread, errorText, fail, isToolResult, ok, requireTargetThread, spokenFirstName, voiceResult } from './helpers';
import { NO_ADVANCE, advanceAfterRemoval, continueInVoice } from './focus';
import { persistLastAction, recordAction, speakAck } from './record';
import { getSession } from '../session';
import { undoSnooze, undoUnsnooze } from './snooze';

interface SimpleAction {
  kind: UndoableActionKind;
  verb: string;
  /** Said when the email is already in the target state (no error, nothing changed). */
  already: string;
  requiresLabel?: string;
  forbidsLabel?: string;
  run: (token: string, threadId: string) => Promise<void>;
  stateIfFailed: string;
}

const SIMPLE_ACTIONS: Record<'archive' | 'move_to_inbox' | 'star' | 'unstar', SimpleAction> = {
  archive: { kind: 'archive', verb: 'Archived', already: 'Already archived', requiresLabel: 'INBOX', run: archiveThread, stateIfFailed: 'still in your inbox' },
  move_to_inbox: { kind: 'move_to_inbox', verb: 'Moved to inbox', already: 'Already in the inbox', forbidsLabel: 'INBOX', run: moveToInbox, stateIfFailed: 'still archived' },
  star: { kind: 'star', verb: 'Starred', already: 'Already starred', forbidsLabel: 'STARRED', run: starThread, stateIfFailed: 'still not starred' },
  unstar: { kind: 'unstar', verb: 'Unstarred', already: 'Not starred', requiresLabel: 'STARRED', run: unstarThread, stateIfFailed: 'still starred' },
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
    await action.run(ctx.accessToken, thread.id);
  } catch (e) {
    return { ...fail(`Could not ${key.replace(/_/g, ' ')}: ${errorText(e)}. The email is ${action.stateIfFailed}.`), retryable: true };
  }
  applyLabelChange(action, thread);
  await recordAction(ctx, { kind: action.kind, threadIds: [thread.id], label: `${action.verb} ${describeThread(thread)}` });
  const inFocus = thread.id === ctx.session.focus.threadId;
  speakAck(ctx, thread.id, actionAck({ kind: action.kind as Exclude<UndoableActionKind, 'batch'>, inFocus, who: spokenFirstName(thread) }, ctx.attention, ctx.voiceStyle));
  const advance = leavesCurrentList(ctx, key) ? await advanceAfterRemoval(ctx, [thread.id]) : NO_ADVANCE;
  const content = `${action.verb} ${describeThread(thread)}. Undoable for ${spokenDuration(ACTION_UNDO_WINDOW_MS)}.${advance.hint}`;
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

const INVERSE: Record<Exclude<UndoableActionKind, 'snooze' | 'unsnooze' | 'batch'>, (token: string, threadId: string) => Promise<void>> = {
  archive: moveToInbox,
  move_to_inbox: archiveThread,
  star: unstarThread,
  unstar: starThread,
};

/**
 * Reverse a batch. confirm_batch (lib/intelligence/tools.ts) stores executeBatch's
 * undoData `{ action, threadIds, snoozeLabelId? }` on lastAction; undoBatch reads
 * exactly that shape. Fall back to lastAction.threadIds when the stored list is empty.
 */
async function reverseBatch(ctx: AgentContext, last: LastAction): Promise<void> {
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

async function reverse(ctx: AgentContext, last: LastAction): Promise<void> {
  if (last.kind === 'snooze') return undoSnooze(ctx, last);
  if (last.kind === 'unsnooze') return undoUnsnooze(ctx, last);
  if (last.kind === 'batch') return reverseBatch(ctx, last);
  const fn = INVERSE[last.kind];
  if (!fn) throw new Error('Nothing to reverse.');
  for (const id of last.threadIds) await fn(ctx.accessToken, id);
}

export async function undoLastAction(ctx: AgentContext): Promise<ToolResult> {
  // lastAction is written through, so the live document is the source of truth
  // (an action recorded by a still-running voice turn is visible here).
  const live = await getSession(ctx.uid, ctx.session.id).catch(() => null);
  const last = live?.lastAction ?? ctx.session.lastAction;
  // Nothing to undo is an answer, not an error.
  if (!last) return voiceResult(ctx, 'Nothing to undo: there is no recent action.', 'Nothing to undo.', false);
  if (last.undoUntil < Date.now()) {
    return voiceResult(ctx, `Nothing to undo: the undo window for "${last.label}" closed at ${clockOf(ctx, last.undoUntil)}. It stays as it is.`, 'Too late to undo that one.', false);
  }
  try {
    await reverse(ctx, last);
  } catch (e) {
    return fail(`Could not undo "${last.label}": ${errorText(e)}.`);
  }
  await persistLastAction(ctx, null).catch((e) => console.error('[agent/undo] lastAction clear failed', e));
  ctx.emit({ type: 'undone', label: last.label, threadIds: last.threadIds });
  ctx.log({ kind: 'undo', label: `Undid: ${last.label}`, threadId: last.threadIds[0] });
  // Say which of the two undoable things this was: a send may still be on its way out.
  const pending = live?.pendingSend;
  const stillSending = sendIsPending(pending) ? ` The email to ${pending.to.join(', ')} is still going out — say "undo send" to stop it.` : '';
  const content = `Undone: ${last.label}.${stillSending}`;
  if (ctx.mode !== 'voice') return { content };
  // The undo's ack: the real verb, about the email that came back; never a re-introduction.
  const back = last.threadIds[0] ? await ctx.getThread(last.threadIds[0]).catch(() => null) : null;
  if (last.threadIds[0]) speakAck(ctx, last.threadIds[0], undoAck({ kind: last.kind, who: spokenFirstName(back), count: last.threadIds.length }, ctx.attention, ctx.voiceStyle));
  return stillSending ? { content, spoken: stillSending.trim(), endTurn: true } : { content, endTurn: true };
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

export const undoLastActionTool: AgentTool = {
  name: 'undo_last_action',
  description: 'Reverse the most recent archive / star / snooze / move / batch while its undo window is open. A bare "undo" means the NEWER of that action and a pending send (undo_send); "undo the archive" means this. If there is nothing to undo the result says so.',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Undoing…',
  execute: async (ctx) => undoLastAction(ctx),
};
