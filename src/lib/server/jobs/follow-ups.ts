/**
 * Due follow-up reminders (docs/VOICE-TOOLS.md §13.18, §14.10): for each
 * users/{uid}/followUps/{threadId} whose dueAt has passed — a reply since the user's
 * message (not from the user, not automated) ends it quietly; no reply brings the thread
 * back to the inbox with the FloMail/No reply label (the "No reply yet" chip). The
 * reminder is deleted either way.
 *
 * Firestore: a collection-group query on `followUps.dueAt`.
 */
import 'server-only';
import { adminDb } from '@/lib/server/firebase-admin';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { getOrCreateLabel } from '@/lib/gmail';
import { hasReply, NO_REPLY_LABEL, type FollowUp } from '@/lib/agent/follow-ups';
import { restMailBackend, type MailBackend } from '@/lib/agent/mail-backend';

const BATCH_LIMIT = 25;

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

export async function runFollowUpsJob(now: number = Date.now(), opts: FollowUpsJobOptions = {}): Promise<{ scanned: number; replied: number; resurfaced: number; errors: string[] }> {
  const out = { scanned: 0, replied: 0, resurfaced: 0, errors: [] as string[] };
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
      await d.ref.delete();
    } catch (e) {
      out.errors.push(`${d.ref.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}
