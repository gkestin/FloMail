/**
 * Immediate, undoable actions on the focus thread: archive, move_to_inbox,
 * star, unstar, and undo_last_action (which also reverses snooze/unsnooze —
 * see snooze.ts for their undo handlers).
 */
import { archiveThread, moveToInbox, starThread, unstarThread } from '@/lib/gmail';
import { undoBatch } from '@/lib/intelligence/batch';
import type { EmailThread } from '@/types';
import type { AgentContext, AgentTool, JSONSchema, LastAction, ToolResult, UndoableActionKind } from '../types';
import { describeThread, errorText, fail, isToolResult, ok, requireFocusThread } from './helpers';
import { advanceAfterRemoval } from './focus';
import { persistLastAction, recordAction } from './record';
import { getSession } from '../session';
import { undoSnooze, undoUnsnooze } from './snooze';

interface SimpleAction {
  kind: UndoableActionKind;
  verb: string;
  requiresLabel?: string;
  forbidsLabel?: string;
  run: (token: string, threadId: string) => Promise<void>;
  stateIfFailed: string;
}

const SIMPLE_ACTIONS: Record<'archive' | 'move_to_inbox' | 'star' | 'unstar', SimpleAction> = {
  archive: { kind: 'archive', verb: 'Archived', requiresLabel: 'INBOX', run: archiveThread, stateIfFailed: 'still in your inbox' },
  move_to_inbox: { kind: 'move_to_inbox', verb: 'Moved to inbox', forbidsLabel: 'INBOX', run: moveToInbox, stateIfFailed: 'still archived' },
  star: { kind: 'star', verb: 'Starred', forbidsLabel: 'STARRED', run: starThread, stateIfFailed: 'still not starred' },
  unstar: { kind: 'unstar', verb: 'Unstarred', requiresLabel: 'STARRED', run: unstarThread, stateIfFailed: 'still starred' },
};

function labelPrecondition(action: SimpleAction, thread: EmailThread): string | null {
  const labels = thread.labels || [];
  if (action.requiresLabel && !labels.includes(action.requiresLabel)) {
    return `This email is not in ${action.requiresLabel === 'INBOX' ? 'the inbox' : 'that state'} — nothing to do.`;
  }
  if (action.forbidsLabel && labels.includes(action.forbidsLabel)) {
    return action.forbidsLabel === 'INBOX' ? 'This email is already in the inbox.' : 'This email is already starred.';
  }
  return null;
}

async function runSimple(ctx: AgentContext, key: keyof typeof SIMPLE_ACTIONS): Promise<ToolResult> {
  const action = SIMPLE_ACTIONS[key];
  const thread = await requireFocusThread(ctx);
  if (isToolResult(thread)) return thread;
  const precondition = labelPrecondition(action, thread);
  if (precondition) return fail(precondition);
  try {
    await action.run(ctx.accessToken, thread.id);
  } catch (e) {
    return fail(`Could not ${key.replace(/_/g, ' ')}: ${errorText(e)}. The email is ${action.stateIfFailed}.`);
  }
  await recordAction(ctx, { kind: action.kind, threadIds: [thread.id], label: `${action.verb} ${describeThread(thread)}` });
  const { hint, moved } = leavesCurrentList(ctx, key) ? await advanceAfterRemoval(ctx, [thread.id]) : { hint: '', moved: false };
  return ok(`${action.verb} ${describeThread(thread)}. Undoable for five seconds.${hint}`, moved && ctx.mode === 'text');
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
  if (!last) return fail('There is no recent action to undo.');
  if (last.undoUntil < ctx.now.getTime()) return fail(`The undo window for "${last.label}" has closed.`);
  try {
    await reverse(ctx, last);
  } catch (e) {
    return fail(`Could not undo "${last.label}": ${errorText(e)}.`);
  }
  await persistLastAction(ctx, null).catch((e) => console.error('[agent/undo] lastAction clear failed', e));
  ctx.emit({ type: 'undone', label: last.label });
  ctx.log({ kind: 'undo', label: `Undid: ${last.label}`, threadId: last.threadIds[0] });
  return ok(`Undone: ${last.label}.`);
}

const EMPTY_SCHEMA: JSONSchema = { type: 'object', properties: {}, required: [] };

export const archiveEmailTool: AgentTool = {
  name: 'archive_email',
  description: 'Archive the open email (remove from inbox). Only works when it is in the inbox; if it is already archived, say so instead.',
  input_schema: { type: 'object', properties: { reason: { type: 'string', description: 'Optional short reason (for the ledger).' } }, required: [] },
  statusLabel: 'Archiving…',
  execute: async (ctx) => runSimple(ctx, 'archive'),
};

export const moveToInboxTool: AgentTool = {
  name: 'move_to_inbox',
  description: 'Move an archived email back to the inbox (unarchive). Only when it is not in the inbox.',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Moving to inbox…',
  execute: async (ctx) => runSimple(ctx, 'move_to_inbox'),
};

export const starEmailTool: AgentTool = {
  name: 'star_email',
  description: 'Star / flag the open email as important.',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Starring…',
  execute: async (ctx) => runSimple(ctx, 'star'),
};

export const unstarEmailTool: AgentTool = {
  name: 'unstar_email',
  description: 'Remove the star from the open email.',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Unstarring…',
  execute: async (ctx) => runSimple(ctx, 'unstar'),
};

export const undoLastActionTool: AgentTool = {
  name: 'undo_last_action',
  description: 'Reverse the most recent archive / star / snooze / move / batch while its five-second undo window is open. Use when the user says undo (and there is no pending send).',
  input_schema: EMPTY_SCHEMA,
  statusLabel: 'Undoing…',
  execute: async (ctx) => undoLastAction(ctx),
};
