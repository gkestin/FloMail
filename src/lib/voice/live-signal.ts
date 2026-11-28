/**
 * Focus follows the sound (VOICE-UX-V2 P5, §10.10). One derived signal says who is talking
 * now; a small timeline turns it into "the document steps back" (dim) or not. Pure: the
 * screen feeds it the engine state, what is playing and the reader, and re-checks it at
 * `deadline()`.
 *
 *   user       admitted words of the user (≥ 250 ms; an exact command like "archive it" is not —
 *              an earcon-only reflex never dims)
 *   assistant  an AI line of the lane is audibly speaking
 *   document   a document is being read aloud (the email, a draft, a page) — it is the bright surface
 *   thinking   a turn is running and nothing is said yet (dims only after 1 s)
 *   none       nobody
 */
import type { VoiceState } from './turn-manager';

export type LiveSignal = 'user' | 'assistant' | 'document' | 'thinking' | 'none';

/** Admitted user words dim after this long (no flicker on a cough). */
export const USER_DIM_DEBOUNCE_MS = 250;
/** "Thinking" dims only after this long (L5). */
export const THINKING_DIM_MS = 1000;
/** The document is bright again this long after the last audible lane line (one timer). */
export const QUIET_BRIGHT_MS = 1500;

export interface LiveInputs {
  state: VoiceState;
  /** The user's live words count (admitted, and not an exact reflex command). */
  userWords: boolean;
  /** An AI lane line (a caption that is not read audio) is speaking now. */
  laneSpeaking: boolean;
  /** Read audio (a document) is speaking now, or the reader is reading. */
  documentSpeaking: boolean;
}

export function liveSignal(i: LiveInputs): LiveSignal {
  if (i.state === 'hearing') return i.userWords ? 'user' : 'none';
  if (i.laneSpeaking) return 'assistant';
  if (i.documentSpeaking) return 'document';
  if (i.state === 'thinking' || i.state === 'acting') return 'thinking';
  return 'none';
}

/**
 * The dim timeline. `update(signal, now)` on every change, `dimmed(now)` to read, `deadline()`
 * for when to look again. Rules (§10.10): dim for admitted user words (after the debounce) or an
 * AI line audibly speaking; thinking dims after 1 s; a document read is bright at once; a
 * discarded utterance (user → none without a turn) restores at once; otherwise bright again
 * 1.5 s after the last audible lane line.
 */
export class DimTimeline {
  private signal: LiveSignal = 'none';
  private since = 0;
  private dim = false;
  /** When the dim lifts (quiet after talk), or null. */
  private brightAt: number | null = null;
  /** The user-words dim is pending its debounce since this time. */
  private userSince: number | null = null;

  update(signal: LiveSignal, now: number): void {
    this.settle(now);
    if (signal === this.signal) return;
    this.lifted = false;
    const was = this.signal;
    this.signal = signal;
    this.since = now;
    this.userSince = signal === 'user' ? now : null;
    if (signal === 'assistant') {
      this.dim = true;
      this.brightAt = null;
    } else if (signal === 'document' || (signal === 'none' && was === 'user')) {
      // A read is the bright surface; words that became no turn (noise, a false barge-in) restore at once.
      this.dim = false;
      this.brightAt = null;
    } else if (signal === 'none') {
      if (this.dim) this.brightAt = now + QUIET_BRIGHT_MS;
    } else {
      // thinking (after your words: stays dim) or user (dims after the debounce): no timer to lift it.
      this.brightAt = null;
    }
    this.settle(now);
  }

  /**
   * A tap on the document brings it forward (§10.2): bright now, and it stays bright until
   * the signal changes (someone else starts talking).
   */
  lift(now: number): void {
    this.settle(now);
    this.dim = false;
    this.brightAt = null;
    this.userSince = null;
    this.lifted = true;
  }

  private lifted = false;

  private settle(now: number): void {
    if (this.lifted) return;
    if (this.signal === 'user' && this.userSince !== null && now - this.userSince >= USER_DIM_DEBOUNCE_MS) {
      this.dim = true;
      this.brightAt = null;
    }
    if (this.signal === 'thinking' && !this.dim && now - this.since >= THINKING_DIM_MS) this.dim = true;
    if (this.brightAt !== null && now >= this.brightAt) {
      this.dim = false;
      this.brightAt = null;
    }
  }

  dimmed(now: number): boolean {
    this.settle(now);
    return this.dim;
  }

  /** When `dimmed` may change without a new signal; null = only on the next update. */
  deadline(): number | null {
    if (this.lifted) return null;
    if (this.brightAt !== null) return this.brightAt;
    if (this.signal === 'user' && !this.dim && this.userSince !== null) return this.userSince + USER_DIM_DEBOUNCE_MS;
    if (this.signal === 'thinking' && !this.dim) return this.since + THINKING_DIM_MS;
    return null;
  }

  get current(): LiveSignal {
    return this.signal;
  }
}
