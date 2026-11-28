'use client';

import { useEffect, useState } from 'react';

function secondsLeft(until: number | null | undefined, now: number): number {
  return until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
}

/** Re-renders every 200 ms while a deadline is in the future; returns whole seconds left (capped at the undo window). */
export function useCountdown(until: number | null | undefined, cap = 5): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const first = setTimeout(() => setNow(Date.now()), 0);
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [until]);
  return Math.min(secondsLeft(until, now), cap);
}
