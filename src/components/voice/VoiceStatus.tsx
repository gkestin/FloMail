'use client';

/**
 * Always-visible voice state: a labelled chip plus a live mic level meter
 * (docs/VOICE-V3.md §3.1 — it must never be ambiguous whether the mic is hot).
 * The meter updates the DOM directly from RMS frames (12.5/s): no React renders.
 */
import { useEffect, useRef } from 'react';
import type { VoiceState } from '@/lib/voice/turn-manager';

export const STATE_COLOR: Record<VoiceState, string> = {
  idle: 'rgb(107,114,128)',
  connecting: 'rgb(168,85,247)',
  listening: 'rgb(6,182,212)',
  hearing: 'rgb(34,211,238)',
  thinking: 'rgb(192,132,252)',
  acting: 'rgb(251,191,36)',
  speaking: 'rgb(168,85,247)',
  paused: 'rgb(156,163,175)',
  error: 'rgb(248,113,113)',
};

export const STATE_LABEL: Record<VoiceState, string> = {
  idle: 'Voice is off',
  connecting: 'Connecting…',
  listening: 'Listening',
  hearing: 'Hearing you',
  thinking: 'Thinking…',
  acting: 'Working…',
  speaking: 'Speaking',
  paused: 'Paused — tap to resume',
  error: 'Voice is off',
};

const BARS = 5;
/** Speech RMS is roughly 0.02–0.3: map it to 0..1 on a perceptual curve. */
function loudness(rms: number): number {
  return Math.min(1, Math.sqrt(Math.max(0, rms - 0.004) * 9));
}

export function MicMeter({ onLevel, active, color }: { onLevel: (fn: (level: number) => void) => () => void; active: boolean; color: string }) {
  const bars = useRef<Array<HTMLSpanElement | null>>([]);
  const smooth = useRef(0);

  useEffect(() => {
    const paint = (level: number): void => {
      smooth.current = Math.max(level, smooth.current * 0.6);
      bars.current.forEach((bar, i) => {
        if (!bar) return;
        // Middle bars move most: a little "voice" shape.
        const shape = 1 - Math.abs(i - (BARS - 1) / 2) / BARS;
        bar.style.transform = `scaleY(${0.18 + 0.82 * smooth.current * shape})`;
      });
    };
    if (!active) {
      smooth.current = 0;
      paint(0);
      return;
    }
    return onLevel((rms) => paint(loudness(rms)));
  }, [onLevel, active]);

  return (
    <span className="inline-flex items-center gap-[2px] h-4" aria-hidden="true" data-testid="voice-meter">
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          ref={(el) => {
            bars.current[i] = el;
          }}
          className="w-[3px] h-4 rounded-full origin-center"
          style={{ background: color, opacity: active ? 0.9 : 0.3, transform: 'scaleY(0.18)', transition: 'transform 80ms linear, background 0.4s ease' }}
        />
      ))}
    </span>
  );
}

export interface VoiceStateChipProps {
  state: VoiceState;
  /** Overrides the default label (the running tool: "Archiving…"). */
  label?: string | null;
  onLevel: (fn: (level: number) => void) => () => void;
  compact?: boolean;
  /**
   * This chip is the screen's status region. Exactly ONE chip per screen sets it
   * (a second one would make screen readers say every state twice); the others
   * are decoration next to a labelled button.
   */
  announce?: boolean;
}

/** The mic is hot in these states: the meter moves. */
export function micIsLive(state: VoiceState): boolean {
  return state === 'listening' || state === 'hearing' || state === 'thinking' || state === 'acting' || state === 'speaking';
}

export function VoiceStateChip({ state, label, onLevel, compact, announce = false }: VoiceStateChipProps) {
  const color = STATE_COLOR[state];
  const text = label || STATE_LABEL[state];
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full ${compact ? 'px-2 py-0.5' : 'px-3 py-1'}`}
      style={{ background: 'rgba(255,255,255,0.04)', border: `1px solid ${color}55`, transition: 'border-color 0.4s ease' }}
      {...(announce ? { role: 'status', 'aria-live': 'polite' as const } : { 'aria-hidden': true })}
      data-testid="voice-state"
      data-state={state}
    >
      <MicMeter onLevel={onLevel} active={micIsLive(state)} color={color} />
      <span className="text-xs font-medium whitespace-nowrap" style={{ color, transition: 'color 0.4s ease' }}>
        {text}
      </span>
    </span>
  );
}
