/**
 * Nightly person index (docs/VOICE-TOOLS.md §13.13): refreshes users/{uid}/agentIndex/people
 * from To/Cc of up to 500 sent messages when it is older than a day. Users get their first
 * index from the ~100-message top-up when a voice session opens (agent/people.ts topUpPeople);
 * this job keeps it fresh. Two users per run keeps it well inside the cron budget.
 *
 * Firestore: a collection-group query on `agentIndex.updatedAt` (single-field index with
 * collection-group scope, like pendingSend.commitAt).
 */
import 'server-only';
import { adminDb } from '@/lib/server/firebase-admin';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { restMailBackend, type MailBackend } from '@/lib/agent/mail-backend';
import { harvestPeople } from '@/lib/agent/people';

const STALE_MS = 24 * 3_600_000;
const USERS_PER_RUN = 2;

export interface PeopleIndexJobContext {
  now: Date;
  log: (m: string) => void;
  /** Tests: the backend and the address of a user. */
  backendFor?: (uid: string) => Promise<Pick<MailBackend, 'search' | 'messageHeaders'>>;
  userEmailOf?: (uid: string) => Promise<string>;
}

async function emailOf(uid: string): Promise<string> {
  const snap = await adminDb().doc(`users/${uid}`).get();
  return (snap.exists ? (snap.data()?.email as string | undefined) : undefined) || '';
}

export async function runPeopleIndexJob(ctx: PeopleIndexJobContext): Promise<{ scanned: number; harvested: number; errors: string[] }> {
  const out = { scanned: 0, harvested: 0, errors: [] as string[] };
  const due = await adminDb().collectionGroup('agentIndex').where('updatedAt', '<', ctx.now.getTime() - STALE_MS).limit(USERS_PER_RUN).get();
  for (const d of due.docs) {
    const m = d.ref.path.match(/^users\/([^/]+)\/agentIndex\/people$/);
    if (!m) continue;
    out.scanned += 1;
    try {
      const uid = m[1];
      const mail = ctx.backendFor ? await ctx.backendFor(uid) : restMailBackend(await getAccessTokenForUser(uid));
      const userEmail = ctx.userEmailOf ? await ctx.userEmailOf(uid) : await emailOf(uid);
      await harvestPeople(uid, mail as MailBackend, userEmail);
      out.harvested += 1;
    } catch (e) {
      out.errors.push(`${d.ref.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}
