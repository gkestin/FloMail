'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { InboxBrief } from '@/lib/agent/types';
import { authedJson } from '@/lib/api-client';

export interface UseInboxBriefResult {
  brief: InboxBrief | null;
  spoken: string | null;
  loading: boolean;
  error: string | null;
  /** Re-fetch; `force` bypasses the 10-minute server cache. */
  refresh: (force?: boolean) => Promise<void>;
  /** Replace the brief locally (e.g. from a `brief` UI event sent by the brain). */
  setBrief: (brief: InboxBrief) => void;
}

/**
 * Loads the inbox brief for the signed-in user. Pass `enabled=false` to hold
 * off (e.g. while a search is active) — the last brief is kept.
 */
export function useInboxBrief(uid: string | undefined, enabled = true): UseInboxBriefResult {
  const [brief, setBriefState] = useState<InboxBrief | null>(null);
  const [spoken, setSpoken] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);

  const refresh = useCallback(
    async (force = false) => {
      if (!uid) return;
      if (inFlight.current && !force) return inFlight.current;
      setLoading(true);
      setError(null);
      const p = (async () => {
        try {
          const data = await authedJson<{ brief: InboxBrief; spoken: string }>(`/api/intelligence/brief${force ? '?refresh=1' : ''}`);
          setBriefState(data.brief);
          setSpoken(data.spoken);
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Could not load the brief');
        } finally {
          setLoading(false);
          inFlight.current = null;
        }
      })();
      inFlight.current = p;
      return p;
    },
    [uid]
  );

  useEffect(() => {
    if (!uid || !enabled) return;
    void refresh(false);
  }, [uid, enabled, refresh]);

  const setBrief = useCallback((b: InboxBrief) => {
    setBriefState(b);
    setSpoken(null);
  }, []);

  return { brief, spoken, loading, error, refresh, setBrief };
}
