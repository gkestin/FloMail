/**
 * Displayed card ≠ app focus (docs/VOICE-UX.md §2, §7). The app's focus moves
 * at once (`focus` / `navigate` events, a tap); the card on SCREEN is swapped
 * by this choreographer at the audio boundary:
 *
 *  - after an action (an `ack` was applied this turn): when the ack is HEARD
 *    (its cue boundary: earcon start) — the next card is then on screen during
 *    the ITEM_GAP silence, before its intro's first word;
 *  - otherwise (skip, previous, a tap, the inbox): at once — the next intro is
 *    still ≥ 300 ms of silence + synthesis away;
 *  - an ack whose audio never plays (no voice, cut) still moves the card: a
 *    boundary delivered as `cut`, or ACK_SWAP_FALLBACK_MS at the latest.
 *
 * Pure: the timer and the swap are injected (the screen animates the swap).
 */
import type { AgentViewState } from '@/lib/agent/view-model';
import type { SpeechBoundary } from './engine';

/** A card: an email (threadId) or the inbox (null). */
export type CardRef = string | null;

/**
 * L11: done (archive, snooze) leaves upward; skip leaves left; previous enters
 * from the left; undo reverses the exit; a tap fades through.
 */
export type SwapDirection = 'up' | 'left' | 'right' | 'undo' | 'fade';

export interface Swap {
  from: CardRef | undefined;
  to: CardRef;
  direction: SwapDirection;
  /** What released it (trace / tests). */
  cause: 'immediate' | 'ack' | 'fallback' | 'flush';
}

export interface ChoreographerDeps {
  setTimer(fn: () => void, ms: number): () => void;
  onSwap(swap: Swap): void;
}

export const ACK_SWAP_FALLBACK_MS = 2500;

export class Choreographer {
  /** undefined: nothing shown yet. */
  private shown: CardRef | undefined = undefined;
  private pending: { to: CardRef; direction: SwapDirection } | null = null;
  private ackAwaiting = false;
  private ackHeard = false;
  private cancelFallback: (() => void) | null = null;

  constructor(private readonly deps: ChoreographerDeps) {}

  get displayed(): CardRef | undefined {
    return this.shown;
  }

  /** Waiting for an ack to be heard before the card changes. */
  get waiting(): boolean {
    return this.pending !== null;
  }

  /** An `ack` was applied (arrival order): a card change that follows waits for its audio. */
  ack(): void {
    this.ackAwaiting = true;
    this.ackHeard = false;
  }

  /** The app's focus is now `to`. `immediate`: a tap / key focus (no audio to wait for). */
  target(to: CardRef, direction: SwapDirection, options: { immediate?: boolean } = {}): void {
    if (this.shown === undefined) {
      this.shown = to;
      this.deps.onSwap({ from: undefined, to, direction: 'fade', cause: 'immediate' });
      return;
    }
    if (to === this.shown) {
      this.clearPending();
      return;
    }
    if (!options.immediate && this.ackAwaiting && !this.ackHeard) {
      this.pending = { to, direction };
      this.cancelFallback?.();
      this.cancelFallback = this.deps.setTimer(() => this.release('fallback'), ACK_SWAP_FALLBACK_MS);
      return;
    }
    this.clearPending();
    this.swap(to, direction, 'immediate');
  }

  /** A speech boundary was heard (or cut). */
  boundary(b: SpeechBoundary): void {
    if (b.type !== 'cue' || b.kind !== 'ack') return;
    this.ackAwaiting = false;
    this.ackHeard = true;
    if (this.pending) this.release('ack');
  }

  /** Rapid input (L3): whatever is waiting happens now. */
  flush(): void {
    this.ackAwaiting = false;
    if (this.pending) this.release('flush');
  }

  dispose(): void {
    this.clearPending();
  }

  private release(cause: Swap['cause']): void {
    const pending = this.pending;
    this.clearPending();
    if (pending && pending.to !== this.shown) this.swap(pending.to, pending.direction, cause);
  }

  private clearPending(): void {
    this.pending = null;
    this.cancelFallback?.();
    this.cancelFallback = null;
  }

  private swap(to: CardRef, direction: SwapDirection, cause: Swap['cause']): void {
    const from = this.shown;
    this.shown = to;
    this.deps.onSwap({ from, to, direction, cause });
  }
}

/** L11: done leaves upward; skip leaves left; previous the reverse; undo reverses the exit; a tap fades through. */
export function swapDirection(from: CardRef | undefined, to: CardRef, state: Pick<AgentViewState, 'voice' | 'focus'>): SwapDirection {
  if (from === undefined) return 'fade';
  const v = state.voice;
  if (v.turn.refocused && to && v.turn.acted.includes(to)) return 'undo';
  if (from && v.turn.acted.includes(from) && v.cards[from]?.handled) return 'up';
  const queue = state.focus?.queue ?? [];
  const a = from ? queue.indexOf(from) : -1;
  const b = to ? queue.indexOf(to) : -1;
  if (a >= 0 && b >= 0 && a !== b) return b > a ? 'left' : 'right';
  return 'fade';
}
