/**
 * Gmail watches expire after ≤ 7 days. Re-register any that expire within the
 * next 2 days. Registered in the cron job list (docs/ARCHITECTURE-V2.md
 * "Background work"); safe to run daily or every cron tick.
 */
import 'server-only';
import { adminDb } from '../firebase-admin';
import { registerWatch } from '../gmail-watch';
import { ReauthRequiredError } from '../google-tokens';

const RENEW_WITHIN_MS = 2 * 24 * 3_600_000;

export interface WatchRenewalResult {
  checked: number;
  renewed: string[];
  skippedReauth: string[];
  failed: { uid: string; error: string }[];
}

export async function runWatchRenewalJob(now: number = Date.now()): Promise<WatchRenewalResult> {
  const cutoff = now + RENEW_WITHIN_MS;
  // Single-field range on a nested field: no composite index required.
  const snap = await adminDb().collection('users').where('gmailWatch.expiration', '<', cutoff).limit(200).get();
  const result: WatchRenewalResult = { checked: snap.size, renewed: [], skippedReauth: [], failed: [] };
  for (const doc of snap.docs) {
    const uid = doc.id;
    try {
      await registerWatch(uid);
      result.renewed.push(uid);
    } catch (e) {
      if (e instanceof ReauthRequiredError) result.skippedReauth.push(uid);
      else result.failed.push({ uid, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (result.renewed.length || result.failed.length) console.log('[watch-renewal]', JSON.stringify(result));
  return result;
}
