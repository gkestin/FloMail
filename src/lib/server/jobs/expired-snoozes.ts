/**
 * Cron job: wake expired snoozes (server-side, works with the browser closed).
 *
 * Every run:
 *   1. collectionGroup('snoozedEmails') where snoozeUntil <= now, limit 200
 *      (needs the COLLECTION_GROUP-scoped single-field index on `snoozeUntil`,
 *      see firestore.indexes.json / docs/runbook/cron.md).
 *   2. Group the due records by user; mint one Gmail token per user with
 *      getAccessTokenForUser. ReauthRequiredError → skip that user's records
 *      (they stay due and are retried once the user signs in again).
 *   3. For each record: Gmail label change (remove FloMail/Snoozed, add INBOX +
 *      FloMail/Unsnoozed), then delete the record and write
 *      users/{uid}/recentlyUnsnoozed/{threadId} so the "Unsnoozed" badge shows.
 *   4. On a Gmail failure the record stays and `attempts` is bumped; after
 *      MAX_UNSNOOZE_ATTEMPTS the record is dead-lettered: `snoozeUntil` is
 *      pushed one day out (it leaves the due window instead of occupying the
 *      200-row batch forever — no composite index needed), `attempts` resets
 *      and `deadLetter` is set. It is retried daily; the user can still
 *      unsnooze it by hand. Reported as `exhausted`.
 *
 * Idempotent against the client's own fallback check in FloMailApp: Gmail
 * label modifications are idempotent and the Firestore writes are set/delete.
 */
import 'server-only';
import { Timestamp, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { adminDb } from '../firebase-admin';
import { getAccessTokenForUser, ReauthRequiredError } from '../google-tokens';
import {
  MAX_UNSNOOZE_ATTEMPTS,
  SNOOZED_COLLECTION,
  completeUnsnooze,
  deferExhaustedSnooze,
  parseSnoozeRecordPath,
  recordUnsnoozeFailure,
} from '../snooze';
import { unsnoozeThread } from '@/lib/gmail';
import type { JobContext } from './index';

/** Max records per run; the route has a 60 s budget. */
export const EXPIRED_SNOOZE_BATCH = 200;
/** Users processed concurrently (each user's threads run sequentially). */
const USER_CONCURRENCY = 4;

export interface ExpiredSnoozesResult extends Record<string, unknown> {
  scanned: number;
  unsnoozed: number;
  failed: number;
  exhausted: number;
  usersReauthRequired: number;
  usersTokenError: number;
  skippedBadPath: number;
  /** First few failures, as "uid/threadId: message". */
  errors: string[];
}

interface DueRecord {
  uid: string;
  threadId: string;
  attempts: number;
  subject: string;
}

function toDueRecord(doc: QueryDocumentSnapshot): DueRecord | null {
  const parsed = parseSnoozeRecordPath(doc);
  if (!parsed) return null;
  const attemptsRaw = doc.get('attempts');
  return {
    uid: parsed.uid,
    threadId: parsed.threadId,
    attempts: typeof attemptsRaw === 'number' ? attemptsRaw : 0,
    subject: typeof doc.get('subject') === 'string' ? (doc.get('subject') as string) : '',
  };
}

async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export async function runExpiredSnoozesJob(ctx: JobContext): Promise<ExpiredSnoozesResult> {
  const { now, log } = ctx;
  const result: ExpiredSnoozesResult = {
    scanned: 0,
    unsnoozed: 0,
    failed: 0,
    exhausted: 0,
    usersReauthRequired: 0,
    usersTokenError: 0,
    skippedBadPath: 0,
    errors: [],
  };

  const snapshot = await adminDb()
    .collectionGroup(SNOOZED_COLLECTION)
    .where('snoozeUntil', '<=', Timestamp.fromDate(now))
    .limit(EXPIRED_SNOOZE_BATCH)
    .get();
  result.scanned = snapshot.size;
  if (snapshot.empty) return result;

  // Group by user so each token is minted once.
  const byUser = new Map<string, DueRecord[]>();
  const exhaustedIds: string[] = [];
  for (const doc of snapshot.docs) {
    const rec = toDueRecord(doc);
    if (!rec) {
      result.skippedBadPath++;
      continue;
    }
    if (rec.attempts >= MAX_UNSNOOZE_ATTEMPTS) {
      result.exhausted++;
      exhaustedIds.push(`${rec.uid}/${rec.threadId}`);
      continue;
    }
    const list = byUser.get(rec.uid) ?? [];
    list.push(rec);
    byUser.set(rec.uid, list);
  }
  if (exhaustedIds.length > 0) {
    log(`dead-lettering ${exhaustedIds.length} record(s) after ${MAX_UNSNOOZE_ATTEMPTS} failed attempts (retry in a day): ${exhaustedIds.join(', ')}`);
    await Promise.all(
      exhaustedIds.map(async (key) => {
        const [uid, threadId] = key.split('/');
        await deferExhaustedSnooze(uid, threadId, now).catch((e) => log(`dead-letter failed for ${key}: ${e instanceof Error ? e.message : String(e)}`));
      }),
    );
  }

  const noteError = (key: string, e: unknown) => {
    const message = e instanceof Error ? e.message : String(e);
    if (result.errors.length < 10) result.errors.push(`${key}: ${message}`);
  };

  await mapWithConcurrency([...byUser.entries()], USER_CONCURRENCY, async ([uid, records]) => {
    let accessToken: string;
    try {
      accessToken = await getAccessTokenForUser(uid);
    } catch (e) {
      if (e instanceof ReauthRequiredError || (e as { name?: string })?.name === 'ReauthRequiredError') {
        result.usersReauthRequired++;
        log(`user ${uid}: reauth required, skipping ${records.length} due snooze(s)`);
      } else {
        result.usersTokenError++;
        result.failed += records.length;
        noteError(`${uid}/token`, e);
        log(`user ${uid}: token mint failed (${e instanceof Error ? e.message : String(e)})`);
      }
      return;
    }

    for (const rec of records) {
      try {
        await unsnoozeThread(accessToken, rec.threadId);
        await completeUnsnooze(uid, rec.threadId);
        result.unsnoozed++;
        log(`unsnoozed ${uid}/${rec.threadId}${rec.subject ? ` "${rec.subject}"` : ''}`);
      } catch (e) {
        result.failed++;
        noteError(`${uid}/${rec.threadId}`, e);
        const attempts = await recordUnsnoozeFailure(uid, rec.threadId, e).catch(() => -1);
        log(
          `failed ${uid}/${rec.threadId} (attempt ${attempts === -1 ? '?' : attempts}/${MAX_UNSNOOZE_ATTEMPTS}): ` +
            (e instanceof Error ? e.message : String(e)),
        );
      }
    }
  });

  return result;
}
