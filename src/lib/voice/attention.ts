/**
 * Looking or listening (docs/VOICE-UX.md §10). Pure: the hook (useAttention)
 * feeds it interaction, visibility and the clock.
 *
 *  - Brief ('screen') only while the page is visible AND there was a touch,
 *    wheel or key press (desktop also pointer movement / window focus) in the
 *    last 30 s; otherwise Full ('eyes-free') — the fallback when unsure.
 *    `scroll` events never count: the reader's follow-scroll and the card
 *    swap's scroll reset are the app's own, not the user looking.
 *  - At session start: Full, unless voice mode was opened by a tap.
 *  - The automatic mode switches only at item boundaries (`boundary()`), never
 *    mid-item. A manual override (the top-strip toggle, "I'm looking") applies at
 *    once and lasts until the page is hidden or 2 min pass without interaction.
 */
import type { AttentionMode } from '@/lib/agent/types';

export const ATTENTION_WINDOW_MS = 30_000;
export const OVERRIDE_IDLE_MS = 120_000;

/** DOM events that are the user's hand on the screen (window, capture phase). Never `scroll`. */
export const INTERACTION_EVENTS = ['pointerdown', 'touchstart', 'wheel', 'keydown'] as const;

export interface AttentionOptions {
  now: () => number;
  /** Voice mode was opened by a tap just now. */
  openedByTap: boolean;
  visible?: boolean;
  /** ATTENTION_WINDOW_MS unless set (the dev harness shortens it). */
  windowMs?: number;
}

export class AttentionTracker {
  private lastInteraction = Number.NEGATIVE_INFINITY;
  private visible: boolean;
  private override: AttentionMode | null = null;
  private committed: AttentionMode;

  constructor(private readonly opts: AttentionOptions) {
    this.visible = opts.visible ?? true;
    if (opts.openedByTap) this.lastInteraction = opts.now();
    this.committed = opts.openedByTap && this.visible ? 'screen' : 'eyes-free';
  }

  /** A touch, wheel, key press (desktop: pointer move, window focus). */
  interaction(): void {
    this.lastInteraction = this.opts.now();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    // Hidden ends a manual override; a hidden page is never "looking".
    if (!visible) {
      this.override = null;
      this.committed = 'eyes-free';
    }
  }

  /** The toggle, or "I'm looking" / "I'm not looking" (an `attention` event). Applies at once. */
  setOverride(mode: AttentionMode): void {
    this.override = mode;
    this.lastInteraction = this.opts.now();
    this.committed = mode;
  }

  /** What the signals say now (the override while it lasts). */
  live(): AttentionMode {
    const now = this.opts.now();
    if (this.override && (!this.visible || now - this.lastInteraction > OVERRIDE_IDLE_MS)) this.override = null;
    if (this.override) return this.override;
    return this.visible && now - this.lastInteraction <= (this.opts.windowMs ?? ATTENTION_WINDOW_MS) ? 'screen' : 'eyes-free';
  }

  /** An item boundary (the card changed): the automatic mode may switch here. */
  boundary(): AttentionMode {
    this.committed = this.live();
    return this.committed;
  }

  /** The mode in force (sent with every turn, shown on the toggle). */
  get mode(): AttentionMode {
    // A lapsed override falls back at the next boundary; hidden is immediate (setVisible).
    return this.committed;
  }

  get manual(): boolean {
    this.live();
    return this.override !== null;
  }
}
