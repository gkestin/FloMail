/** Timestamped engine trace (dev harness → `window.__voiceTrace`; assertions in scripts/voice/e2e.mjs). */

export interface TraceEntry {
  /** performance.now() */
  t: number;
  type: string;
  [key: string]: unknown;
}

export type TraceFn = (type: string, data?: Record<string, unknown>) => void;

export const noTrace: TraceFn = () => undefined;

export function arrayTrace(target: TraceEntry[], now: () => number = () => performance.now()): TraceFn {
  return (type, data) => {
    target.push({ t: Math.round(now() * 10) / 10, type, ...(data ?? {}) });
  };
}
