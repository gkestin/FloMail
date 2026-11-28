/**
 * Commits a session's pendingUnsubscribe (docs/VOICE-TOOLS.md §13.2, §14.9) — ONE code
 * path for the client (POST /api/agent/commit-pending at commitAt) and the cron backstop
 * (jobs/pending-unsubscribes.ts). Claimed in a transaction (`committing`), so a commit
 * and an "undo" never both win; the guarded one-click POST (server/guarded-fetch.ts);
 * then the field is cleared and a ledger line written. Silent on success
 * (`pending_committed`); a failure is retried by the cron job up to MAX_ATTEMPTS, then
 * given up: the email goes back to the inbox and the failure is shown with Retry.
 */
import 'server-only';
import { FieldValue } from 'firebase-admin/firestore';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { oneClickUnsubscribe } from '@/lib/server/guarded-fetch';
import { restMailBackend, type MailBackend } from './mail-backend';
import { sessionRef } from './session';
import type { PendingUnsubscribe } from './tools/unsubscribe';
import type { LedgerEntry, UIEvent } from './types';

export const MAX_ATTEMPTS = 3;
const RETRY_MS = 15_000;
const CLAIM_STALE_MS = 2 * 60_000;

export type UnsubscribeCommit =
  | { status: 'done'; events: UIEvent[] }
  | { status: 'gone' | 'not_due' | 'busy'; events: UIEvent[] }
  | { status: 'retrying'; events: UIEvent[]; error: string }
  | { status: 'failed'; events: UIEvent[]; error: string; spoken: string };

export interface UnsubscribeCommitOptions {
  now?: number;
  /** The client's commit at commitAt (or later) — not held to the clock. */
  force?: boolean;
  /** Tests: the backend that moves the email back on failure. */
  mail?: MailBackend;
}

type Claim = { kind: 'claimed'; pending: PendingUnsubscribe } | { kind: 'none' } | { kind: 'not_due' } | { kind: 'busy' };

async function claim(uid: string, sessionId: string, opts: UnsubscribeCommitOptions, now: number): Promise<Claim> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const pending = snap.get('pendingUnsubscribe') as PendingUnsubscribe | undefined;
    if (!snap.exists || !pending) return { kind: 'none' as const };
    if (!opts.force && pending.commitAt > now) return { kind: 'not_due' as const };
    if (pending.committing && now - (pending.committingAt || 0) < CLAIM_STALE_MS) return { kind: 'busy' as const };
    tx.update(ref, { 'pendingUnsubscribe.committing': true, 'pendingUnsubscribe.committingAt': now, updatedAt: now });
    return { kind: 'claimed' as const, pending: { ...pending, committing: true, committingAt: now } };
  });
}

function ledger(label: string, threadId: string, now: number): LedgerEntry {
  return { at: now, kind: 'unsubscribe', label, threadId };
}

export async function commitPendingUnsubscribe(uid: string, sessionId: string, opts: UnsubscribeCommitOptions = {}): Promise<UnsubscribeCommit> {
  const now = opts.now ?? Date.now();
  const claimed = await claim(uid, sessionId, opts, now);
  if (claimed.kind === 'none') return { status: 'gone', events: [] };
  if (claimed.kind === 'not_due') return { status: 'not_due', events: [] };
  if (claimed.kind === 'busy') return { status: 'busy', events: [] };
  const pending = claimed.pending;
  const ref = sessionRef(uid, sessionId);
  const result = await oneClickUnsubscribe(pending.url);
  if (result.ok) {
    await ref.update({ pendingUnsubscribe: FieldValue.delete(), ledger: FieldValue.arrayUnion(ledger(`Unsubscribed from ${pending.who}`, pending.threadId, now)), updatedAt: now });
    return { status: 'done', events: [{ type: 'pending_committed', id: pending.id, kind: 'unsubscribe' }] };
  }
  const attempts = (pending.attempts || 0) + 1;
  if (attempts < MAX_ATTEMPTS && !/private address|only https|not allowed|Unsupported|credentials/i.test(result.reason)) {
    // Transient: keep it (undo still works), release the claim, the cron job retries.
    const { committingAt: _at, ...rest } = pending;
    void _at;
    await ref.update({ pendingUnsubscribe: { ...rest, committing: false, attempts, lastError: result.reason, commitAt: now + RETRY_MS }, updatedAt: now });
    return { status: 'retrying', events: [], error: result.reason };
  }
  // Given up: nothing was unsubscribed, so the email is not left archived (§9.12).
  await ref.update({ pendingUnsubscribe: FieldValue.delete(), ledger: FieldValue.arrayUnion(ledger(`Could not unsubscribe from ${pending.who} (${result.reason})`, pending.threadId, now)), updatedAt: now });
  if (pending.archived) {
    const mail = opts.mail ?? restMailBackend(await getAccessTokenForUser(uid));
    await mail.moveToInbox(pending.threadId).catch((e) => console.warn('[unsubscribe-commit] move back failed', e instanceof Error ? e.message : e));
  }
  const spoken = `Couldn't unsubscribe from ${pending.who} — the email is back in your inbox.`;
  return {
    status: 'failed',
    error: result.reason,
    spoken,
    events: [
      { type: 'pending_cancelled', id: pending.id, kind: 'unsubscribe' },
      { type: 'tool_finished', name: 'unsubscribe', label: pending.label, ok: false, summary: result.reason.slice(0, 160), threadId: pending.threadId, callId: pending.id, what: `unsubscribe from ${pending.who}`, retry: { kind: 'unsubscribe', threadId: pending.threadId, retry: true } },
    ],
  };
}

/** Undo: drop it unless a committer holds it. */
export async function cancelPendingUnsubscribeTx(uid: string, sessionId: string, id: string): Promise<'cancelled' | 'gone' | 'committing'> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const pending = snap.get('pendingUnsubscribe') as PendingUnsubscribe | undefined;
    if (!pending || pending.id !== id) return 'gone' as const;
    if (pending.committing && Date.now() - (pending.committingAt || 0) < CLAIM_STALE_MS) return 'committing' as const;
    tx.update(ref, { pendingUnsubscribe: FieldValue.delete(), updatedAt: Date.now() });
    return 'cancelled' as const;
  });
}
