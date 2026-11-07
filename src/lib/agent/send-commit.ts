/**
 * Undo-send commit path shared by the client (`POST /api/agent/commit-send`),
 * the cron sweeper (jobs/pending-sends.ts) and SPA unload beacons.
 *
 * Invariant (from v1): the Gmail draft is never deleted up front. Commit sends
 * it with drafts.send (atomic send + delete). A 404 means it was already sent
 * (duplicate commit) and counts as success. On any other failure the draft is
 * put back on screen and the user is told exactly where things stand.
 */
import 'server-only';
import { sendGmailDraft } from '@/lib/gmail';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { appendEvent, deleteSessionFields, getSession, patchSessionDoc } from './session';
import type { AgentSession, LedgerEntry, PendingSend, UIEvent } from './types';

export type CommitOutcome =
  | { status: 'sent'; pending: PendingSend }
  | { status: 'already_gone'; pending: PendingSend }
  | { status: 'none' }
  | { status: 'not_due'; commitAt: number }
  | { status: 'failed'; pending: PendingSend; error: string };

export interface CommitOptions {
  /** Commit even if commitAt is in the future (client "send now" after the countdown). */
  force?: boolean;
  /** Where to also deliver the UI events (events subcollection is always written). */
  emit?: (event: UIEvent) => void;
}

function ledgerEntry(pending: PendingSend): LedgerEntry {
  return {
    at: Date.now(),
    kind: 'send',
    label: `Sent email to ${pending.to.join(', ')} re '${pending.subject}'`,
    threadId: pending.threadId,
  };
}

async function publish(uid: string, sessionId: string, event: UIEvent, opts: CommitOptions): Promise<void> {
  opts.emit?.(event);
  await appendEvent(uid, sessionId, event);
}

async function markSent(session: AgentSession, pending: PendingSend, opts: CommitOptions): Promise<void> {
  const ledger = [...session.ledger, ledgerEntry(pending)];
  await patchSessionDoc(session.uid, session.id, { ledger });
  await deleteSessionFields(session.uid, session.id, ['pendingSend', 'draft']);
  await publish(session.uid, session.id, { type: 'send_committed', draftId: pending.draftId, to: pending.to }, opts);
  await publish(session.uid, session.id, { type: 'draft_cleared', reason: 'sent' }, opts);
}

async function markFailed(session: AgentSession, pending: PendingSend, error: string, opts: CommitOptions): Promise<void> {
  await deleteSessionFields(session.uid, session.id, ['pendingSend']);
  await publish(session.uid, session.id, { type: 'send_cancelled', draftId: pending.draftId }, opts);
  if (session.draft) await publish(session.uid, session.id, { type: 'draft', draft: session.draft }, opts);
  await publish(
    session.uid,
    session.id,
    { type: 'error', text: `Couldn't send to ${pending.to.join(', ')} — it is still saved as a draft. (${error})` },
    opts,
  );
}

/** Commits a session's pendingSend now. Safe to call twice. */
export async function commitPendingSend(uid: string, sessionId: string, opts: CommitOptions = {}): Promise<CommitOutcome> {
  const session = await getSession(uid, sessionId);
  const pending = session?.pendingSend;
  if (!session || !pending) return { status: 'none' };
  if (!opts.force && pending.commitAt > Date.now()) return { status: 'not_due', commitAt: pending.commitAt };

  let accessToken: string;
  try {
    accessToken = await getAccessTokenForUser(uid);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await markFailed(session, pending, error, opts);
    return { status: 'failed', pending, error };
  }

  try {
    const result = await sendGmailDraft(accessToken, pending.draftId);
    await markSent(session, pending, opts);
    return { status: result.status, pending };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[agent/send-commit] failed', uid, sessionId, error);
    await markFailed(session, pending, error, opts);
    return { status: 'failed', pending, error };
  }
}
