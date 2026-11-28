/**
 * Earcons for voice mode (docs/VOICE-UX.md §8.2, L19), rendered as PCM so that
 * they are scheduled in the SAME playback graph as speech (playback.ts): they
 * follow the iOS MediaStream → <audio> route, duck with speech, and can never
 * collide with a sentence. Nothing here touches `ctx.destination`.
 *
 * Five outcome earcons (done, snooze, undo, sent, error), session open/close,
 * and the audio-only end-of-turn tick. Each is ≤ 250 ms. Pure and
 * deterministic (scripts/voice/tests/08-audio.mjs renders them in Node).
 */
import type { Earcon } from '@/lib/agent/types';

export type EarconName = Earcon | 'open' | 'close' | 'tick';

export const EARCON_NAMES: readonly EarconName[] = ['done', 'snooze', 'undo', 'sent', 'error', 'open', 'close', 'tick'];

/** Longest earcon (L19). */
export const EARCON_MAX_MS = 250;

/**
 * Gain of the earcon bus relative to speech. Earcons are rendered with a peak of
 * 1.0; speech PCM peaks around 0.6–0.9 with an RMS near 0.1, so 0.14 puts a
 * sine earcon at roughly a third of speech loudness (§8.2 "~35 %").
 */
export const EARCON_LEVEL = 0.14;

/** Same earcon again within this is dropped; a different one always plays (L19). */
export const EARCON_REPEAT_MS = 300;

interface Note {
  /** Start, ms from the beginning of the earcon. */
  at: number;
  ms: number;
  /** Frequency at the start and (optional glide) at the end. */
  f0: number;
  f1?: number;
  /** Relative amplitude 0..1. */
  amp?: number;
  /** Add a soft second harmonic (rounder "tap"). */
  h2?: number;
  /** Attack ms (default 6). */
  attack?: number;
}

const SCORES: Record<EarconName, Note[]> = {
  // two short rising notes
  done: [
    { at: 0, ms: 80, f0: 659 },
    { at: 85, ms: 120, f0: 880 },
  ],
  // one soft low note
  snooze: [{ at: 0, ms: 200, f0: 330, amp: 0.85, attack: 18 }],
  // a quick downward glide
  undo: [{ at: 0, ms: 170, f0: 880, f1: 440 }],
  // airy, 200 ms: a soft upward sweep with a breathy upper partial
  sent: [
    { at: 0, ms: 200, f0: 520, f1: 1240, amp: 0.8, attack: 30 },
    { at: 0, ms: 200, f0: 1560, f1: 2480, amp: 0.18, attack: 40 },
  ],
  // low double tap
  error: [
    { at: 0, ms: 70, f0: 220, h2: 0.35 },
    { at: 120, ms: 70, f0: 196, h2: 0.35 },
  ],
  // session open / close (the old connect / disconnect tones)
  open: [
    { at: 0, ms: 80, f0: 523, amp: 0.8 },
    { at: 80, ms: 120, f0: 659, amp: 0.8 },
  ],
  close: [
    { at: 0, ms: 100, f0: 440, amp: 0.8 },
    { at: 100, ms: 140, f0: 330, amp: 0.8 },
  ],
  // the end-of-turn tick (audio-only mode)
  tick: [{ at: 0, ms: 45, f0: 1320, amp: 0.45, attack: 3 }],
};

export function earconDurationMs(name: EarconName): number {
  return Math.max(...SCORES[name].map((n) => n.at + n.ms));
}

const cache = new Map<string, Float32Array>();

/**
 * The earcon as mono Float32 PCM at `sampleRate`, peak-normalized to 1.0.
 * Sines with a short attack and an exponential-ish release (no clicks).
 */
export function renderEarcon(name: EarconName, sampleRate = 48_000): Float32Array {
  const key = `${name}@${sampleRate}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const notes = SCORES[name];
  const total = Math.ceil((earconDurationMs(name) / 1000) * sampleRate);
  const out = new Float32Array(total);
  for (const note of notes) {
    const start = Math.floor((note.at / 1000) * sampleRate);
    const length = Math.floor((note.ms / 1000) * sampleRate);
    const attack = Math.max(1, Math.floor(((note.attack ?? 6) / 1000) * sampleRate));
    const amp = note.amp ?? 1;
    let phase = 0;
    let phase2 = 0;
    for (let i = 0; i < length && start + i < total; i++) {
      const t = i / length;
      const f = note.f1 === undefined ? note.f0 : note.f0 * Math.pow(note.f1 / note.f0, t);
      phase += (2 * Math.PI * f) / sampleRate;
      phase2 += (4 * Math.PI * f) / sampleRate;
      const env = i < attack ? i / attack : Math.pow(1 - (i - attack) / Math.max(1, length - attack), 2.2);
      const v = Math.sin(phase) + (note.h2 ? note.h2 * Math.sin(phase2) : 0);
      out[start + i] += amp * env * v;
    }
  }
  let peak = 0;
  for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0) for (let i = 0; i < out.length; i++) out[i] /= peak;
  cache.set(key, out);
  return out;
}
