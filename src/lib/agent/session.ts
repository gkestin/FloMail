/**
 * AgentSession persistence at users/{uid}/agentSessions/{sessionId} (admin SDK).
 *
 * Session ids: `thread:{threadId}` | `compose:{uuid}` | `voice:{uuid}`.
 * History is capped to the last 40 messages (oldest dropped first, never
 * splitting a tool-call pair). Events go to the `events` subcollection with an
 * `at` timestamp and a monotonically increasing `seq`; events older than 2 h
 * are cleaned up lazily.
 */
import 'server-only';
import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/server/firebase-admin';
import { draftForStorage } from './draft-storage';
import type { AgentMode, AgentSession, HistoryMessage, SessionFocus, UIEvent } from './types';

export const HISTORY_CAP = 40;
export const EVENT_TTL_MS = 2 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

export type SessionKind = 'thread' | 'compose' | 'voice';

export function sessionKind(sessionId: string): SessionKind {
  if (sessionId.startsWith('thread:')) return 'thread';
  if (sessionId.startsWith('compose:')) return 'compose';
  return 'voice';
}

export function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^(thread|compose|voice):[A-Za-z0-9_.-]{1,128}$/.test(id);
}

export function defaultFocus(sessionId: string): SessionFocus {
  const kind = sessionKind(sessionId);
  return {
    folder: 'inbox',
    threadId: kind === 'thread' ? sessionId.slice('thread:'.length) : undefined,
    queue: [],
    index: -1,
    queueSource: 'folder',
  };
}

export function sessionRef(uid: string, sessionId: string, db: Firestore = adminDb()): DocumentReference {
  return db.doc(`users/${uid}/agentSessions/${sessionId}`);
}

export function newSession(uid: string, sessionId: string, mode: AgentMode): AgentSession {
  const now = Date.now();
  return {
    id: sessionId,
    uid,
    mode,
    createdAt: now,
    updatedAt: now,
    focus: defaultFocus(sessionId),
    ledger: [],
    history: [],
  };
}

function coerceSession(uid: string, sessionId: string, data: Record<string, unknown>): AgentSession {
  const base = newSession(uid, sessionId, (data.mode as AgentMode) || 'text');
  const merged = { ...base, ...data } as AgentSession;
  merged.id = sessionId;
  merged.uid = uid;
  merged.ledger = Array.isArray(merged.ledger) ? merged.ledger : [];
  merged.history = Array.isArray(merged.history) ? merged.history : [];
  merged.focus = { ...base.focus, ...(merged.focus || {}) };
  if (!Array.isArray(merged.focus.queue)) merged.focus.queue = [];
  return merged;
}

export async function getSession(uid: string, sessionId: string): Promise<AgentSession | null> {
  const snap = await sessionRef(uid, sessionId).get();
  if (!snap.exists) return null;
  return coerceSession(uid, sessionId, snap.data() as Record<string, unknown>);
}

/** Loads the session, creating it when missing. */
export async function loadOrCreateSession(uid: string, sessionId: string, mode: AgentMode): Promise<AgentSession> {
  const existing = await getSession(uid, sessionId);
  if (existing) {
    if (existing.mode !== mode) existing.mode = mode;
    return existing;
  }
  const fresh = newSession(uid, sessionId, mode);
  await createSessionDoc(fresh);
  return fresh;
}

/** Drops the oldest messages beyond the cap without orphaning tool results. */
export function capHistory(history: HistoryMessage[], cap: number = HISTORY_CAP): HistoryMessage[] {
  if (history.length <= cap) return history;
  let trimmed = history.slice(history.length - cap);
  // Never start with a tool result or an assistant turn — the model needs the user turn first.
  while (trimmed.length && trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
  return trimmed;
}

/** Firestore rejects `undefined`; a JSON round-trip strips it. */
export function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Attachment bytes never go into the document (1 MiB cap); the Gmail draft holds them. */
function forStorage<T extends Partial<AgentSession>>(value: T): T {
  if (!value.draft) return value;
  return { ...value, draft: draftForStorage(value.draft) };
}

/** Fields that are written through the moment they change; an end-of-turn save never touches them. */
const WRITE_THROUGH_FIELDS: ReadonlySet<keyof AgentSession> = new Set(['pendingSend', 'lastAction']);

function storable(session: AgentSession): AgentSession {
  return forStorage({
    ...session,
    history: session.incognito ? [] : capHistory(session.history),
    updatedAt: Date.now(),
  });
}

/** First write of a brand-new session document. */
export async function createSessionDoc(session: AgentSession): Promise<void> {
  await sessionRef(session.uid, session.id).set(stripUndefined(storable(session)));
}

/**
 * Saves a loaded session. `pendingSend` and `lastAction` are left untouched:
 * they are written through at the moment they change (armSend / recordAction
 * / cancelSend / commit) so an Undo or a commit that lands mid-turn can never
 * be overwritten by this turn's stale memory. Other optional fields that are
 * unset in memory (draft, incognito, …) are deleted from the document; map
 * fields (focus) are replaced whole, not deep-merged.
 */
export async function saveSession(session: AgentSession): Promise<void> {
  const doc: Record<string, unknown> = { ...stripUndefined(storable(session)) };
  const update: Record<string, unknown> = {};
  const keys = new Set<string>([...Object.keys(doc), 'draft', 'incognito', 'pendingContext', 'noticesShown']);
  for (const key of keys) {
    if (WRITE_THROUGH_FIELDS.has(key as keyof AgentSession)) continue;
    update[key] = key in doc ? doc[key] : FieldValue.delete();
  }
  const ref = sessionRef(session.uid, session.id);
  try {
    await ref.update(update);
  } catch (e) {
    if ((e as { code?: number }).code !== 5) throw e; // 5 = NOT_FOUND: deleted meanwhile → recreate
    await ref.set(stripUndefined(storable(session)));
  }
}

export async function patchSessionDoc(uid: string, sessionId: string, patch: Partial<AgentSession>): Promise<void> {
  await sessionRef(uid, sessionId).set(stripUndefined(forStorage({ ...patch, updatedAt: Date.now() })), { merge: true });
}

/**
 * Replaces whole top-level fields (a map value given to update() is replaced,
 * not deep-merged) and deletes the ones set to `null`. The doc must exist.
 */
export async function replaceSessionFields(
  uid: string,
  sessionId: string,
  fields: Partial<Record<keyof AgentSession, unknown>>,
): Promise<void> {
  const update: Record<string, unknown> = { updatedAt: Date.now() };
  for (const [k, v] of Object.entries(forStorage(fields as Partial<AgentSession>))) {
    if (v === undefined) continue;
    update[k] = v === null ? FieldValue.delete() : stripUndefined(v);
  }
  await sessionRef(uid, sessionId).update(update);
}

/** Removes a top-level field (e.g. draft, pendingSend). */
export async function deleteSessionFields(uid: string, sessionId: string, fields: (keyof AgentSession)[]): Promise<void> {
  const update: Record<string, unknown> = { updatedAt: Date.now() };
  for (const f of fields) update[f] = FieldValue.delete();
  await sessionRef(uid, sessionId).update(update);
}

// ---------------------------------------------------------------------------
// Events subcollection
// ---------------------------------------------------------------------------

const lastSeqBySession = new Map<string, number>();
const lastCleanupBySession = new Map<string, number>();

/** Monotonic per process; Date.now()-based so it stays ordered across instances. */
export function nextSeq(key: string, now: number = Date.now()): number {
  const prev = lastSeqBySession.get(key) ?? 0;
  const seq = Math.max(prev + 1, now);
  lastSeqBySession.set(key, seq);
  return seq;
}

export interface StoredEvent {
  event: UIEvent;
  at: number;
  seq: number;
}

export async function appendEvent(uid: string, sessionId: string, event: UIEvent): Promise<void> {
  const key = `${uid}/${sessionId}`;
  const at = Date.now();
  const stored: StoredEvent = { event: stripUndefined(event), at, seq: nextSeq(key, at) };
  await sessionRef(uid, sessionId).collection('events').add(stored);
  void maybeCleanupEvents(uid, sessionId, key, at);
}

export async function appendEvents(uid: string, sessionId: string, events: UIEvent[]): Promise<void> {
  if (!events.length) return;
  const key = `${uid}/${sessionId}`;
  const col = sessionRef(uid, sessionId).collection('events');
  const batch = adminDb().batch();
  const at = Date.now();
  for (const event of events) {
    batch.set(col.doc(), { event: stripUndefined(event), at, seq: nextSeq(key, at) } satisfies StoredEvent);
  }
  await batch.commit();
  void maybeCleanupEvents(uid, sessionId, key, at);
}

async function maybeCleanupEvents(uid: string, sessionId: string, key: string, now: number): Promise<void> {
  const last = lastCleanupBySession.get(key) ?? 0;
  if (now - last < CLEANUP_INTERVAL_MS) return;
  lastCleanupBySession.set(key, now);
  try {
    await cleanupOldEvents(uid, sessionId, now);
  } catch (e) {
    console.warn('[agent/session] event cleanup failed', e);
  }
}

export async function cleanupOldEvents(uid: string, sessionId: string, now: number = Date.now()): Promise<number> {
  const col = sessionRef(uid, sessionId).collection('events');
  const old = await col.where('at', '<', now - EVENT_TTL_MS).limit(200).get();
  if (old.empty) return 0;
  const batch = adminDb().batch();
  old.docs.forEach((d) => batch.delete(d.ref));
  await batch.commit();
  return old.size;
}
