/**
 * Cron backstop for pending unsubscribes (docs/VOICE-TOOLS.md §13.2, §14.9): commits every
 * session's pendingUnsubscribe whose commitAt has passed (client commit lost, tab closed,
 * a transient failure to retry). Same code as the client's commit (unsubscribe-commit.ts).
 *
 * Firestore: a collection-group query on `pendingUnsubscribe.commitAt` (single-field
 * index with collection-group scope on agentSessions, like pendingSend.commitAt).
 */
import 'server-only';
import { adminDb } from '@/lib/server/firebase-admin';
import { commitPendingUnsubscribe, type UnsubscribeCommit, type UnsubscribeCommitOptions } from '@/lib/agent/unsubscribe-commit';

const BATCH_LIMIT = 25;

export async function runPendingUnsubscribesJob(now: number = Date.now(), opts: Omit<UnsubscribeCommitOptions, 'now'> = {}): Promise<Record<UnsubscribeCommit['status'] | 'scanned' | 'errors', number>> {
  const out = { scanned: 0, done: 0, gone: 0, not_due: 0, busy: 0, retrying: 0, failed: 0, errors: 0 };
  const due = await adminDb().collectionGroup('agentSessions').where('pendingUnsubscribe.commitAt', '<=', now).limit(BATCH_LIMIT).get();
  for (const doc of due.docs) {
    const m = doc.ref.path.match(/^users\/([^/]+)\/agentSessions\/([^/]+)$/);
    if (!m) continue;
    out.scanned += 1;
    try {
      const r = await commitPendingUnsubscribe(m[1], m[2], { ...opts, now });
      out[r.status] += 1;
    } catch (e) {
      out.errors += 1;
      console.error('[cron:pending-unsubscribes]', doc.ref.path, e instanceof Error ? e.message : e);
    }
  }
  return out;
}
