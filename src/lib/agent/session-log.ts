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
}

/** The most recent chunks, newest first (bounded: recall scores them in memory). */
export async function loadRecentLog(uid: string, sessionId: string, limit: number = MAX_LOG_CHUNKS_LOADED): Promise<LogChunk[]> {
  const snap = await sessionRef(uid, sessionId).collection('log').orderBy('at', 'desc').limit(limit).get();
  return snap.docs.map((d) => d.data() as LogChunk);
}
