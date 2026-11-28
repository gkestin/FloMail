/**
 * Records an undoable action on the session: sets lastAction (with its undo
 * window), in voice also pushes it on the undo stack, emits the `action` UI
 * event and writes the ledger line.
 *
 * lastAction and the undo stack are WRITTEN THROUGH to Firestore before the
 * event is emitted, so an Undo that reaches the server while the turn is still
 * running finds them (the turn's end-of-turn save never overwrites them — see
 * loop.ts mergeForSave).
 */
import { replaceSessionFields } from '../session';
import type { Line } from '../speech-policy';
import { ACTION_UNDO_WINDOW_MS, UNDO_STACK_MAX, UNDO_STACK_MAX_AGE_MS, type AgentContext, type LastAction, type UndoEntry } from '../types';

/**
 * Voice: the ack of an action — its own `speak {kind:'ack'}` segment about
 * `threadId`, emitted right after the action is recorded (docs/VOICE-UX.md
 * §16.1). '' text with an earcon = sound only. Text mode says nothing here.
 */
export function speakAck(ctx: AgentContext, threadId: string, line: Line): void {
  if (ctx.mode !== 'voice' || !ctx.say) return;
  if (!line.text && !line.earcon) return;
  ctx.say({ text: line.text, kind: 'ack', ref: { threadId }, ...(line.earcon ? { earcon: line.earcon } : {}) });
}

/** Persists lastAction immediately (or clears it with `null`) and mirrors it in memory. */
export async function persistLastAction(ctx: AgentContext, last: LastAction | null): Promise<void> {
  await replaceSessionFields(ctx.uid, ctx.session.id, { lastAction: last });
  ctx.session.lastAction = last ?? undefined;
  ctx.patchSession({ lastAction: last ?? undefined });
}

/** Pure: the stack without entries older than UNDO_STACK_MAX_AGE_MS, at most UNDO_STACK_MAX, newest last. */
export function pruneUndoStack(stack: UndoEntry[] | undefined, now: number): UndoEntry[] {
  return (stack || []).filter((e) => e && now - e.at < UNDO_STACK_MAX_AGE_MS).slice(-UNDO_STACK_MAX);
}

function newUndoId(now: number): string {
  return `u_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Writes the undo stack (and optionally lastAction) through and mirrors them in memory. */
export async function persistUndoState(ctx: AgentContext, fields: { undoStack: UndoEntry[]; lastAction?: LastAction | null }): Promise<void> {
  await replaceSessionFields(ctx.uid, ctx.session.id, fields);
  ctx.session.undoStack = fields.undoStack;
  ctx.patchSession({ undoStack: fields.undoStack });
  if (fields.lastAction !== undefined) {
    ctx.session.lastAction = fields.lastAction ?? undefined;
    ctx.patchSession({ lastAction: fields.lastAction ?? undefined });
  }
}

export async function recordAction(ctx: AgentContext, action: Omit<LastAction, 'at' | 'undoUntil'>): Promise<LastAction> {
  // The undo window starts when the action happened, not when the turn started (a slow model step must not eat it).
  const now = Date.now();
  const last: LastAction = { ...action, at: now, undoUntil: now + ACTION_UNDO_WINDOW_MS };
  // Voice: every reversible action also goes on the undo stack ("undo" walks back through it, newest first).
  const entry: UndoEntry | undefined =
    ctx.mode === 'voice' ? { id: newUndoId(now), kind: last.kind, threadIds: last.threadIds, label: last.label, ...(last.undoData ? { undoData: last.undoData } : {}), at: now, ...(ctx.session.focus.threadId ? { focusFrom: ctx.session.focus.threadId } : {}) } : undefined;
  const undoStack = entry ? [...pruneUndoStack(ctx.session.undoStack, now), entry].slice(-UNDO_STACK_MAX) : undefined;
  try {
    await replaceSessionFields(ctx.uid, ctx.session.id, undoStack ? { lastAction: last, undoStack } : { lastAction: last });
  } catch (e) {
    // The action itself already happened; without a persisted lastAction a mid-turn Undo would miss it.
    console.error('[agent/record] lastAction write-through failed', e instanceof Error ? e.message : e);
    ctx.emit({ type: 'notice', text: 'Done, but Undo may not be available for this action.' });
  }
  ctx.session.lastAction = last;
  ctx.patchSession({ lastAction: last });
  if (undoStack) {
    ctx.session.undoStack = undoStack;
    ctx.patchSession({ undoStack });
  }
  ctx.emit({
    type: 'action',
    action: last.kind,
    threadIds: last.threadIds,
    label: last.label,
    undoUntil: last.undoUntil,
    ...(entry ? { undo: { id: entry.id, expiresAt: entry.at + UNDO_STACK_MAX_AGE_MS } } : {}),
  });
  ctx.log({ kind: last.kind, label: last.label, threadId: last.threadIds[0] });
  return last;
}
