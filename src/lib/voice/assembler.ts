/**
 * Utterance assembler (docs/VOICE-V3.md §4): turns provider interim/final text
 * into ONE user utterance. Provider-independent, pure, clock injected.
 *
 *  - Flux `EndOfTurn` is authoritative, but an incomplete-looking final
 *    ("archive it, and") is held up to 700 ms for the rest.
 *  - A Scribe commit is a candidate: terminal punctuation or
 *    turn_probability >= 0.6 sends at once; otherwise hold 900 ms and merge.
 *  - Web Speech: every final waits 700 ms of silence.
 *  - New interim text during a hold cancels the hold; consecutive finals merge.
 */
import type { SttProviderId } from './contract';
import { dropLeadingWords, endsWithTerminal, hasWords, joinText, looksIncomplete, words } from './text';

export interface AssemblerProfile {
  provider: SttProviderId;
  /** Hold when the text ends with a comma / conjunction / filler. */
  incompleteHoldMs: number;
  /** Hold when the provider's end signal is only a candidate (no punctuation, low probability). */
  uncertainHoldMs: number;
  /** Hold applied to every final (providers without turn detection). */
  alwaysHoldMs: number;
  /** No provider activity for this long while text is pending: stop waiting. */
  staleMs: number;
}

export const TURN_PROBABILITY_SEND = 0.6;

export function profileFor(provider: SttProviderId): AssemblerProfile {
  switch (provider) {
    case 'deepgram-flux':
      return { provider, incompleteHoldMs: 700, uncertainHoldMs: 0, alwaysHoldMs: 0, staleMs: 5000 };
    case 'elevenlabs-scribe':
      return { provider, incompleteHoldMs: 900, uncertainHoldMs: 900, alwaysHoldMs: 0, staleMs: 5000 };
    default:
      return { provider, incompleteHoldMs: 900, uncertainHoldMs: 700, alwaysHoldMs: 700, staleMs: 5000 };
  }
}

export interface FinalMeta {
  turnProbability?: number;
}

export interface AssemblerOut {
  /** Text for the live bubble (held finals + current interim). */
  display?: string;
  /** The utterance is complete: this exact text is shown and sent. */
  commit?: string;
  /** Nothing usable was heard. */
  discard?: boolean;
  holdCancelled?: boolean;
}

export class UtteranceAssembler {
  private held = '';
  private interim = '';
  private holdUntil: number | null = null;
  /** Leading words of the provider's current turn that must be dropped (echo, or already sent by tap). */
  private consumed = 0;
  private lastActivity = 0;

  constructor(private profile: AssemblerProfile) {}

  setProfile(profile: AssemblerProfile): void {
    this.profile = profile;
  }

  get display(): string {
    return joinText(this.held, this.interim);
  }

  get active(): boolean {
    return !!(this.held || this.interim);
  }

  get holding(): boolean {
    return this.holdUntil !== null;
  }

  /** When `tick` must run next (hold expiry or stale timeout); null when idle. */
  get deadline(): number | null {
    if (this.holdUntil !== null) return this.holdUntil;
    return this.active ? this.lastActivity + this.profile.staleMs : null;
  }

  /** Drop `wordCount` more leading words of the provider's current turn (echoed agent speech). */
  consume(wordCount: number): void {
    this.consumed += Math.max(0, wordCount);
  }

  /** What `text` contributes once already-consumed words are dropped. */
  residual(text: string): string {
    return dropLeadingWords(text, this.consumed);
  }

  /** The provider closed a turn that never became an utterance. */
  endProviderTurn(): void {
    this.consumed = 0;
  }

  onInterim(text: string, now: number): AssemblerOut {
    const fresh = dropLeadingWords(text, this.consumed);
    if (!hasWords(fresh)) return {};
    this.interim = fresh;
    this.lastActivity = now;
    const holdCancelled = this.holdUntil !== null;
    this.holdUntil = null;
    return { display: this.display, holdCancelled };
  }

  onFinal(text: string, meta: FinalMeta, now: number): AssemblerOut {
    const fresh = dropLeadingWords(text, this.consumed);
    this.consumed = 0;
    this.interim = '';
    this.lastActivity = now;
    if (!hasWords(fresh)) {
      if (!this.held) return { discard: true };
      // An interim cancelled the hold but the provider then finalized nothing: resume waiting.
      if (this.holdUntil === null) this.holdUntil = now + this.holdFor(this.held, meta);
      return { display: this.display };
    }
    this.held = joinText(this.held, fresh);
    const hold = this.holdFor(this.held, meta);
    if (hold <= 0) return this.commit();
    this.holdUntil = now + hold;
    return { display: this.display };
  }

  tick(now: number): AssemblerOut {
    if (this.holdUntil !== null) return now >= this.holdUntil ? this.commit() : {};
    if (this.active && now - this.lastActivity >= this.profile.staleMs) return this.forceCommit();
    return {};
  }

  /** Tap-to-send (or stale provider): what is on screen is the utterance, now. */
  forceCommit(): AssemblerOut {
    const pendingWords = words(this.interim).length;
    if (!hasWords(this.display)) {
      this.reset();
      return { discard: true };
    }
    const out = this.commit();
    // The provider will still finalize the words we just sent: drop them when they arrive.
    this.consumed += pendingWords;
    return out;
  }

  /** The STT socket was replaced mid-utterance: keep what was heard as a prefix. */
  carryOver(now: number): void {
    this.held = this.display;
    this.interim = '';
    this.consumed = 0;
    this.holdUntil = null;
    this.lastActivity = now;
  }

  reset(): void {
    this.held = '';
    this.interim = '';
    this.holdUntil = null;
    this.consumed = 0;
  }

  private commit(): AssemblerOut {
    const text = this.display;
    this.held = '';
    this.interim = '';
    this.holdUntil = null;
    return hasWords(text) ? { commit: text } : { discard: true };
  }

  private holdFor(text: string, meta: FinalMeta): number {
    const p = this.profile;
    if (looksIncomplete(text)) return Math.max(p.incompleteHoldMs, p.alwaysHoldMs);
    if (p.alwaysHoldMs > 0) return p.alwaysHoldMs;
    if (p.uncertainHoldMs > 0) {
      const confident = endsWithTerminal(text) || (meta.turnProbability ?? 0) >= TURN_PROBABILITY_SEND;
      return confident ? 0 : p.uncertainHoldMs;
    }
    return 0;
  }
}
