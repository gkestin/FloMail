/**
 * The session's pending unsubscribes as stored (docs/VOICE-TOOLS.md §13.2, §14.9):
 * `pendingUnsubscribes` (by id), `pendingUnsubscribeDueAt` (the earliest commitAt, for the
 * cron job's collection-group query) and `unsubscribeOutcomes` (what became of recent ids, so
 * a late commit or undo is answered truthfully). EVERY write is a transaction that checks
 * the item's id (and, for a committer, its own claim) — arm, claim, settle, cancel — so a
 * commit and an "undo" never both win, two unsubscribes never overwrite each other, and a
 * committer that lost its claim writes nothing. The end-of-turn save never writes these
 * fields (session.ts WRITE_THROUGH_FIELDS).
 */
import { FieldValue, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { CLAIM_STALE_MS, isClaimed, pendingUnsubscribesOf } from './pending';
import { sessionRef, stripUndefined } from './session';
import type { LedgerEntry } from './types';
import type { PendingUnsubscribe } from './tools/unsubscribe';

export { CLAIM_STALE_MS };
/** More than this many waiting at once is refused (a 10 s window each; triage never gets near it). */
export const MAX_PENDING_UNSUBSCRIBES = 12;
const OUTCOME_KEEP_MS = 15 * 60_000;
const MAX_OUTCOMES = 20;

export type UnsubscribeOutcome = { status: 'committed' | 'cancelled' | 'failed'; at: number };

interface Stored {
  map: Record<string, PendingUnsubscribe>;
  outcomes: Record<string, UnsubscribeOutcome>;
  /** A pre-C0.2 single field is there (it moves into the map on this write). */
  legacy: boolean;
}

function storedOf(snap: DocumentSnapshot): Stored {
  const data = (snap.exists ? snap.data() : undefined) as Record<string, unknown> | undefined;
  const map = Object.fromEntries(pendingUnsubscribesOf(data as never).map((p) => [p.id, p]));
  const outcomes = { ...((data?.unsubscribeOutcomes as Record<string, UnsubscribeOutcome> | undefined) || {}) };
  return { map, outcomes, legacy: !!data?.pendingUnsubscribe };
}

/** The whole state back, in the same transaction (the read above is what Firestore checks). */
function write(tx: Transaction, uid: string, sessionId: string, s: Stored, now: number, extra: Record<string, unknown> = {}): void {
  const items = Object.values(s.map);
  const kept = Object.entries(s.outcomes)
    .filter(([, o]) => o && now - o.at < OUTCOME_KEEP_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_OUTCOMES);
  tx.update(sessionRef(uid, sessionId), {
    pendingUnsubscribes: items.length ? stripUndefined(s.map) : FieldValue.delete(),
    pendingUnsubscribeDueAt: items.length ? Math.min(...items.map((p) => p.commitAt)) : FieldValue.delete(),
    unsubscribeOutcomes: kept.length ? Object.fromEntries(kept) : FieldValue.delete(),
    ...(s.legacy ? { pendingUnsubscribe: FieldValue.delete() } : {}),
    updatedAt: now,
    ...extra,
  });
}

function run<T>(uid: string, sessionId: string, fn: (tx: Transaction, s: Stored, exists: boolean) => T): Promise<T> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    return fn(tx, storedOf(snap), snap.exists);
  });
}

/** Adds a pending unsubscribe; refused for a sender already waiting (the same email) or past the cap. */
export function armPendingUnsubscribe(uid: string, sessionId: string, pending: PendingUnsubscribe, now: number = Date.now()): Promise<{ outcome: 'armed' } | { outcome: 'duplicate'; existing: PendingUnsubscribe } | { outcome: 'full' } | { outcome: 'no_session' }> {
  return run(uid, sessionId, (tx, s, exists) => {
    if (!exists) return { outcome: 'no_session' as const };
    const existing = Object.values(s.map).find((p) => p.threadId === pending.threadId || p.id === pending.id);
    if (existing) return { outcome: 'duplicate' as const, existing };
    if (Object.keys(s.map).length >= MAX_PENDING_UNSUBSCRIBES) return { outcome: 'full' as const };
    s.map[pending.id] = pending;
    write(tx, uid, sessionId, s, now);
    return { outcome: 'armed' as const };
  });
}

export type Claim =
  | { kind: 'claimed'; pending: PendingUnsubscribe }
  | { kind: 'gone'; outcome?: UnsubscribeOutcome }
  | { kind: 'not_due'; retryAfterMs: number }
  | { kind: 'busy' };

/** Takes item `id` for its POST unless it is gone, not due (without `force`) or held by another committer. */
export function claimPendingUnsubscribe(uid: string, sessionId: string, id: string, opts: { force?: boolean; now: number }): Promise<Claim> {
  const { now } = opts;
  return run(uid, sessionId, (tx, s): Claim => {
    const pending = s.map[id];
    if (!pending) return { kind: 'gone', ...(s.outcomes[id] ? { outcome: s.outcomes[id] } : {}) };
    if (!opts.force && pending.commitAt > now) return { kind: 'not_due', retryAfterMs: pending.commitAt - now };
    if (isClaimed(pending, now)) return { kind: 'busy' };
    const claimed: PendingUnsubscribe = { ...pending, committing: true, committingAt: now };
    s.map[id] = claimed;
    write(tx, uid, sessionId, s, now);
    return { kind: 'claimed', pending: claimed };
  });
}

/** Ids due now (the cron job; a request without an id). */
export function dueIds(data: Record<string, unknown> | undefined, now: number): string[] {
  return pendingUnsubscribesOf(data as never).filter((p) => p.commitAt <= now).map((p) => p.id);
}

export type Settle =
  | { status: 'committed' | 'failed'; ledger: LedgerEntry }
  | { status: 'retry'; attempts: number; lastError: string; commitAt: number };

/**
 * The committer's result, written only while it still holds ITS claim (committingAt = its
 * claim time): done / given up → the item leaves (its outcome kept); retry → it waits again,
 * unclaimed. Returns the item as it is now (undefined = settled), or null when the claim was lost.
 */
export function settlePendingUnsubscribe(uid: string, sessionId: string, id: string, claimAt: number, settle: Settle, now: number): Promise<PendingUnsubscribe | undefined | null> {
  return run(uid, sessionId, (tx, s) => {
    const pending = s.map[id];
    if (!pending || !pending.committing || pending.committingAt !== claimAt) return null;
    if (settle.status === 'retry') {
      const { committingAt: _at, ...rest } = pending;
      void _at;
      const next: PendingUnsubscribe = { ...rest, committing: false, attempts: settle.attempts, lastError: settle.lastError.slice(0, 300), commitAt: settle.commitAt };
      s.map[id] = next;
      write(tx, uid, sessionId, s, now);
      return next;
    }
    delete s.map[id];
    s.outcomes[id] = { status: settle.status, at: now };
    write(tx, uid, sessionId, s, now, { ledger: FieldValue.arrayUnion(settle.ledger) });
    return undefined;
  });
}

/** Undo: drops item `id` unless a committer holds it; gone = what became of it, when known. */
export function cancelPendingUnsubscribeTx(
  uid: string,
  sessionId: string,
  id: string,
  now: number = Date.now(),
): Promise<{ outcome: 'cancelled'; pending: PendingUnsubscribe } | { outcome: 'committing'; pending: PendingUnsubscribe } | { outcome: 'gone'; was?: UnsubscribeOutcome['status'] }> {
  return run(uid, sessionId, (tx, s) => {
    const pending = s.map[id];
    if (!pending) return { outcome: 'gone' as const, ...(s.outcomes[id] ? { was: s.outcomes[id].status } : {}) };
    if (isClaimed(pending, now)) return { outcome: 'committing' as const, pending };
    delete s.map[id];
    s.outcomes[id] = { status: 'cancelled', at: now };
    write(tx, uid, sessionId, s, now);
    return { outcome: 'cancelled' as const, pending };
  });
}
