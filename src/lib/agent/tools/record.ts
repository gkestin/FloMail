/**
 * Records an undoable action on the session: sets lastAction (with its undo
 * window), emits the `action` UI event and writes the ledger line.
 *
 * lastAction is WRITTEN THROUGH to Firestore before the event is emitted, so
 * an Undo tap that reaches /api/agent/action while the turn is still running
 * finds it (the turn's end-of-turn save never overwrites it — see loop.ts).
 */
import { replaceSessionFields } from '../session';
import type { Line } from '../speech-policy';
import { ACTION_UNDO_WINDOW_MS, type AgentContext, type LastAction } from '../types';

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

export async function recordAction(ctx: AgentContext, action: Omit<LastAction, 'at' | 'undoUntil'>): Promise<LastAction> {
  // The undo window starts when the action happened, not when the turn started (a slow model step must not eat it).
  const now = Date.now();
  const last: LastAction = { ...action, at: now, undoUntil: now + ACTION_UNDO_WINDOW_MS };
  try {
    await persistLastAction(ctx, last);
  } catch (e) {
    // The action itself already happened; without a persisted lastAction a mid-turn Undo would miss it.
    console.error('[agent/record] lastAction write-through failed', e instanceof Error ? e.message : e);
    ctx.emit({ type: 'notice', text: 'Done, but Undo may not be available for this action.' });
  }
  ctx.emit({ type: 'action', action: last.kind, threadIds: last.threadIds, label: last.label, undoUntil: last.undoUntil });
  ctx.log({ kind: last.kind, label: last.label, threadId: last.threadIds[0] });
  return last;
}
