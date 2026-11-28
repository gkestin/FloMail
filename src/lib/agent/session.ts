/**
 * AgentSession persistence at users/{uid}/agentSessions/{sessionId} (admin SDK).
 *
 * Session ids: `thread:{threadId}` | `compose:{uuid}` | `voice:{uuid}`.
 *
 * Conversation memory (docs/VOICE-V3.md §6.6) is `receipts` + the open
 * `segment`. The segment's messages are stored as ONE JSON string
 * (`segment.messagesJson`): what is stored must be byte-identical to what was
 * sent to the model (prompt-cache prefix), and a Firestore map neither keeps
 * key order nor accepts nested arrays or `undefined`. Sessions written before
 * voice v3 carry a `history` array; it is migrated into the segment on load.
 */
import 'server-only';
import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/server/firebase-admin';
import { draftForStorage } from './draft-storage';
import { emptySegment, migrateHistory } from './memory';
import type { AgentMode, AgentSession, HistoryMessage, RecentTurn, SegmentMessage, SessionFocus, SessionReceipt, SessionSegment } from './types';

/** Receipts kept in the document (the prompt shows at most 80; the session log has everything). */
export const STORED_RECEIPTS_CAP = 300;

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
    receipts: [],
    segment: emptySegment(defaultFocus(sessionId).threadId, now),
    history: [],
  };
}

interface StoredSegment extends Omit<SessionSegment, 'messages'> {
  messagesJson?: string;
}

function parseMessages(json: unknown): SegmentMessage[] {
  if (typeof json !== 'string' || !json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as SegmentMessage[]) : [];
  } catch {
    console.error('[agent/session] segment.messagesJson is not valid JSON; starting a fresh segment');
    return [];
  }
}

/** Document → memory. A v2 `history` (no segment yet) becomes the open segment of the stored focus thread. */
export function loadSegment(stored: unknown, history: HistoryMessage[], focusThreadId: string | undefined, now: number): SessionSegment {
  if (stored && typeof stored === 'object') {
    const { messagesJson, ...rest } = stored as StoredSegment;
    return { ...rest, openedAt: typeof rest.openedAt === 'number' ? rest.openedAt : now, messages: parseMessages(messagesJson) };
  }
  if (!history.length) return emptySegment(focusThreadId, now);
  return { threadId: focusThreadId, openedAt: history[0].at || now, messages: migrateHistory(history) };
}

/** Memory → document. */
export function storeSegment(segment: SessionSegment): StoredSegment {
  const { messages, ...rest } = segment;
  return { ...rest, messagesJson: JSON.stringify(messages) };
}

function coerceSession(uid: string, sessionId: string, data: Record<string, unknown>): AgentSession {
  const base = newSession(uid, sessionId, (data.mode as AgentMode) || 'text');
  const merged = { ...base, ...data } as AgentSession;
  merged.id = sessionId;
  merged.uid = uid;
  merged.ledger = Array.isArray(merged.ledger) ? merged.ledger : [];
  merged.receipts = Array.isArray(data.receipts) ? (data.receipts as SessionReceipt[]) : [];
  merged.focus = { ...base.focus, ...(merged.focus || {}) };
  if (!Array.isArray(merged.focus.queue)) merged.focus.queue = [];
  const history = Array.isArray(data.history) ? (data.history as HistoryMessage[]) : [];
  merged.segment = loadSegment(data.segment, history, merged.focus.threadId, base.createdAt);
  merged.history = [];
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
const WRITE_THROUGH_FIELDS: ReadonlySet<keyof AgentSession> = new Set(['pendingSend', 'lastAction', 'undoStack', 'pendingUnsubscribes', 'pendingUnsubscribeDueAt', 'unsubscribeOutcomes', 'pendingUnsubscribe']);

/** The document form: memory fields serialised; an incognito session keeps no conversation at all. */
function storable(session: AgentSession): Record<string, unknown> {
  const { history: _legacy, segment, receipts, ...rest } = forStorage(session);
  void _legacy;
  const now = Date.now();
  return {
    ...rest,
    receipts: session.incognito ? [] : receipts.slice(-STORED_RECEIPTS_CAP),
    segment: storeSegment(session.incognito ? emptySegment(session.focus.threadId, now) : segment),
    updatedAt: now,
  };
}

/** First write of a brand-new session document. */
export async function createSessionDoc(session: AgentSession): Promise<void> {
  await sessionRef(session.uid, session.id).set(stripUndefined(storable(session)));
}

/** The update that writes `session` over an existing document (write-through fields untouched, unset fields deleted). */
function updateFor(session: AgentSession): Record<string, unknown> {
  const doc: Record<string, unknown> = { ...stripUndefined(storable(session)) };
  const update: Record<string, unknown> = {};
  const keys = new Set<string>([...Object.keys(doc), 'draft', 'incognito', 'pendingContext', 'noticesShown', 'lastOffer', 'readCursor', 'pendingBatch', 'history']);
  for (const key of keys) {
    if (WRITE_THROUGH_FIELDS.has(key as keyof AgentSession)) continue;
    update[key] = key in doc ? doc[key] : FieldValue.delete();
  }
  return update;
}

/**
 * End-of-request save, as ONE transaction: read the live document, let
 * `merge` decide what to store given what is there now, write it.
 *
 * `pendingSend` and `lastAction` are never written here: they are written
 * through the moment they change (armSend / recordAction / undo / commit), so
 * an Undo or a commit that lands mid-turn cannot be overwritten by this
 * request's stale memory. Optional fields unset in memory and the migrated v2
 * `history` are deleted; map fields (focus, segment) are replaced whole.
 *
 * `merge` may run more than once (Firestore retries a contended transaction):
 * it must build its result from its inputs and not mutate anything outside.
 * `rev` is bumped only when `bumpRev` says the conversation changed, so a
 * later save can tell that another request wrote a turn in between.
 */
export async function saveSessionMerged(
  uid: string,
  sessionId: string,
  merge: (fresh: AgentSession | null) => AgentSession,
  bumpRev: boolean,
): Promise<AgentSession> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const fresh = snap.exists ? coerceSession(uid, sessionId, snap.data() as Record<string, unknown>) : null;
    const next = merge(fresh);
    next.rev = (fresh?.rev ?? 0) + (bumpRev ? 1 : 0);
    if (snap.exists) tx.update(ref, updateFor(next));
    else tx.set(ref, stripUndefined(storable(next))); // deleted meanwhile → recreate
    return next;
  });
}

export const MAX_RECENT_TURNS = 5;

/**
 * Transaction: claim a turn id for execution. If the session already knows the
 * id (this is a re-sent request) nothing is written and the known entry comes
 * back — the caller answers instead of running the turn a second time.
 */
export async function claimTurn(uid: string, sessionId: string, turnId: string, now: number = Date.now()): Promise<{ claimed: true; turns: RecentTurn[] } | { claimed: false; turn: RecentTurn }> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const known = ((snap.get('recentTurns') as RecentTurn[] | undefined) || []).filter((t) => t && typeof t.turnId === 'string');
    const existing = known.find((t) => t.turnId === turnId);
    if (existing) return { claimed: false as const, turn: existing };
    const turns: RecentTurn[] = [...known.slice(-(MAX_RECENT_TURNS - 1)), { turnId, at: now, status: 'running' }];
    tx.update(ref, { recentTurns: turns });
    return { claimed: true as const, turns };
  });
}

/** Saves a session as it is in memory (no reconciliation). */
export async function saveSession(session: AgentSession): Promise<void> {
  await saveSessionMerged(session.uid, session.id, () => ({ ...session }), false);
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

