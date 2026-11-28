/**
 * PCM playback on the AudioContext clock (docs/VOICE-V3.md §4).
 *
 * `PlaybackLedger` is the pure scheduling math (unit-tested): buffers go
 * back-to-back after a small jitter lead, `playedMs(utterance)` is exact from
 * the context clock, `stop()` freezes every utterance where it is.
 * `PcmPlayback` is the browser part: AudioBuffers (24 kHz on the default-rate
 * context), per-utterance gain for click-free stop, optional
 * MediaStreamDestination → <audio> route (iOS treats that as media playback).
 */
import { getVoiceOutput, isIosUserAgent, unlockVoiceOutput } from './audio-context';
import { int16ToFloat32, pcmDurationMs } from './pcm';

/** Lead before the first buffer of a run (and after an underrun), seconds. */
export const JITTER_LEAD_S = 0.06;
/** Small provider frames (Aura: 40 ms) are merged up to this before scheduling. */
const COALESCE_MS = 240;
const COALESCE_WAIT_MS = 60;
const STOP_FADE_S = 0.012;

interface Segment {
  start: number;
  wall: number;
  ms: number;
}

interface Track {
  segments: Segment[];
  /** Audio (ms) of segments that have fully played and were folded away. */
  playedBase: number;
  frozenMs: number | null;
  receivedMs: number;
}

export class PlaybackLedger {
  private tracks = new Map<string, Track>();
  private cancelled = new Set<string>();
  private cursor = 0;
  private rate = 1;

  setRate(rate: number): void {
    this.rate = rate > 0 ? rate : 1;
  }

  get playbackRate(): number {
    return this.rate;
  }

  isCancelled(utteranceId: string): boolean {
    return this.cancelled.has(utteranceId);
  }

  /** Reserves the slot for `ms` of audio; returns its start time (context seconds) or null if cancelled. */
  schedule(utteranceId: string, ms: number, now: number): number | null {
    if (this.cancelled.has(utteranceId)) return null;
    const track = this.track(utteranceId);
    if (track.frozenMs !== null) return null;
    const start = this.cursor > now + 0.001 ? this.cursor : now + JITTER_LEAD_S;
    const wall = ms / 1000 / this.rate;
    track.segments.push({ start, wall, ms });
    track.receivedMs += ms;
    this.cursor = start + wall;
    return start;
  }

  /** Milliseconds of this utterance's audio that have been played at context time `now`. */
  playedMs(utteranceId: string, now: number): number {
    const track = this.tracks.get(utteranceId);
    if (!track) return 0;
    if (track.frozenMs !== null) return track.frozenMs;
    while (track.segments.length && track.segments[0].start + track.segments[0].wall <= now) {
      track.playedBase += (track.segments.shift() as Segment).ms;
    }
    let played = track.playedBase;
    for (const s of track.segments) {
      if (now <= s.start) break;
      played += Math.min(1, (now - s.start) / s.wall) * s.ms;
    }
    return played;
  }

  receivedMs(utteranceId: string): number {
    return this.tracks.get(utteranceId)?.receivedMs ?? 0;
  }

  /** Scheduled audio that has not played yet (wall-clock ms). */
  bufferedMs(now: number): number {
    return Math.max(0, (this.cursor - now) * 1000);
  }

  isPlaying(now: number): boolean {
    return this.cursor > now + 0.0005;
  }

  /** When the next run of audio begins (for the "started" callback). */
  get endTime(): number {
    return this.cursor;
  }

  /** Freezes every utterance at `now`; `cancelIds` also refuse any audio that still arrives. */
  stop(now: number, cancelIds: readonly string[] = []): void {
    for (const [id, track] of this.tracks) {
      if (track.frozenMs !== null) continue;
      track.frozenMs = this.playedMs(id, now);
      track.segments = [];
    }
    for (const id of cancelIds) this.cancelled.add(id);
    this.cursor = now;
  }

  /**
   * Drops what is left of some utterances (their provider was lost) and leaves the
   * others playing. Their positions freeze at `now`; late audio for them is refused.
   */
  cancel(utteranceIds: readonly string[], now: number): void {
    for (const id of utteranceIds) {
      const track = this.tracks.get(id);
      if (track && track.frozenMs === null) {
        track.frozenMs = this.playedMs(id, now);
        track.segments = [];
      }
      this.cancelled.add(id);
    }
    let end = now;
    for (const track of this.tracks.values()) {
      const last = track.segments[track.segments.length - 1];
      if (last) end = Math.max(end, last.start + last.wall);
    }
    this.cursor = end;
  }

  private track(utteranceId: string): Track {
    let track = this.tracks.get(utteranceId);
    if (!track) {
      track = { segments: [], playedBase: 0, frozenMs: null, receivedMs: 0 };
      this.tracks.set(utteranceId, track);
      if (this.tracks.size > 24) this.tracks.delete(this.tracks.keys().next().value as string);
    }
    return track;
  }
}

export interface PlaybackOptions {
  /** Route through MediaStreamAudioDestinationNode → <audio>. Default: on for iOS user agents. */
  elementRoute?: boolean;
}

interface Pending {
  chunks: Int16Array[];
  samples: number;
  sampleRate: number;
}

export class PcmPlayback {
  private readonly ledger = new PlaybackLedger();
  private readonly output: AudioNode;
  private gains = new Map<string, GainNode>();
  private sources = new Map<AudioBufferSourceNode, string>();
  private pending = new Map<string, Pending>();
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private audible = false;
  private startedListeners = new Set<() => void>();
  private drainedListeners = new Set<() => void>();

  constructor(
    private readonly ctx: AudioContext,
    options: PlaybackOptions = {},
  ) {
    this.output = getVoiceOutput(ctx, options.elementRoute ?? isIosUserAgent()).node;
    this.unlock();
  }

  /** iOS: (re)start the output element; call from a tap when possible. */
  unlock(): void {
    unlockVoiceOutput(this.ctx);
  }

  onStarted(fn: () => void): () => void {
    this.startedListeners.add(fn);
    return () => this.startedListeners.delete(fn);
  }

  onDrained(fn: () => void): () => void {
    this.drainedListeners.add(fn);
    return () => this.drainedListeners.delete(fn);
  }

  /** Client-side speed for whatever the vendor did not apply (changes pitch slightly). */
  setRate(rate: number): void {
    this.ledger.setRate(Math.min(1.5, Math.max(0.75, rate)));
  }

  enqueue(utteranceId: string, pcm: Int16Array, sampleRate: number): void {
    if (!pcm.length || this.ledger.isCancelled(utteranceId)) return;
    let p = this.pending.get(utteranceId);
    if (!p) {
      p = { chunks: [], samples: 0, sampleRate };
      this.pending.set(utteranceId, p);
    }
    p.chunks.push(pcm);
    p.samples += pcm.length;
    const starving = this.ledger.bufferedMs(this.ctx.currentTime) < COALESCE_MS;
    if (starving || pcmDurationMs(p.samples, sampleRate) >= COALESCE_MS) {
      this.flushPending();
    } else if (!this.pendingTimer) {
      this.pendingTimer = setTimeout(() => this.flushPending(), COALESCE_WAIT_MS);
    }
  }

  playedMs(utteranceId: string): number {
    return this.ledger.playedMs(utteranceId, this.ctx.currentTime);
  }

  bufferedMs(): number {
    return this.ledger.bufferedMs(this.ctx.currentTime);
  }

  isPlaying(): boolean {
    return this.audible;
  }

  /** Stops every scheduled source now and drops queued audio; `cancelIds` stay muted for good. */
  stop(cancelIds: readonly string[] = []): void {
    const now = this.ctx.currentTime;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.pendingTimer = null;
    this.startTimer = null;
    this.drainTimer = null;
    this.pending.clear();
    this.ledger.stop(now, cancelIds);
    for (const gain of this.gains.values()) {
      try {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0, now + STOP_FADE_S);
      } catch {
        /* context closed */
      }
    }
    for (const source of this.sources.keys()) {
      source.onended = null;
      try {
        source.stop(now + STOP_FADE_S + 0.003);
      } catch {
        /* never started */
      }
    }
    const gains = [...this.gains.values()];
    setTimeout(() => gains.forEach((g) => g.disconnect()), 100);
    this.sources.clear();
    this.gains.clear();
    this.setAudible(false);
  }

  /** Stops only these utterances (their provider was lost); anything else keeps playing. */
  cancel(utteranceIds: readonly string[]): void {
    if (!utteranceIds.length) return;
    const now = this.ctx.currentTime;
    const ids = new Set(utteranceIds);
    for (const id of ids) this.pending.delete(id);
    this.ledger.cancel(utteranceIds, now);
    for (const id of ids) {
      const gain = this.gains.get(id);
      if (!gain) continue;
      try {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0, now + STOP_FADE_S);
      } catch {
        /* context closed */
      }
      this.gains.delete(id);
      setTimeout(() => gain.disconnect(), 100);
    }
    for (const [source, id] of [...this.sources]) {
      if (!ids.has(id)) continue;
      source.onended = null;
      try {
        source.stop(now + STOP_FADE_S + 0.003);
      } catch {
        /* never started */
      }
      this.sources.delete(source);
    }
    this.checkDrained();
  }

  dispose(): void {
    this.stop();
    this.startedListeners.clear();
    this.drainedListeners.clear();
  }

  private flushPending(): void {
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
    for (const [utteranceId, p] of this.pending) {
      const merged = new Int16Array(p.samples);
      let at = 0;
      for (const chunk of p.chunks) {
        merged.set(chunk, at);
        at += chunk.length;
      }
      this.scheduleBuffer(utteranceId, merged, p.sampleRate);
    }
    this.pending.clear();
  }

  private scheduleBuffer(utteranceId: string, pcm: Int16Array, sampleRate: number): void {
    const now = this.ctx.currentTime;
    const start = this.ledger.schedule(utteranceId, pcmDurationMs(pcm.length, sampleRate), now);
    if (start === null) return;
    const buffer = this.ctx.createBuffer(1, pcm.length, sampleRate);
    buffer.getChannelData(0).set(int16ToFloat32(pcm));
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = this.ledger.playbackRate;
    source.connect(this.gainFor(utteranceId));
    source.onended = () => {
      this.sources.delete(source);
      this.checkDrained();
    };
    this.sources.set(source, utteranceId);
    source.start(start);
    if (!this.audible && !this.startTimer) {
      this.startTimer = setTimeout(() => {
        this.startTimer = null;
        if (this.ledger.isPlaying(this.ctx.currentTime)) this.setAudible(true);
      }, Math.max(0, (start - now) * 1000));
    }
  }

  private gainFor(utteranceId: string): GainNode {
    let gain = this.gains.get(utteranceId);
    if (!gain) {
      gain = this.ctx.createGain();
      gain.connect(this.output);
      this.gains.set(utteranceId, gain);
      if (this.gains.size > 6) {
        const oldest = this.gains.keys().next().value as string;
        this.gains.delete(oldest); // still connected until its sources end
      }
    }
    return gain;
  }

  /**
   * "Nothing is audible any more" once the ledger has run out. The clock the page
   * sees can trail the audio thread by a few milliseconds, so the last source's
   * `ended` may arrive while the ledger still shows a sliver of audio: look again
   * when that sliver is over instead of staying "speaking" forever.
   */
  private checkDrained(): void {
    if (!this.audible || this.pending.size) return;
    const now = this.ctx.currentTime;
    if (!this.ledger.isPlaying(now)) {
      this.setAudible(false);
      return;
    }
    if (this.drainTimer) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.checkDrained();
    }, this.ledger.bufferedMs(now) + 4);
  }

  private setAudible(on: boolean): void {
    if (this.audible === on) return;
    this.audible = on;
    for (const fn of on ? this.startedListeners : this.drainedListeners) fn();
  }
}
