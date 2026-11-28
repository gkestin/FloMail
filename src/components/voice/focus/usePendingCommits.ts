'use client';

/**
 * The client half of a delayed action (docs/VOICE-TOOLS.md §13.2, §14.9): a pending
 * unsubscribe is committed by the client at its `commitAt` (a cron job is the
 * backstop, same server code). The commit is silent — its events (pending_committed)
 * go straight to the reducer; only a failure is spoken and shown.
 */
import { useEffect, useRef } from 'react';
import type { UIEvent } from '@/lib/agent/types';
import type { VoicePending } from '@/lib/agent/view-model';

export interface PendingCommitDeps {
  commit: (kind: 'unsubscribe') => Promise<{ events: UIEvent[]; spoken?: string }>;
  /** Silent: the events go to the reducer only. */
  dispatch: (event: UIEvent) => void;
  /** A failure: the events and its line are applied like a turn (spoken). */
  speak: (events: UIEvent[], line: string) => void;
}

/** A commit that failed on the network is tried again this much later (the cron job would also get it). */
const RETRY_MS = 5000;

export function usePendingCommits(pending: VoicePending[], deps: PendingCommitDeps): void {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const inFlight = useRef(new Set<string>());
  const key = pending.map((p) => `${p.id}@${p.commitAt}`).join(' ');
  useEffect(() => {
    if (!key) return;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    for (const p of pending) {
      const run = (): void => {
        if (inFlight.current.has(p.id)) return;
        inFlight.current.add(p.id);
        depsRef.current
          .commit(p.kind)
          .then((res) => {
            if (res.spoken) depsRef.current.speak(res.events, res.spoken);
            else for (const event of res.events) depsRef.current.dispatch(event);
          })
          .catch(() => {
            timers.push(setTimeout(run, RETRY_MS));
          })
          .finally(() => inFlight.current.delete(p.id));
      };
      timers.push(setTimeout(run, Math.max(0, p.commitAt - Date.now())));
    }
    return () => timers.forEach((t) => clearTimeout(t));
    // `key` names the pending items and their times.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
