'use client';

/**
 * The client half of delayed actions (docs/VOICE-TOOLS.md §13.2, §14.9): each pending
 * unsubscribe is committed by the client at its own `commitAt` (lib/voice/pending-commits:
 * one timer per id, the id sent with the commit). The commit is silent — its events go
 * straight to the reducer; only a failure is spoken. An answer without events for the
 * item settles its row: 'gone' drops it, 'retrying' moves it to the server's new time.
 */
import { useEffect, useMemo, useRef } from 'react';
import type { UIEvent } from '@/lib/agent/types';
import type { VoicePending } from '@/lib/agent/view-model';
import { PendingCommitter, type PendingCommitResult } from '@/lib/voice/pending-commits';

export interface PendingCommitDeps {
  commit: (kind: 'unsubscribe', id: string) => Promise<PendingCommitResult>;
  /** Silent: the events go to the reducer only. */
  dispatch: (event: UIEvent) => void;
  /** A failure: the events and its line are applied like a turn (spoken). */
  speak: (events: UIEvent[], line: string) => void;
  /** The server sent nothing for the item: drop its row ('gone') or move it (a new commitAt). */
  settle: (id: string, outcome: { gone: true } | { commitAt: number }) => void;
}

export function usePendingCommits(pending: VoicePending[], deps: PendingCommitDeps): void {
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });
  const committer = useMemo(
    () =>
      new PendingCommitter({
        now: () => Date.now(),
        setTimer: (fn, ms) => {
          const t = setTimeout(fn, ms);
          return () => clearTimeout(t);
        },
        commit: (kind, id) => depsRef.current.commit(kind, id),
        answer: (id, result) => {
          const d = depsRef.current;
          if (result.spoken) d.speak(result.events, result.spoken);
          else for (const event of result.events) d.dispatch(event);
          const named = result.events.some((e) => (e.type === 'pending_committed' || e.type === 'pending_cancelled' || e.type === 'pending_action') && ('id' in e ? e.id : e.pending.id) === id);
          if (named) return;
          if (result.status === 'gone') d.settle(id, { gone: true });
          else if (result.status === 'retrying' && result.commitAt) d.settle(id, { commitAt: result.commitAt });
        },
      }),
    [],
  );
  const key = pending.map((p) => `${p.id}@${p.commitAt}`).join(' ');
  useEffect(() => {
    committer.sync(pending.map((p) => ({ id: p.id, kind: p.kind, commitAt: p.commitAt })));
    // `key` names the pending items and their times.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, committer]);
  useEffect(() => () => committer.stop(), [committer]);
}
