/**
 * Server-side snooze persistence (Firebase Admin SDK).
 *
 * Replaces v1 `src/lib/snooze-server.ts`, which used the *client* Firebase SDK
 * on the server: without an auth context the security rules deny every read
 * and write, so server-side snooze never worked. The admin SDK bypasses rules
 * (see docs/ARCHITECTURE-V2.md → Modules).
 *
 * Record shapes match the client (`src/lib/snooze-persistence.ts`) exactly so
 * the Snoozed folder and the "Unsnoozed" badge keep working whichever side
 * wrote the record:
 *   users/{uid}/snoozedEmails/{threadId}     { threadId, userId, snoozeUntil,
 *                                              snoozedAt, subject, snippet,
 *                                              senderName, attempts?, lastError? }
 *   users/{uid}/recentlyUnsnoozed/{threadId} { threadId, userId, unsnoozedAt }
 *
 * Invariant (claude.md): the Firestore snooze record is written BEFORE the
 * Gmail label is applied and rolled back if the label change fails, so an email
 * can never leave the inbox without a record that brings it back.
 *
 * Used by: /api/snooze (v1 route), the cron job (expired-snoozes.ts) and the v2
 * agent `snooze_email` tool (import `snoozeThreadForUser` / `unsnoozeThreadForUser`).
 */
import 'server-only';
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/server/firebase-admin';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { snoozeThread, unsnoozeThread } from '@/lib/gmail';

export const SNOOZED_COLLECTION = 'snoozedEmails';
export const UNSNOOZED_COLLECTION = 'recentlyUnsnoozed';

/** After this many failed wake attempts in a row the record is dead-lettered (deferred a day). */
export const MAX_UNSNOOZE_ATTEMPTS = 5;
/** How far a dead-lettered record is pushed out before the job looks at it again. */
export const DEAD_LETTER_DEFER_MS = 24 * 60 * 60 * 1000;

export interface SnoozeRecordInfo {
  subject: string;
  snippet: string;
  senderName: string;
}

export interface SnoozeRecord extends SnoozeRecordInfo {
  threadId: string;
  userId: string;
  snoozeUntil: Timestamp;
  snoozedAt: Timestamp;
  attempts?: number;
  lastError?: string;
  lastAttemptAt?: Timestamp;
  /** Set once the record has been dead-lettered at least once (kept for support). */
  deadLetter?: boolean;
  deadLetterCount?: number;
  deadLetteredAt?: Timestamp;
}

export function snoozeRecordRef(uid: string, threadId: string): DocumentReference {
  return adminDb().doc(`users/${uid}/${SNOOZED_COLLECTION}/${threadId}`);
}

export function unsnoozedRecordRef(uid: string, threadId: string): DocumentReference {
  return adminDb().doc(`users/${uid}/${UNSNOOZED_COLLECTION}/${threadId}`);
}

/**
 * Derive `{ uid, threadId }` from a snoozed-email document, whatever query
 * produced it (collection group queries return docs from every user).
 * Returns null for a doc that is not at users/{uid}/snoozedEmails/{threadId}.
 */
export function parseSnoozeRecordPath(snap: DocumentSnapshot): { uid: string; threadId: string } | null {
  const segments = snap.ref.path.split('/');
  if (segments.length !== 4 || segments[0] !== 'users' || segments[2] !== SNOOZED_COLLECTION) return null;
  return { uid: segments[1], threadId: segments[3] };
}

/** Step 1 of a snooze: the tracking record (always before the label). */
export async function writeSnoozeRecord(
  uid: string,
  threadId: string,
  snoozeUntil: Date,
  info: SnoozeRecordInfo,
): Promise<void> {
  await snoozeRecordRef(uid, threadId).set({
    threadId,
    userId: uid,
    snoozeUntil: Timestamp.fromDate(snoozeUntil),
    snoozedAt: FieldValue.serverTimestamp(),
    subject: info.subject,
    snippet: info.snippet,
    senderName: info.senderName,
  });
}

export async function getSnoozeRecord(uid: string, threadId: string): Promise<SnoozeRecord | null> {
  const snap = await snoozeRecordRef(uid, threadId).get();
  return snap.exists ? (snap.data() as SnoozeRecord) : null;
}

export async function deleteSnoozeRecord(uid: string, threadId: string): Promise<void> {
  await snoozeRecordRef(uid, threadId).delete();
}

/** Write the "recently unsnoozed" marker that drives the orange "Unsnoozed" badge (24 h). */
export async function markUnsnoozed(uid: string, threadId: string): Promise<void> {
  await unsnoozedRecordRef(uid, threadId).set({
    threadId,
    userId: uid,
    unsnoozedAt: FieldValue.serverTimestamp(),
  });
}

/** After the Gmail label change succeeded: drop the record and mark it unsnoozed, atomically. */
export async function completeUnsnooze(uid: string, threadId: string): Promise<void> {
  const batch = adminDb().batch();
  batch.delete(snoozeRecordRef(uid, threadId));
  batch.set(unsnoozedRecordRef(uid, threadId), {
    threadId,
    userId: uid,
    unsnoozedAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
}

/**
 * After a failed wake: bump `attempts` so the cron job can stop retrying a
 * record that will never succeed (thread deleted in Gmail, label removed by
 * hand, ...). Returns the new attempt count.
 */
export async function recordUnsnoozeFailure(uid: string, threadId: string, error: unknown): Promise<number> {
  const message = error instanceof Error ? error.message : String(error);
  const ref = snoozeRecordRef(uid, threadId);
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return 0;
    const attempts = ((snap.get('attempts') as number | undefined) ?? 0) + 1;
    tx.set(
      ref,
      { attempts, lastError: message.slice(0, 500), lastAttemptAt: FieldValue.serverTimestamp() },
      { merge: true },
    );
    return attempts;
  });
}

/**
 * Dead-letter an exhausted record WITHOUT a composite index: push `snoozeUntil`
 * a day out (so it leaves the `snoozeUntil <= now` window and stops occupying
 * the 200-row batch), reset `attempts`, and mark it. The thread stays in the
 * Snoozed folder with a truthful "until" time and gets retried daily; the user
 * can still unsnooze it by hand at any time.
 */
export async function deferExhaustedSnooze(uid: string, threadId: string, now: Date): Promise<void> {
  const ref = snoozeRecordRef(uid, threadId);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const count = ((snap.get('deadLetterCount') as number | undefined) ?? 0) + 1;
    tx.set(
      ref,
      {
        snoozeUntil: Timestamp.fromMillis(now.getTime() + DEAD_LETTER_DEFER_MS),
        attempts: 0,
        deadLetter: true,
        deadLetterCount: count,
        deadLetteredAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
}

export interface SnoozeThreadParams {
  uid: string;
  threadId: string;
  snoozeUntil: Date;
  info: SnoozeRecordInfo;
  /** Gmail access token; minted with getAccessTokenForUser(uid) when omitted. */
  accessToken?: string;
}

/**
 * Snooze with the v1 invariant: record first, then the Gmail label
 * (remove INBOX, add FloMail/Snoozed), rolling the record back if the label
 * change throws. Rejects wake-up times in the past.
 */
export async function snoozeThreadForUser(params: SnoozeThreadParams): Promise<void> {
  const { uid, threadId, snoozeUntil, info } = params;
  if (Number.isNaN(snoozeUntil.getTime()) || snoozeUntil.getTime() <= Date.now()) {
    throw new Error('snoozeUntil must be a valid time in the future');
  }
  const accessToken = params.accessToken ?? (await getAccessTokenForUser(uid));

  // 1) Tracking record first: the wake job reads it, so it must exist before
  //    the email leaves the inbox.
  await writeSnoozeRecord(uid, threadId, snoozeUntil, info);

  // 2) Then the label change. On failure roll the record back so we never
  //    leave an orphan for an email that is still in the inbox.
  try {
    await snoozeThread(accessToken, threadId);
  } catch (e) {
    await deleteSnoozeRecord(uid, threadId).catch(() => undefined);
    throw e;
  }
}

export interface UnsnoozeThreadParams {
  uid: string;
  threadId: string;
  accessToken?: string;
}

/**
 * Unsnooze now (manual or expired): Gmail label change (add INBOX +
 * FloMail/Unsnoozed, remove FloMail/Snoozed), then delete the record and mark
 * the thread recently-unsnoozed. If the label change fails the record stays so
 * the wake job retries.
 */
export async function unsnoozeThreadForUser(params: UnsnoozeThreadParams): Promise<void> {
  const { uid, threadId } = params;
  const accessToken = params.accessToken ?? (await getAccessTokenForUser(uid));
  await unsnoozeThread(accessToken, threadId);
  await completeUnsnooze(uid, threadId);
}
