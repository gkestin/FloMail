/**
 * Cron backstop for undo-send: commits every agent session's pendingSend whose
 * commitAt has passed (client commit failed, tab closed, beacon lost…).
 *
 * Registered by the cron workstream in the jobs list (not here).
 *
 * Firestore: this is a collection-group query on `pendingSend.commitAt`, which
 * needs a single-field index with collection-group scope on that field
 * (Firestore console → Indexes → Single field → add exemption for
 * `agentSessions` / `pendingSend.commitAt`, or follow the link in the first error).
 */
import 'server-only';
import { adminDb } from '@/lib/server/firebase-admin';
import { commitPendingSend, type CommitOutcome } from '@/lib/agent/send-commit';

export interface PendingSendsJobResult {
  scanned: number;
  sent: number;
  alreadyGone: number;
  failed: number;
  skipped: number;
  errors: string[];
}

const BATCH_LIMIT = 50;

function uidFromPath(path: string): string | null {
  const m = path.match(/^users\/([^/]+)\/agentSessions\/([^/]+)$/);
  return m ? m[1] : null;
}

function tally(result: PendingSendsJobResult, outcome: CommitOutcome): void {
  if (outcome.status === 'sent') result.sent += 1;
  else if (outcome.status === 'already_gone') result.alreadyGone += 1;
  else if (outcome.status === 'failed') result.failed += 1;
  else result.skipped += 1;
}

export async function runPendingSendsJob(now: number = Date.now()): Promise<PendingSendsJobResult> {
  const result: PendingSendsJobResult = { scanned: 0, sent: 0, alreadyGone: 0, failed: 0, skipped: 0, errors: [] };
  const due = await adminDb().collectionGroup('agentSessions').where('pendingSend.commitAt', '<=', now).limit(BATCH_LIMIT).get();
  for (const doc of due.docs) {
    result.scanned += 1;
    const uid = uidFromPath(doc.ref.path);
    if (!uid) {
      result.skipped += 1;
      continue;
    }
    try {
      tally(result, await commitPendingSend(uid, doc.id));
    } catch (e) {
      result.failed += 1;
      result.errors.push(`${doc.ref.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return result;
}
