/**
 * Immutable session log at users/{uid}/agentSessions/{id}/log/{autoId}:
 * the verbatim transcript of every closed thread segment, in chunks of
 * `{ at, threadId, text }`. Written once at compaction (memory.ts rollSegment),
 * never edited; `recall_session` searches it on demand. Owner-readable, no
 * client writes (firestore.rules).
 */
import 'server-only';
import { adminDb } from '@/lib/server/firebase-admin';
import { chunkText, type ClosedPart } from './memory';
import { sessionRef } from './session';

export interface LogChunk {
  at: number;
  threadId?: string;
  text: string;
  /** Order of the chunk inside one closed part. */
  seq: number;
}

export const MAX_LOG_CHUNKS_LOADED = 200;
/** Chunks older than this are deleted (lazily, when the session writes new ones). */
export const LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** A session keeps at most this many chunks; the oldest go first. */
export const MAX_LOG_CHUNKS_PER_SESSION = 1500;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRUNE_BATCH = 200;
const lastPruneBySession = new Map<string, number>();

/** Pure: the chunks a closed part contributes to the log. */
export function logChunksFor(part: ClosedPart): LogChunk[] {
  if (!part.logText.trim()) return [];
  return chunkText(part.logText).map((text, seq) => (part.threadId ? { at: part.at, threadId: part.threadId, text, seq } : { at: part.at, text, seq }));
}

export async function appendSessionLog(uid: string, sessionId: string, parts: ClosedPart[]): Promise<void> {
  const chunks = parts.flatMap(logChunksFor);
  if (!chunks.length) return;
  const col = sessionRef(uid, sessionId).collection('log');
  const batch = adminDb().batch();
  for (const chunk of chunks) batch.set(col.doc(), chunk);
  await batch.commit();
  void pruneSessionLog(uid, sessionId).catch((e) => console.warn('[agent/session-log] prune failed', e instanceof Error ? e.message : e));
}

/**
 * Keeps the log bounded: drops chunks older than 30 days and whatever exceeds
 * the per-session cap (oldest first), at most 200 documents per pass and at
 * most one pass per session every ten minutes. Returns how many were deleted.
 */
export async function pruneSessionLog(uid: string, sessionId: string, now: number = Date.now(), force = false): Promise<number> {
  const key = `${uid}/${sessionId}`;
  if (!force && now - (lastPruneBySession.get(key) ?? 0) < PRUNE_INTERVAL_MS) return 0;
  lastPruneBySession.set(key, now);
  const col = sessionRef(uid, sessionId).collection('log');
  const [expired, overflow] = await Promise.all([
    col.where('at', '<', now - LOG_RETENTION_MS).limit(PRUNE_BATCH).get(),
    col.orderBy('at', 'desc').offset(MAX_LOG_CHUNKS_PER_SESSION).limit(PRUNE_BATCH).get(),
  ]);
  const refs = new Map([...expired.docs, ...overflow.docs].map((d) => [d.ref.path, d.ref]));
  if (!refs.size) return 0;
  const batch = adminDb().batch();
  for (const ref of refs.values()) batch.delete(ref);
  await batch.commit();
  return refs.size;
}

/** The most recent chunks, newest first (bounded: recall scores them in memory). */
export async function loadRecentLog(uid: string, sessionId: string, limit: number = MAX_LOG_CHUNKS_LOADED): Promise<LogChunk[]> {
  const snap = await sessionRef(uid, sessionId).collection('log').orderBy('at', 'desc').limit(limit).get();
  return snap.docs.map((d) => d.data() as LogChunk);
}
