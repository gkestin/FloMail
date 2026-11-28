/**
 * Audio time ↔ characters for ONE TTS utterance (docs/VOICE-V3.md §3.5).
 *
 *  - exact:    ElevenLabs sends per-character start/duration with the audio.
 *  - estimate: no timestamps (Aura, speechSynthesis). Sync marks ("the first N
 *    characters take M ms") are exact anchors; in between, time is spread by a
 *    simple weight model (punctuation = pause); past the last anchor a running
 *    rate is used, kept a little slow so captions do not lead the audio.
 * Pure; the caller supplies the played position.
 */
import type { TtsAlignment } from './tts/types';

/** Weight units per second at normal speed (≈ 14 characters/s with pauses). Deliberately conservative. */
export const DEFAULT_WEIGHT_RATE = 16;
/** How far ahead of `aligned` we look for the character an alignment entry refers to. */
const ALIGN_LOOKAHEAD = 12;

export function charWeight(ch: string): number {
  if (ch === '.' || ch === '!' || ch === '?' || ch === '…' || ch === '\n') return 7;
  if (ch === ',' || ch === ';' || ch === ':' || ch === '—' || ch === '–') return 3.5;
  return 1;
}

interface Anchor {
  chars: number;
  ms: number;
}

/** Largest n in [0, length] such that every i < n satisfies values[i] <= limit (values non-decreasing). */
function countAtMost(values: readonly number[], length: number, limit: number): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] <= limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class UtteranceTimeline {
  /** Everything fed to the TTS for this utterance, in order. */
  speech = '';
  receivedMs = 0;
  /** The provider delivered all audio. */
  done = false;
  /** The provider died: stop waiting for audio, show the text. */
  failed = false;
  cancelled = false;
  /** Played to the end: positions no longer depend on the playback clock (which forgets old utterances). */
  sealed = false;
  /** How many characters were already written to the echo log. */
  logged = 0;
  /** When the first text of this utterance went to the provider (stall watchdog). */
  fedAt: number | null = null;
  /** Audio (or self-clocked play time) on hand when text was last fed: no growth since = the provider is not answering. */
  heardAtFeed = 0;
  /**
   * The provider was lost mid-utterance: characters before this offset were played to the
   * end of their sentence, the rest was handed to the next voice. Positions freeze here.
   */
  lostAt: number | null = null;
  private cum: number[] = [0];
  private starts: number[] = [];
  private ends: number[] = [];
  private aligned = 0;
  private anchors: Anchor[] = [{ chars: 0, ms: 0 }];

  constructor(
    readonly id: string,
    /** Weight units per second for the estimate (already scaled by speaking speed). */
    private rate: number,
    readonly exact: boolean,
  ) {}

  /** Appends text sent to the TTS; returns its offset within the utterance. */
  feed(text: string): number {
    const offset = this.speech.length;
    this.speech += text;
    for (const ch of text) this.cum.push(this.cum[this.cum.length - 1] + charWeight(ch));
    // `for…of` walks code points; keep `cum` indexed by UTF-16 units like `speech`.
    while (this.cum.length < this.speech.length + 1) this.cum.push(this.cum[this.cum.length - 1]);
    return offset;
  }

  addAudio(ms: number): void {
    this.receivedMs += ms;
  }

  /**
   * Maps alignment characters onto `speech` in order. Vendors may add a stray
   * space (the context-opening " "), collapse whitespace, drop or rewrite a
   * character: whitespace only ever matches the current position, other
   * characters are searched a few positions ahead, and anything unmatched
   * simply takes the next slot so the two sequences cannot drift apart.
   */
  addAlignment(a: TtsAlignment): void {
    for (let k = 0; k < a.chars.length; k++) {
      if (this.aligned >= this.speech.length) break;
      const ch = a.chars[k];
      const last = this.aligned > 0 ? this.starts[this.aligned - 1] : 0;
      const start = Math.max(last, a.startMs[k] ?? last);
      const end = start + (a.durMs[k] ?? 0);
      if (/^\s*$/.test(ch)) {
        if (/\s/.test(this.speech[this.aligned])) this.place(this.aligned, start, end);
        continue;
      }
      const limit = Math.min(this.speech.length, this.aligned + ALIGN_LOOKAHEAD);
      let at = -1;
      for (let p = this.aligned; p < limit && at < 0; p++) if (this.speech[p] === ch) at = p;
      for (let p = this.aligned; p < limit && at < 0; p++) if (this.speech[p].toLowerCase() === ch.toLowerCase()) at = p;
      if (at < 0) {
        // Rewritten character: it stands for the next non-space character of our text.
        at = this.aligned;
        while (at < this.speech.length - 1 && /\s/.test(this.speech[at])) at += 1;
      }
      this.place(at, start, end);
    }
  }

  /** Records the timing of `speech[at]`; characters skipped on the way start with it. */
  private place(at: number, start: number, end: number): void {
    for (let p = this.aligned; p < at; p++) {
      this.starts[p] = start;
      this.ends[p] = start;
    }
    this.starts[at] = start;
    this.ends[at] = end;
    this.aligned = at + 1;
  }

  /** Sync mark: the first `chars` characters correspond to the first `ms` of audio. */
  addAnchor(chars: number, ms: number): void {
    const last = this.anchors[this.anchors.length - 1];
    const c = Math.min(chars, this.speech.length);
    if (c <= last.chars || ms <= last.ms) return;
    this.anchors.push({ chars: c, ms });
  }

  /**
   * All audio has arrived. Without alignment the total duration is now an exact
   * anchor; returns the measured weight rate (to improve the next estimate).
   */
  finish(): number | null {
    this.done = true;
    if (this.exact || this.failed || this.cancelled || this.lostAt !== null) return null;
    if (this.receivedMs <= 0) return null;
    this.addAnchor(this.speech.length, this.receivedMs);
    return this.receivedMs >= 800 ? this.cum[this.speech.length] / (this.receivedMs / 1000) : null;
  }

  /** Characters whose timing the provider has delivered (alignment only). */
  get alignedChars(): number {
    return this.aligned;
  }

  /**
   * Characters whose audio has (at most) arrived. Exact with alignment; without
   * timestamps a liberal bound — nobody speaks faster than `maxCharsPerSec` — so
   * the feeder can never wait for audio that is already here.
   */
  coveredChars(heardMs: number, maxCharsPerSec: number): number {
    if (this.exact) return this.aligned;
    return Math.min(this.speech.length, Math.floor((heardMs / 1000) * maxCharsPerSec));
  }

  /** Every received sample has been played (or will never come). */
  finishedAt(playedMs: number): boolean {
    if (this.sealed || this.failed || this.cancelled || this.lostAt !== null) return true;
    if (this.done && playedMs >= this.receivedMs - 30) this.sealed = true;
    return this.sealed;
  }

  /** Number of characters whose audio has STARTED by `playedMs` (caption reveal). */
  startedBy(playedMs: number): number {
    const total = this.speech.length;
    if (this.lostAt !== null) return this.lostAt;
    if (this.failed || this.sealed) return total;
    if (this.done && playedMs >= this.receivedMs - 30) return total;
    if (playedMs <= 0) return 0;
    if (this.exact) return countAtMost(this.starts, this.aligned, playedMs);
    return Math.min(total, this.estimate(playedMs));
  }

  /** Number of characters whose audio has ENDED by `playedMs` (what was actually heard). */
  endedBy(playedMs: number): number {
    if (this.lostAt !== null) return this.lostAt;
    if (this.sealed || (this.done && playedMs >= this.receivedMs - 30)) return this.speech.length;
    if (playedMs <= 0) return 0;
    if (this.exact) {
      let n = countAtMost(this.starts, this.aligned, playedMs);
      while (n > 0 && this.ends[n - 1] > playedMs) n -= 1;
      return n;
    }
    return Math.max(0, Math.min(this.speech.length, this.estimate(playedMs)) - 1);
  }

  private estimate(playedMs: number): number {
    let i = this.anchors.length - 1;
    while (i > 0 && this.anchors[i].ms > playedMs) i -= 1;
    const lo = this.anchors[i];
    const hi = this.anchors[i + 1];
    const base = this.cum[lo.chars];
    const target = hi
      ? base + ((this.cum[hi.chars] - base) * (playedMs - lo.ms)) / (hi.ms - lo.ms)
      : base + ((playedMs - lo.ms) / 1000) * this.rate;
    // A character has started once the weight before it is covered.
    const n = countAtMost(this.cum, this.speech.length + 1, target);
    return Math.max(lo.chars, Math.min(hi ? hi.chars : this.speech.length, n));
  }
}
