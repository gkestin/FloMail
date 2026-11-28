'use client';

/**
 * Looking or listening (docs/VOICE-UX.md §10) for the voice screen: feeds the
 * pure AttentionTracker with touches, wheels and keys (desktop also pointer
 * movement and window focus) and the page's visibility — never `scroll`
 * events, which the app itself causes (follow-scroll, the swap's reset). The mode in force
 * changes only at item boundaries (`boundary()`, called by the choreographer
 * on a card swap) or by a manual override (the toggle, "I'm looking").
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AttentionMode } from '@/lib/agent/types';
import { AttentionTracker, INTERACTION_EVENTS } from '@/lib/voice/attention';

export interface AttentionApi {
  mode: AttentionMode;
  manual: boolean;
  /** Read at send time (always current). */
  get: () => AttentionMode;
  /** What the signals say right now (before the next boundary commits it). */
  live: () => AttentionMode;
  /** The card changed: the automatic mode may switch now. */
  boundary: () => void;
  /** The top-strip toggle. */
  toggle: () => void;
  /** An `attention` event ("I'm not looking"). */
  set: (mode: AttentionMode) => void;
}

export function useAttention(openedByTap = true, windowMs?: number): AttentionApi {
  const tracker = useMemo(
    () => new AttentionTracker({ now: () => Date.now(), openedByTap, windowMs, visible: typeof document === 'undefined' || document.visibilityState !== 'hidden' }),
    // One tracker per screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [snapshot, setSnapshot] = useState(() => ({ mode: tracker.mode, manual: tracker.manual }));
  const publish = useCallback(() => {
    const next = { mode: tracker.mode, manual: tracker.manual };
    setSnapshot((prev) => (prev.mode === next.mode && prev.manual === next.manual ? prev : next));
  }, [tracker]);

  useEffect(() => {
    const touch = (): void => tracker.interaction();
    let lastMove = 0;
    const move = (e: PointerEvent): void => {
      if (e.pointerType !== 'mouse') return;
      const now = Date.now();
      if (now - lastMove < 1000) return;
      lastMove = now;
      tracker.interaction();
    };
    const visibility = (): void => {
      tracker.setVisible(document.visibilityState !== 'hidden');
      publish();
    };
    const opts: AddEventListenerOptions = { passive: true, capture: true };
    for (const type of INTERACTION_EVENTS) window.addEventListener(type, touch, opts);
    window.addEventListener('focus', touch);
    window.addEventListener('pointermove', move, opts);
    document.addEventListener('visibilitychange', visibility);
    // A lapsed override shows up on the toggle within a few seconds.
    const timer = setInterval(publish, 5000);
    return () => {
      for (const type of INTERACTION_EVENTS) window.removeEventListener(type, touch, opts);
      window.removeEventListener('focus', touch);
      window.removeEventListener('pointermove', move, opts);
      document.removeEventListener('visibilitychange', visibility);
      clearInterval(timer);
    };
  }, [tracker, publish]);

  return useMemo<AttentionApi>(
    () => ({
      mode: snapshot.mode,
      manual: snapshot.manual,
      get: () => tracker.mode,
      live: () => tracker.live(),
      boundary: () => {
        tracker.boundary();
        publish();
      },
      toggle: () => {
        tracker.setOverride(tracker.mode === 'screen' ? 'eyes-free' : 'screen');
        publish();
      },
      set: (mode) => {
        tracker.setOverride(mode);
        publish();
      },
    }),
    [snapshot, tracker, publish],
  );
}
