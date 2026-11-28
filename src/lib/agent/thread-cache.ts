/**
 * Warm thread cache (per process, best effort). /api/agent/prefetch fetches
 * the next queued threads while the user is still on the current one; the turn
 * that opens one of them takes the warmed copy instead of waiting for Gmail.
 *
 * Staleness is bounded two ways: an entry lives 2 minutes, and it is handed
 * out ONCE (take = remove), always for a thread the user has not acted on yet.
 * Every later read of that thread is a fresh Gmail fetch.
 */
import type { EmailThread } from '@/types';

const TTL_MS = 2 * 60 * 1000;
const MAX_ENTRIES = 40;

interface Entry {
  thread: EmailThread;
  at: number;
}

const warm = new Map<string, Entry>();

function key(uid: string, threadId: string): string {
  return `${uid}/${threadId}`;
}

export function warmThread(uid: string, thread: EmailThread, now: number = Date.now()): void {
  warm.delete(key(uid, thread.id));
  warm.set(key(uid, thread.id), { thread, at: now });
  while (warm.size > MAX_ENTRIES) {
    const oldest = warm.keys().next().value;
    if (oldest === undefined) break;
    warm.delete(oldest);
  }
}

export function takeWarmThread(uid: string, threadId: string, now: number = Date.now()): EmailThread | null {
  const entry = warm.get(key(uid, threadId));
  if (!entry) return null;
  warm.delete(key(uid, threadId));
  return now - entry.at <= TTL_MS ? entry.thread : null;
}
