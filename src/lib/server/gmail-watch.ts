/**
 * Gmail push notifications (users.watch → Pub/Sub → POST /api/gmail/push).
 *
 * registerWatch(uid)        : (re)start the watch and store users/{uid}.gmailWatch.
 * handlePushNotification()  : history.list since the stored historyId, write
 *                             users/{uid}/events/{messageId} for new inbound
 *                             INBOX mail, invalidate the brief, and nudge any
 *                             voice session active in the last 10 minutes.
 *
 * See docs/runbook/intelligence.md for the Pub/Sub topic/subscription setup.
 */
import 'server-only';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebase-admin';
import { getAccessTokenForUser, ReauthRequiredError } from './google-tokens';
import { invalidateBrief } from '@/lib/intelligence/brief';
import { fetchMessageMeta, GmailHttpError, gmailPost, pacedMap } from '@/lib/intelligence/gmail-lite';
import { displayName, isAutomatedAddress, sameEmail } from '@/lib/intelligence/heuristics';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_EVENTS_PER_PUSH = 10;
const VOICE_SESSION_WINDOW_MS = 10 * 60_000;

export interface GmailWatchRecord {
  historyId: string;
  /** Epoch ms when Gmail stops sending notifications (≤ 7 days after registration). */
  expiration: number;
  topic: string;
  registeredAt: number;
}

export interface NewMailEvent {
  type: 'new_mail';
  threadId: string;
  messageId: string;
  from: string;
  fromEmail: string;
  subject: string;
  snippet: string;
  at: number;
}

export function topicName(): string {
  const project = process.env.GCP_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const topic = process.env.GMAIL_PUBSUB_TOPIC || 'gmail-push';
  if (!project) throw new Error('GCP_PROJECT is not configured');
  return `projects/${project}/topics/${topic}`;
}

export async function registerWatch(uid: string): Promise<GmailWatchRecord> {
  const accessToken = await getAccessTokenForUser(uid);
  const res = await gmailPost<{ historyId: string; expiration: string }>(accessToken, 'watch', {
    topicName: topicName(),
    labelIds: ['INBOX'],
    labelFilterBehavior: 'INCLUDE',
  });
  const record: GmailWatchRecord = {
    historyId: String(res.historyId),
    expiration: Number(res.expiration),
    topic: topicName(),
    registeredAt: Date.now(),
  };
  await adminDb().doc(`users/${uid}`).set({ gmailWatch: record }, { merge: true });
  return record;
}

export async function stopWatch(uid: string): Promise<void> {
  const accessToken = await getAccessTokenForUser(uid);
  await fetch(`${GMAIL_API_BASE}/stop`, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` } }).catch(() => undefined);
  await adminDb().doc(`users/${uid}`).set({ gmailWatch: FieldValue.delete() }, { merge: true });
}

interface HistoryResponse {
  history?: {
    id: string;
    messagesAdded?: { message: { id: string; threadId: string; labelIds?: string[] } }[];
  }[];
  nextPageToken?: string;
  historyId?: string;
}

async function listHistory(accessToken: string, startHistoryId: string): Promise<{ added: { id: string; threadId: string; labelIds: string[] }[]; historyId?: string }> {
  const added: { id: string; threadId: string; labelIds: string[] }[] = [];
  let pageToken: string | undefined;
  let latest: string | undefined;
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ startHistoryId, historyTypes: 'messageAdded', labelId: 'INBOX', maxResults: '100' });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await fetch(`${GMAIL_API_BASE}/history?${params}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new GmailHttpError(res.status, `history.list failed: ${res.status}`);
    const data = (await res.json()) as HistoryResponse;
    for (const h of data.history || []) {
      for (const m of h.messagesAdded || []) added.push({ id: m.message.id, threadId: m.message.threadId, labelIds: m.message.labelIds || [] });
    }
    latest = data.historyId || latest;
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return { added, historyId: latest };
}

async function findUidByEmail(email: string): Promise<string | null> {
  const snap = await adminDb().collection('users').where('email', '==', email).limit(1).get();
  if (!snap.empty) return snap.docs[0].id;
  const lower = email.toLowerCase();
  if (lower !== email) {
    const retry = await adminDb().collection('users').where('email', '==', lower).limit(1).get();
    if (!retry.empty) return retry.docs[0].id;
  }
  return null;
}

/** Append a short note to pendingContext of voice sessions active in the last 10 minutes. */
async function nudgeVoiceSessions(uid: string, note: string): Promise<void> {
  const since = Date.now() - VOICE_SESSION_WINDOW_MS;
  const snap = await adminDb().collection(`users/${uid}/agentSessions`).where('updatedAt', '>', since).get();
  const batch = adminDb().batch();
  let n = 0;
  for (const d of snap.docs) {
    if (d.get('mode') !== 'voice') continue;
    batch.set(d.ref, { pendingContext: FieldValue.arrayUnion(note) }, { merge: true });
    n++;
  }
  if (n > 0) await batch.commit();
}

const inflight = new Map<string, Promise<void>>();

export interface PushResult {
  uid: string | null;
  newEvents: number;
  reset?: boolean;
}

/**
 * Process one Pub/Sub notification. Idempotent: events are keyed by message id
 * and the stored historyId only moves forward. Concurrent pushes for the same
 * user are serialised in-process.
 */
export async function handlePushNotification(payload: { emailAddress: string; historyId: string | number }): Promise<PushResult> {
  const uid = await findUidByEmail(payload.emailAddress);
  if (!uid) {
    console.warn('[gmail-watch] push for unknown address', payload.emailAddress);
    return { uid: null, newEvents: 0 };
  }
  const prev = inflight.get(uid) ?? Promise.resolve();
  let resolveDone: () => void = () => undefined;
  const mine = new Promise<void>((r) => (resolveDone = r));
  const chain = prev.then(() => mine);
  inflight.set(uid, chain);
  try {
    await prev;
    return await processForUser(uid, payload.emailAddress, String(payload.historyId));
  } finally {
    resolveDone();
    if (inflight.get(uid) === chain) inflight.delete(uid);
  }
}

async function processForUser(uid: string, emailAddress: string, notifiedHistoryId: string): Promise<PushResult> {
  const userRef = adminDb().doc(`users/${uid}`);
  const snap = await userRef.get();
  const watch = snap.get('gmailWatch') as GmailWatchRecord | undefined;
  const stored = watch?.historyId;

  if (!stored) {
    await userRef.set({ gmailWatch: { ...(watch || {}), historyId: notifiedHistoryId } }, { merge: true });
    return { uid, newEvents: 0, reset: true };
  }
  if (BigInt(notifiedHistoryId) <= BigInt(stored)) return { uid, newEvents: 0 };

  let accessToken: string;
  try {
    accessToken = await getAccessTokenForUser(uid);
  } catch (e) {
    if (e instanceof ReauthRequiredError) {
      console.warn('[gmail-watch] reauth required for', uid);
      return { uid, newEvents: 0 };
    }
    throw e;
  }

  let added: { id: string; threadId: string; labelIds: string[] }[];
  let latest: string | undefined;
  try {
    ({ added, historyId: latest } = await listHistory(accessToken, stored));
  } catch (e) {
    if (e instanceof GmailHttpError && e.status === 404) {
      // History expired (stored id too old). Resync from the notified id; we lose the gap but recover.
      await userRef.set({ gmailWatch: { ...watch, historyId: notifiedHistoryId } }, { merge: true });
      await invalidateBrief(uid);
      return { uid, newEvents: 0, reset: true };
    }
    throw e;
  }

  // Unique inbound INBOX messages (ignore our own sent mail, drafts and chats).
  const seen = new Set<string>();
  const candidates = added.filter((m) => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    if (!m.labelIds.includes('INBOX')) return false;
    if (m.labelIds.includes('SENT') || m.labelIds.includes('DRAFT') || m.labelIds.includes('CHAT')) return false;
    return true;
  });

  let newEvents = 0;
  if (candidates.length > 0) {
    const metas = await pacedMap(candidates.slice(0, MAX_EVENTS_PER_PUSH).map((m) => m.id), (id) => fetchMessageMeta(accessToken, id), { batchSize: 5, delayMs: 150 });
    const batch = adminDb().batch();
    const notes: string[] = [];
    for (const m of metas) {
      if (sameEmail(m.from.email, emailAddress)) continue;
      const ev: NewMailEvent = {
        type: 'new_mail',
        threadId: m.threadId,
        messageId: m.id,
        from: displayName(m.from),
        fromEmail: m.from.email,
        subject: m.subject || '(no subject)',
        snippet: m.snippet.slice(0, 160),
        at: Date.now(),
      };
      batch.set(adminDb().doc(`users/${uid}/events/${m.id}`), ev, { merge: true });
      newEvents++;
      if (!isAutomatedAddress(m.from.email)) notes.push(`New mail from ${ev.from} about "${ev.subject}" (thread ${ev.threadId}).`);
    }
    if (newEvents > 0) {
      await batch.commit();
      await invalidateBrief(uid);
      if (notes.length > 0) {
        await nudgeVoiceSessions(uid, notes.slice(0, 3).join(' ')).catch((e: unknown) => console.warn('[gmail-watch] voice nudge failed', e));
      }
    }
  }

  const next = latest && BigInt(latest) > BigInt(notifiedHistoryId) ? latest : notifiedHistoryId;
  await userRef.set({ gmailWatch: { ...watch, historyId: next } }, { merge: true });
  return { uid, newEvents };
}
