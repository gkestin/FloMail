/**
 * "Remind me if no reply" (docs/VOICE-TOOLS.md §5, §13.18, §14.10).
 *
 * users/{uid}/followUps/{threadId}: one reminder per thread (a newer one replaces the
 * older), with its due time, the user's time zone and `since` — the internalDate of the
 * user's sent message. "A reply" = a later message in the thread that is not from the
 * user and not automated. When due without a reply, the thread comes back to the inbox
 * with the FloMail/No reply label (the "No reply yet" chip); with a reply the reminder
 * just goes away. A reminder said while a send is pending rides on the pending send and
 * is written here by the committer after the send succeeds (send-commit.ts).
 */
import { adminDb } from '@/lib/server/firebase-admin';
import { isAutomatedAddress, isBulkMessage } from '@/lib/intelligence/heuristics';
import type { ThreadMeta } from '@/lib/intelligence/gmail-lite';

export const NO_REPLY_LABEL = 'FloMail/No reply';
export const DEFAULT_FOLLOW_UP_DAYS = 3;

export interface FollowUp {
  threadId: string;
  dueAt: number;
  tz?: string;
  /** Epoch ms of the user's sent message: replies are messages after it. */
  since: number;
  /** "Reminder Monday 11 AM if no reply". */
  label: string;
  /** How the other side is said ("Parth"). */
  who?: string;
  subject?: string;
  createdAt: number;
}

export const followUpRef = (uid: string, threadId: string) => adminDb().doc(`users/${uid}/followUps/${threadId}`);

export async function readFollowUp(uid: string, threadId: string): Promise<FollowUp | null> {
  const snap = await followUpRef(uid, threadId).get();
  return snap.exists ? (snap.data() as FollowUp) : null;
}

export async function writeFollowUp(uid: string, f: FollowUp): Promise<void> {
  await followUpRef(uid, f.threadId).set({ ...f });
}

export async function deleteFollowUp(uid: string, threadId: string): Promise<void> {
  await followUpRef(uid, threadId).delete();
}

/** Due time for "in N days" (rounded up to the hour) or an explicit date. */
export function followUpDue(now: number, days?: number, customDate?: string): number {
  if (customDate) {
    const t = Date.parse(customDate);
    if (Number.isFinite(t) && t > now) return t;
  }
  const n = Math.min(Math.max(Math.round(days ?? DEFAULT_FOLLOW_UP_DAYS), 1), 60);
  const at = now + n * 86_400_000;
  return Math.ceil(at / 3_600_000) * 3_600_000;
}

/** "Monday 11 AM", "Friday 6:30 PM" in the user's time zone (§13.18: say the check time). */
export function dueWords(t: number, tz = 'UTC'): { day: string; time: string } {
  const day = new Date(t).toLocaleDateString('en-US', { weekday: 'long', timeZone: tz });
  const time = new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz }).replace(':00', '');
  return { day, time };
}

/** Pure (§14.10): did someone other than the user write in the thread after `since` (automated mail does not count)? */
export function hasReply(thread: Pick<ThreadMeta, 'messages'>, userEmail: string, since: number): boolean {
  return thread.messages.some((m) => m.date > since && m.from.email.toLowerCase() !== userEmail.toLowerCase() && !isAutomatedAddress(m.from.email) && !isBulkMessage(m));
}
