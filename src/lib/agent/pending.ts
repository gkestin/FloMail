/**
 * The session's pending items as one list (docs/VOICE-TOOLS.md §13.2, §14.1): any number
 * of pending unsubscribes (newsletter triage: several in a row), each with its own id, and
 * at most one pending send. Pure — shared by the undo route, the loop and the commit code.
 */
import { sendIsPending, type AgentSession, type PendingSend } from './types';
import type { PendingUnsubscribe } from './tools/unsubscribe';

/** A claim younger than this is a committer at work; older = it died, the item may be claimed again. */
export const CLAIM_STALE_MS = 2 * 60_000;

type PendingFields = Pick<AgentSession, 'pendingUnsubscribes' | 'pendingUnsubscribe'>;

/** The pending unsubscribes, oldest first (the map; a document from before C0.2 kept one in `pendingUnsubscribe`). */
export function pendingUnsubscribesOf(session: Partial<PendingFields> | null | undefined): PendingUnsubscribe[] {
  const map: Record<string, PendingUnsubscribe> = { ...(session?.pendingUnsubscribes || {}) };
  const legacy = session?.pendingUnsubscribe;
  if (legacy?.id && !map[legacy.id]) map[legacy.id] = legacy;
  return Object.values(map)
    .filter((p): p is PendingUnsubscribe => !!p && typeof p.id === 'string' && typeof p.threadId === 'string')
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** A committer holds it right now. */
export function isClaimed(p: { committing?: boolean; committingAt?: number }, now: number = Date.now()): boolean {
  return !!p.committing && now - (p.committingAt || 0) < CLAIM_STALE_MS;
}

export type NewestPending =
  | { kind: 'unsubscribe'; item: PendingUnsubscribe }
  | { kind: 'reminder'; send: PendingSend }
  | { kind: 'send'; send: PendingSend }
  | null;

/**
 * What a bare "undo" takes first (§14.1): the NEWEST pending item that can still be stopped
 * — an unsubscribe, or the send (its reminder before the send itself). An unsubscribe a
 * committer holds is answered ("too late") only when nothing else is pending.
 */
export function newestPending(session: Partial<PendingFields> & Pick<AgentSession, 'pendingSend'>, now: number = Date.now()): NewestPending {
  const all = pendingUnsubscribesOf(session);
  const open = all.filter((p) => !isClaimed(p, now));
  const unsub = open[open.length - 1];
  const send = sendIsPending(session.pendingSend) ? session.pendingSend : undefined;
  if (unsub && (!send || unsub.createdAt > send.createdAt)) return { kind: 'unsubscribe', item: unsub };
  if (send) return send.followUp ? { kind: 'reminder', send } : { kind: 'send', send };
  // Nothing can be stopped any more: the newest one a committer holds is answered truthfully ("too late").
  const held = all[all.length - 1];
  const heldSend = session.pendingSend;
  if (held && (!heldSend || held.createdAt > heldSend.createdAt)) return { kind: 'unsubscribe', item: held };
  return heldSend ? { kind: 'send', send: heldSend } : null;
}
