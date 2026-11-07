/**
 * Records an undoable action on the session: sets lastAction (with its undo
 * window), emits the `action` UI event and writes the ledger line.
 */
import { ACTION_UNDO_WINDOW_MS, type AgentContext, type LastAction } from '../types';

export function recordAction(ctx: AgentContext, action: Omit<LastAction, 'at' | 'undoUntil'>): LastAction {
  const now = ctx.now.getTime();
  const last: LastAction = { ...action, at: now, undoUntil: now + ACTION_UNDO_WINDOW_MS };
  ctx.session.lastAction = last;
  ctx.patchSession({ lastAction: last });
  ctx.emit({ type: 'action', action: last.kind, threadIds: last.threadIds, label: last.label, undoUntil: last.undoUntil });
  ctx.log({ kind: last.kind, label: last.label, threadId: last.threadIds[0] });
  return last;
}
