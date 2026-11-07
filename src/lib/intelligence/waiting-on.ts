/**
 * "What am I waiting on?" — threads where the user's message is the latest and
 * nobody has replied for a while. Pure selection lives in heuristics.ts
 * (selectWaitingOn); this module only does the Gmail I/O.
 */
import 'server-only';
import type { WaitingOnItem } from '@/lib/agent/types';
import { fetchThreadMetas, listThreadIds } from './gmail-lite';
import { selectWaitingOn } from './heuristics';

export interface ComputeWaitingOnOptions {
  accessToken: string;
  userEmail: string;
  /** Look back this many days in Sent (default 14). */
  days?: number;
  /** Minimum days with no reply (default 2). */
  minDaysWaiting?: number;
  /** Cap on sent threads inspected (default 40). */
  maxThreads?: number;
  now?: Date;
  signal?: AbortSignal;
}

export async function computeWaitingOn(options: ComputeWaitingOnOptions): Promise<WaitingOnItem[]> {
  const days = options.days ?? 14;
  const now = (options.now ?? new Date()).getTime();
  const { ids } = await listThreadIds(options.accessToken, {
    q: `in:sent newer_than:${days}d -in:chats -in:trash`,
    maxResults: options.maxThreads ?? 40,
  });
  if (ids.length === 0) return [];
  const metas = await fetchThreadMetas(options.accessToken, ids, { signal: options.signal });
  return selectWaitingOn(metas, options.userEmail, now, { minDaysWaiting: options.minDaysWaiting ?? 2 });
}
