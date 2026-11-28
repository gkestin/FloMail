/**
 * Due follow-up reminders (docs/VOICE-TOOLS.md §13.18, §14.10): for each
 * users/{uid}/followUps/{threadId} whose dueAt has passed — a reply since the user's
 * message (not from the user, not automated) ends it quietly; no reply brings the thread
 * back to the inbox with the FloMail/No reply label (the "No reply yet" chip). The
 * reminder is deleted either way — also when the thread is gone (404) or after
 * MAX_ATTEMPTS failed runs; a transient failure tries again RETRY_MS later. Every delete /
 * bump is a transaction on the record the run read: a newer reminder set meanwhile survives.
 *
 * Firestore: a collection-group query on `followUps.dueAt`.
 */
import 'server-only';
import type { DocumentReference } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/server/firebase-admin';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { getOrCreateLabel } from '@/lib/gmail';
import { hasReply, NO_REPLY_LABEL, type FollowUp } from '@/lib/agent/follow-ups';
import { restMailBackend, type MailBackend } from '@/lib/agent/mail-backend';

const BATCH_LIMIT = 25;
const MAX_ATTEMPTS = 5;
const RETRY_MS = 15 * 60_000;

export interface FollowUpsJobOptions {
  /** Tests: the backend, the user's address and the no-reply label id. */
  backendFor?: (uid: string) => Promise<Pick<MailBackend, 'threadHeaders' | 'modify'>>;
  userEmailOf?: (uid: string) => Promise<string>;
  noReplyLabelOf?: (uid: string) => Promise<string>;
}

async function emailOf(uid: string): Promise<string> {
  const snap = await adminDb().doc(`users/${uid}`).get();
  return (snap.exists ? (snap.data()?.email as string | undefined) : undefined) || '';
}

export async function runFollowUpsJob(now: number = Date.now(), opts: FollowUpsJobOptions = {}): Promise<{ scanned: number; replied: number; resurfaced: number; dropped: number; superseded: number; errors: string[] }> {
  const out = { scanned: 0, replied: 0, resurfaced: 0, dropped: 0, superseded: 0, errors: [] as string[] };
  const due = await adminDb().collectionGroup('followUps').where('dueAt', '<=', now).limit(BATCH_LIMIT).get();
  for (const d of due.docs) {
    const m = d.ref.path.match(/^users\/([^/]+)\/followUps\/([^/]+)$/);
    if (!m) continue;
    out.scanned += 1;
    const [, uid, threadId] = m;
    try {
      const f = d.data() as FollowUp;
      const token = opts.backendFor ? '' : await getAccessTokenForUser(uid);
      const mail = opts.backendFor ? await opts.backendFor(uid) : restMailBackend(token);
      const userEmail = opts.userEmailOf ? await opts.userEmailOf(uid) : await emailOf(uid);
      const [thread] = await mail.threadHeaders([threadId]);
      if (thread && hasReply(thread, userEmail, f.since)) out.replied += 1;
      else {
        const labelId = opts.noReplyLabelOf ? await opts.noReplyLabelOf(uid) : await getOrCreateLabel(token, NO_REPLY_LABEL);
        await mail.modify(threadId, { add: ['INBOX', labelId] });
        out.resurfaced += 1;
      }
      if (!(await settle(d.ref, f, null))) out.superseded += 1;
    } catch (e) {
      const status = (e as { status?: number })?.status;
      const read = d.data() as FollowUp & { attempts?: number };
      const attempts = (read.attempts || 0) + 1;
      if (status === 404 || status === 410 || attempts >= MAX_ATTEMPTS) {
        // The thread is gone (deleted, or never coming back): the reminder is dropped, not retried every run (minor 8).
        if (await settle(d.ref, read, null).catch(() => false)) {
          out.dropped += 1;
          console.warn('[cron:follow-ups] dropped', d.ref.path, status ?? `after ${attempts} attempts`);
        } else out.superseded += 1;
      } else {
        // A blip: later, not on every run (it would hold a batch slot).
        await settle(d.ref, read, { attempts, dueAt: now + RETRY_MS }).catch(() => false);
        out.errors.push(`${d.ref.path}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return out;
}

/**
 * Deletes (null) or updates the reminder only if it is STILL the one this run read (same
 * createdAt and dueAt), in a transaction: a newer "remind me" set for the thread while the run
 * was looking at Gmail survives. False when it was replaced (or is gone).
 */
async function settle(ref: DocumentReference, read: Pick<FollowUp, 'createdAt' | 'dueAt'>, update: Record<string, unknown> | null): Promise<boolean> {
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = snap.exists ? (snap.data() as FollowUp) : null;
    if (!now || now.createdAt !== read.createdAt || now.dueAt !== read.dueAt) return false;
    if (update) tx.update(ref, update);
    else tx.delete(ref);
    return true;
  });
}
