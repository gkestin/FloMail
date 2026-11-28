/**
 * Commits a pending unsubscribe (docs/VOICE-TOOLS.md §13.2, §14.9) — ONE code path for the
 * client (POST /api/agent/commit-pending with the item's id, at its commitAt) and the cron
 * backstop (jobs/pending-unsubscribes.ts: every item already due). The item is claimed in a
 * transaction (pending-unsubscribes.ts: by id), so a commit and an "undo" never both win; the
 * guarded one-click POST (server/guarded-fetch.ts); then it is settled under the same claim.
 * Silent on success (`pending_committed`); a transient failure waits again with a new commitAt
 * (`pending_action`; undo still works) and is retried up to MAX_ATTEMPTS, then given up: the
 * email goes back to the inbox and the failure is shown with Retry.
 */
import 'server-only';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { oneClickUnsubscribe } from '@/lib/server/guarded-fetch';
import { restMailBackend, type MailBackend } from './mail-backend';
import { claimPendingUnsubscribe, dueIds, settlePendingUnsubscribe } from './pending-unsubscribes';
import { sessionRef } from './session';
import { pendingView } from './tools/unsubscribe';
import type { LedgerEntry, UIEvent } from './types';

export { cancelPendingUnsubscribeTx } from './pending-unsubscribes';

export const MAX_ATTEMPTS = 3;
const RETRY_MS = 15_000;
/** A commit that found another committer at work asks again after this long (its POST times out in 8 s). */
export const BUSY_RETRY_MS = 3_000;

export type UnsubscribeCommit =
  | { status: 'done'; events: UIEvent[] }
  | { status: 'gone'; events: UIEvent[] }
  /** `commitAt`: when to ask again, absolute (server clock) — the client re-arms to it (C0.3). */
  | { status: 'not_due' | 'busy'; events: UIEvent[]; retryAfterMs: number; commitAt: number }
  | { status: 'retrying'; events: UIEvent[]; error: string; retryAfterMs: number; commitAt: number }
  | { status: 'failed'; events: UIEvent[]; error: string; spoken: string };

export interface UnsubscribeCommitOptions {
  now?: number;
  /** The client's commit at commitAt — or at once, when the tab closes — is not held to the clock. */
  force?: boolean;
  /** Tests: the backend that moves the email back on failure. */
  mail?: MailBackend;
}

function ledger(label: string, threadId: string, now: number): LedgerEntry {
  return { at: now, kind: 'unsubscribe', label, threadId };
}

/** Another committer holds it: ask again in BUSY_RETRY_MS. */
function busy(now: number): UnsubscribeCommit {
  return { status: 'busy', events: [], retryAfterMs: BUSY_RETRY_MS, commitAt: now + BUSY_RETRY_MS };
}

/** Commits pending item `id` of the session. Idempotent: a second call is told what became of it. */
export async function commitPendingUnsubscribe(uid: string, sessionId: string, id: string, opts: UnsubscribeCommitOptions = {}): Promise<UnsubscribeCommit> {
  const now = opts.now ?? Date.now();
  const claimed = await claimPendingUnsubscribe(uid, sessionId, id, { force: opts.force, now });
  if (claimed.kind === 'gone') {
    const was = claimed.outcome?.status;
    const events: UIEvent[] = was === 'committed' ? [{ type: 'pending_committed', id, kind: 'unsubscribe' }] : was ? [{ type: 'pending_cancelled', id, kind: 'unsubscribe' }] : [];
    return { status: 'gone', events };
  }
  if (claimed.kind === 'not_due') return { status: 'not_due', events: [], retryAfterMs: claimed.retryAfterMs, commitAt: now + claimed.retryAfterMs };
  if (claimed.kind === 'busy') return busy(now);
  const pending = claimed.pending;
  const claimAt = pending.committingAt as number;
  const result = await oneClickUnsubscribe(pending.url);
  if (result.ok) {
    const settled = await settlePendingUnsubscribe(uid, sessionId, id, claimAt, { status: 'committed', ledger: ledger(`Unsubscribed from ${pending.who}`, pending.threadId, now) }, now);
    if (settled === null) return busy(now); // claim lost (it went stale): the newer committer reports
    return { status: 'done', events: [{ type: 'pending_committed', id, kind: 'unsubscribe' }] };
  }
  const attempts = (pending.attempts || 0) + 1;
  // A refusal for good (the guard: the address, the scheme; the list: 4xx) is not tried again.
  if (attempts < MAX_ATTEMPTS && !result.permanent) {
    // Transient: it waits again (undo still works) with a new commitAt the client is told; the cron job retries.
    const next = await settlePendingUnsubscribe(uid, sessionId, id, claimAt, { status: 'retry', attempts, lastError: result.reason, commitAt: now + RETRY_MS }, now);
    if (!next) return busy(now);
    return { status: 'retrying', events: [{ type: 'pending_action', pending: pendingView(next) }], error: result.reason, retryAfterMs: next.commitAt - now, commitAt: next.commitAt };
  }
  // Given up: nothing was unsubscribed, so the email is not left archived (§9.12).
  const settled = await settlePendingUnsubscribe(uid, sessionId, id, claimAt, { status: 'failed', ledger: ledger(`Could not unsubscribe from ${pending.who} (${result.reason})`, pending.threadId, now) }, now);
  if (settled === null) return busy(now);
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
      { type: 'pending_cancelled', id, kind: 'unsubscribe' },
      { type: 'tool_finished', name: 'unsubscribe', label: pending.label, ok: false, summary: result.reason.slice(0, 160), threadId: pending.threadId, callId: id, what: `unsubscribe from ${pending.who}`, retry: { kind: 'unsubscribe', threadId: pending.threadId, retry: true } },
    ],
  };
}

/**
 * Every item of the session that is due now (the cron job; a commit request without an id,
 * from a client older than C0.2). One result per item, oldest first.
 */
export async function commitDueUnsubscribes(uid: string, sessionId: string, opts: UnsubscribeCommitOptions = {}): Promise<UnsubscribeCommit[]> {
  const now = opts.now ?? Date.now();
  const snap = await sessionRef(uid, sessionId).get();
  const ids = dueIds(snap.exists ? (snap.data() as Record<string, unknown>) : undefined, now);
  const out: UnsubscribeCommit[] = [];
  for (const id of ids) out.push(await commitPendingUnsubscribe(uid, sessionId, id, { ...opts, now, force: false }));
  return out;
}

/** The answer to a request without an id: the due items' events together; nothing due → when the next one is. */
export async function commitDueAsOne(uid: string, sessionId: string, opts: UnsubscribeCommitOptions = {}): Promise<UnsubscribeCommit> {
  const now = opts.now ?? Date.now();
  const results = await commitDueUnsubscribes(uid, sessionId, { ...opts, now });
  if (!results.length) {
    const snap = await sessionRef(uid, sessionId).get();
    const next = snap.exists ? (snap.get('pendingUnsubscribeDueAt') as number | undefined) : undefined;
    return typeof next === 'number' ? { status: 'not_due', events: [], retryAfterMs: Math.max(0, next - now), commitAt: next } : { status: 'gone', events: [] };
  }
  const events = results.flatMap((r) => r.events);
  const failed = results.find((r) => r.status === 'failed');
  if (failed) return { ...failed, events };
  const first = results.find((r) => r.status === 'done') ?? results[0];
  return { ...first, events } as UnsubscribeCommit;
}

/** users/{uid}/agentSessions/{sessionId} → its parts (the cron job's collection-group hits). */
export function sessionPathOf(path: string): { uid: string; sessionId: string } | null {
  const m = path.match(/^users\/([^/]+)\/agentSessions\/([^/]+)$/);
  return m ? { uid: m[1], sessionId: m[2] } : null;
}

