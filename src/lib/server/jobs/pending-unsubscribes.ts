/**
 * Cron backstop for pending unsubscribes (docs/VOICE-TOOLS.md §13.2, §14.9): commits every
 * item whose commitAt has passed (client commit lost, tab closed, a transient failure to
 * retry) — one by one, by id. Same code as the client's commit (unsubscribe-commit.ts).
 *
 * Firestore: a collection-group query on `pendingUnsubscribeDueAt` (the earliest commitAt
 * of a session's items; single-field index with collection-group scope on agentSessions,
 * firestore.indexes.json), plus `pendingUnsubscribe.commitAt` for documents written before
 * C0.2 (one item in the old single field).
 */
import 'server-only';
import { adminDb } from '@/lib/server/firebase-admin';
import { commitDueUnsubscribes, sessionPathOf, type UnsubscribeCommit, type UnsubscribeCommitOptions } from '@/lib/agent/unsubscribe-commit';

const BATCH_LIMIT = 25;

export async function runPendingUnsubscribesJob(now: number = Date.now(), opts: Omit<UnsubscribeCommitOptions, 'now' | 'force'> = {}): Promise<Record<UnsubscribeCommit['status'] | 'scanned' | 'errors', number>> {
  const out = { scanned: 0, done: 0, gone: 0, not_due: 0, busy: 0, retrying: 0, failed: 0, errors: 0 };
  const group = adminDb().collectionGroup('agentSessions');
  const [due, legacy] = await Promise.all([
    group.where('pendingUnsubscribeDueAt', '<=', now).limit(BATCH_LIMIT).get(),
    group.where('pendingUnsubscribe.commitAt', '<=', now).limit(BATCH_LIMIT).get(),
  ]);
  const paths = [...new Set([...due.docs, ...legacy.docs].map((d) => d.ref.path))];
  for (const p of paths) {
    const at = sessionPathOf(p);
    if (!at) continue;
    out.scanned += 1;
    try {
      for (const r of await commitDueUnsubscribes(at.uid, at.sessionId, { ...opts, now })) out[r.status] += 1;
    } catch (e) {
      out.errors += 1;
      console.error('[cron:pending-unsubscribes]', p, e instanceof Error ? e.message : e);
    }
  }
  return out;
}
