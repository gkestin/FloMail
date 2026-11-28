/**
 * PCM playback on the AudioContext clock (docs/VOICE-V3.md §4, docs/VOICE-UX.md L17–L20, §8).
 *
 * `PlaybackLedger` is the pure scheduling math (unit-tested): buffers go
 * back-to-back after a small jitter lead, `playedMs(track)` is exact from the
 * context clock, `stop()` freezes every track where it is. A track may ask for
 * silence before its first sample (`gapBefore`: ITEM_GAP after an ack) and a
 * zero-length `mark` holds a place in the schedule (a cue with no sound).
 *
 * `PcmPlayback` is the browser part:
 *
 *   per-utterance gain ─┐
 *   earcon bus ─────────┼─► master gain (duck / restore) ─► output
 *                       │                                    (ctx.destination, or iOS: MediaStream → <audio>)
 *
 * Earcons are PCM scheduled on the same ledger as speech, so they never collide
 * with a sentence and follow the same route. Speed is NEVER applied here:
 * `playbackRate` is pinned to 1 (it changes pitch, VOICE-V3 §9.8); the vendor
 * synthesizes at the requested speed.
 *
 * Boundaries ("this track starts now") are delivered from the SCHEDULED start
 * time, corrected for output latency, plus a small late bias (L20: picture
 * follows sound, never early). Positions reported to captions are corrected the
 * same way (`playedMs` = what has been heard).
 */
import { getVoiceOutput, isIosUserAgent, unlockVoiceOutput } from './audio-context';
import { EARCON_LEVEL, renderEarcon, type EarconName } from './earcons';
import { int16ToFloat32, pcmDurationMs } from './pcm';

/** Lead before the first buffer of a run (and after an underrun), seconds. */
export const JITTER_LEAD_S = 0.06;
/** Small provider frames (Aura: 40 ms) are merged up to this before scheduling. */
const COALESCE_MS = 240;
const COALESCE_WAIT_MS = 60;
const STOP_FADE_S = 0.012;
/** Master gain while the user may be starting to talk (L17). */
export const DUCK_LEVEL = 0.25;
/** setTargetAtTime constants: ≥ 95 % of the way in 3τ (duck within 150 ms; restore gently). */
export const DUCK_TAU_S = 0.04;
export const RESTORE_TAU_S = 0.12;
/** Boundary callbacks fire this much after the audio is heard: late, never early (L20: −45/+125 ms). */
export const BOUNDARY_BIAS_MS = 40;
/**
 * Output latency when the context cannot tell (Safari has no `outputLatency`; the
 * iOS <audio> route adds its own element pipeline). Rough, deliberately on the late side.
 */
export const FALLBACK_LATENCY_MS = { iosElement: 120, ios: 60, android: 80, desktop: 30 } as const;
const MAX_TRACKS = 48;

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
  /** Context time of the first sample (null until something was scheduled). */
  firstStart: number | null;
  /** Earcon / marker track: not speech (does not make the agent "audible"). */
  cue: boolean;
}

export class PlaybackLedger {
  private tracks = new Map<string, Track>();
  private cancelled = new Set<string>();
  /** End of the last scheduled audio (context s); may lie in the past. */
  private cursor = 0;
  /** End of the last scheduled SPEECH (cue tracks excluded). */
  private speechEnd = 0;
  /** Silence (s) a track wants before its first sample. */
  private gaps = new Map<string, number>();

  isCancelled(trackId: string): boolean {
    return this.cancelled.has(trackId);
  }

  /** `ms` of silence after whatever is scheduled before this track's first sample. */
  gapBefore(trackId: string, ms: number): void {
    if (ms > 0) this.gaps.set(trackId, ms / 1000);
    else this.gaps.delete(trackId);
  }

  /** Where audio for `trackId` would start if it were scheduled at context time `now`. */
  nextStart(trackId: string, now: number): number {
    let start = this.cursor > now + 0.001 ? this.cursor : now + JITTER_LEAD_S;
    const track = this.tracks.get(trackId);
    const gap = !track || track.firstStart === null ? this.gaps.get(trackId) ?? 0 : 0;
    if (gap > 0) start = Math.max(start, this.cursor + gap);
    return start;
  }

  /** Reserves the slot for `ms` of audio; returns its start time (context seconds) or null if cancelled. */
  schedule(trackId: string, ms: number, now: number, options: { cue?: boolean } = {}): number | null {
    if (this.cancelled.has(trackId)) return null;
    const track = this.track(trackId, !!options.cue);
    if (track.frozenMs !== null) return null;
    const start = this.nextStart(trackId, now);
    const wall = ms / 1000;
    track.segments.push({ start, wall, ms });
    track.receivedMs += ms;
    if (track.firstStart === null) {
      track.firstStart = start;
      this.gaps.delete(trackId);
    }
    this.cursor = start + wall;
    if (!track.cue) this.speechEnd = Math.max(this.speechEnd, this.cursor);
    return start;
  }

  /** A zero-length marker at the end of the schedule (after its gap). Returns its time. */
  mark(trackId: string, now: number): number | null {
    return this.schedule(trackId, 0, now, { cue: true });
  }

  /** Context time of the track's first sample (null: nothing scheduled yet). */
  firstStart(trackId: string): number | null {
    return this.tracks.get(trackId)?.firstStart ?? null;
  }

  /** Milliseconds of this track's audio that have been played at context time `now`. */
  playedMs(trackId: string, now: number): number {
    const track = this.tracks.get(trackId);
    if (!track) return 0;
    if (track.frozenMs !== null) return track.frozenMs;
    while (track.segments.length && track.segments[0].start + track.segments[0].wall <= now) {
      track.playedBase += (track.segments.shift() as Segment).ms;
    }
    let played = track.playedBase;
    for (const s of track.segments) {
      if (now <= s.start) break;
      played += s.wall > 0 ? Math.min(1, (now - s.start) / s.wall) * s.ms : 0;
    }
    return played;
  }

  receivedMs(trackId: string): number {
    return this.tracks.get(trackId)?.receivedMs ?? 0;
  }

  /** Scheduled speech that has not played yet (wall-clock ms). */
  bufferedMs(now: number): number {
    return Math.max(0, (this.speechEnd - now) * 1000);
  }

  /** Speech is scheduled past `now` (earcons alone do not count). */
  isPlaying(now: number): boolean {
    return this.speechEnd > now + 0.0005;
  }

  /** End of everything scheduled (speech, earcons, markers). */
  get endTime(): number {
    return this.cursor;
  }

  /** Freezes every track at `now`; `cancelIds` also refuse any audio that still arrives. */
  stop(now: number, cancelIds: readonly string[] = []): void {
    for (const [id, track] of this.tracks) {
      if (track.frozenMs !== null) continue;
      track.frozenMs = this.playedMs(id, now);
      track.segments = [];
    }
    for (const id of cancelIds) this.cancelled.add(id);
    this.gaps.clear();
    this.cursor = now;
    this.speechEnd = Math.min(this.speechEnd, now);
  }

  /**
   * Drops what is left of some tracks (their provider was lost) and leaves the
   * others playing. Their positions freeze at `now`; late audio for them is refused.
   */
  cancel(trackIds: readonly string[], now: number): void {
    for (const id of trackIds) {
      const track = this.tracks.get(id);
      if (track && track.frozenMs === null) {
        track.frozenMs = this.playedMs(id, now);
        track.segments = [];
      }
      this.cancelled.add(id);
    }
    let end = now;
    let speech = now;
    for (const track of this.tracks.values()) {
      const last = track.segments[track.segments.length - 1];
      if (!last) continue;
      end = Math.max(end, last.start + last.wall);
      if (!track.cue) speech = Math.max(speech, last.start + last.wall);
    }
    this.cursor = end;
    this.speechEnd = Math.min(this.speechEnd, speech);
  }

  private track(trackId: string, cue: boolean): Track {
    let track = this.tracks.get(trackId);
    if (!track) {
      track = { segments: [], playedBase: 0, frozenMs: null, receivedMs: 0, firstStart: null, cue };
      this.tracks.set(trackId, track);
      if (this.tracks.size > MAX_TRACKS) this.tracks.delete(this.tracks.keys().next().value as string);
    }
    return track;
  }
}

export interface PlaybackOptions {
  /** Route through MediaStreamAudioDestinationNode → <audio>. Default: on for iOS user agents. */
  elementRoute?: boolean;
  /** Output latency (ms) to assume when the context cannot report it. Default: per platform. */
  fallbackLatencyMs?: number;
}

interface Pending {
  chunks: Int16Array[];
  samples: number;
  sampleRate: number;
}

/** A track's first sample is being heard (or was cut before it could be). */
export interface TrackStart {
  trackId: string;
  /** Context time of the first sample. */
  at: number;
  /** The audio was stopped before it was heard: delivered at once. */
  cut: boolean;
}

/** Why playback stopped on its own: the <audio> element was paused (route change, call) or the context was interrupted. */
export type OutputInterruption = 'element_paused' | 'context_interrupted';

export function platformLatencyMs(elementRoute: boolean): number {
  if (typeof navigator === 'undefined') return FALLBACK_LATENCY_MS.desktop;
  if (isIosUserAgent()) return elementRoute ? FALLBACK_LATENCY_MS.iosElement : FALLBACK_LATENCY_MS.ios;
  if (/Android/i.test(navigator.userAgent)) return FALLBACK_LATENCY_MS.android;
  return FALLBACK_LATENCY_MS.desktop;
}

interface Boundary {
  timer: ReturnType<typeof setTimeout>;
  fire: (cut: boolean) => void;
}

export class PcmPlayback {
  private readonly ledger = new PlaybackLedger();
  private readonly output: AudioNode;
  private readonly element: HTMLAudioElement | null;
  private readonly master: GainNode;
  private readonly earconBus: GainNode;
  private gains = new Map<string, GainNode>();
  private sources = new Map<AudioBufferSourceNode, string>();
  private pending = new Map<string, Pending>();
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private audible = false;
  private ducked = false;
  private startedListeners = new Set<() => void>();
  private drainedListeners = new Set<() => void>();
  private trackStartListeners = new Set<(start: TrackStart) => void>();
  private interruptedListeners = new Set<(why: OutputInterruption) => void>();
  private boundaries = new Map<number, Boundary>();
  private boundarySeq = 0;
  private disposed = false;
  /** Recent schedule (dev harness / E2E: silences and heard times are measured from it). */
  private log: Array<{ trackId: string; start: number; ms: number; cue: boolean; earcon?: EarconName }> = [];

  constructor(
    private readonly ctx: AudioContext,
    private readonly options: PlaybackOptions = {},
  ) {
    const out = getVoiceOutput(ctx, options.elementRoute ?? isIosUserAgent());
    this.output = out.node;
    this.element = out.element;
    this.master = ctx.createGain();
    this.master.connect(this.output);
    this.earconBus = ctx.createGain();
    this.earconBus.gain.value = EARCON_LEVEL;
    this.earconBus.connect(this.master);
    this.element?.addEventListener?.('pause', this.onElementPause);
    (ctx as unknown as EventTarget).addEventListener?.('statechange', this.onContextState);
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

  /** A track's first sample is heard (fired from its scheduled time + output latency + bias). */
  onTrackStart(fn: (start: TrackStart) => void): () => void {
    this.trackStartListeners.add(fn);
    return () => this.trackStartListeners.delete(fn);
  }

  /** The platform took the audio away (headphones unplugged, call, Siri). */
  onInterrupted(fn: (why: OutputInterruption) => void): () => void {
    this.interruptedListeners.add(fn);
    return () => this.interruptedListeners.delete(fn);
  }

  /**
   * Output latency in ms: the context's own figure when it has one and the <audio>
   * route is off (that route adds a media pipeline the context does not see), else
   * a per-platform constant.
   */
  latencyMs(): number {
    if (!this.element) {
      const out = (this.ctx as { outputLatency?: number }).outputLatency;
      const base = (this.ctx as { baseLatency?: number }).baseLatency;
      if (typeof out === 'number' && out > 0) return (out + (typeof base === 'number' && base > 0 ? base : 0)) * 1000;
    }
    return this.options.fallbackLatencyMs ?? platformLatencyMs(!!this.element);
  }

  /** Context time whose samples are reaching the ear now. */
  private heardTime(): number {
    return this.ctx.currentTime - this.latencyMs() / 1000;
  }

  /** `ms` of silence after everything scheduled so far before this track's first sample. */
  gapBefore(trackId: string, ms: number): void {
    this.ledger.gapBefore(trackId, ms);
  }

  enqueue(trackId: string, pcm: Int16Array, sampleRate: number): void {
    if (!pcm.length || this.ledger.isCancelled(trackId)) return;
    let p = this.pending.get(trackId);
    if (!p) {
      p = { chunks: [], samples: 0, sampleRate };
      this.pending.set(trackId, p);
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

  /**
   * A cue in the schedule: after everything scheduled so far (and `gapMs` of
   * silence), play `earcon` — or, with none, hold a zero-length place. Its
   * TrackStart fires when it is heard. Returns its context start time.
   */
  cue(trackId: string, options: { earcon?: EarconName; gapMs?: number } = {}): number | null {
    if (this.disposed) return null;
    this.flushPending();
    this.ledger.gapBefore(trackId, options.gapMs ?? 0);
    const now = this.ctx.currentTime;
    if (!options.earcon) {
      const at = this.ledger.mark(trackId, now);
      if (at !== null) {
        this.record({ trackId, start: at, ms: 0, cue: true });
        this.announceStart(trackId, at);
      }
      return at;
    }
    const rate = this.ctx.sampleRate || 48_000;
    const pcm = renderEarcon(options.earcon, rate);
    const ms = (pcm.length / rate) * 1000;
    const start = this.ledger.schedule(trackId, ms, now, { cue: true });
    if (start === null) return null;
    this.record({ trackId, start, ms, cue: true, earcon: options.earcon });
    try {
      const buffer = this.ctx.createBuffer(1, pcm.length, rate);
      buffer.getChannelData(0).set(pcm);
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = 1;
      source.connect(this.earconBus);
      source.onended = () => this.sources.delete(source);
      this.sources.set(source, trackId);
      source.start(start);
    } catch {
      /* context closed */
    }
    this.announceStart(trackId, start);
    return start;
  }

  /** Context time of the track's first sample (null: nothing scheduled yet). */
  firstStart(trackId: string): number | null {
    return this.ledger.firstStart(trackId);
  }

  /**
   * Dev: the recent schedule (context seconds) and the clock to map it to
   * performance.now(): heard at perf + (start − ctxTime) × 1000 + latencyMs.
   */
  scheduleLog(): { entries: Array<{ trackId: string; start: number; ms: number; cue: boolean; earcon?: EarconName }>; ctxTime: number; perf: number; latencyMs: number } {
    return { entries: this.log.slice(), ctxTime: this.ctx.currentTime, perf: typeof performance !== 'undefined' ? performance.now() : 0, latencyMs: this.latencyMs() };
  }

  private record(entry: { trackId: string; start: number; ms: number; cue: boolean; earcon?: EarconName }): void {
    this.log.push(entry);
    if (this.log.length > 400) this.log.splice(0, this.log.length - 400);
  }

  /** Milliseconds of this track that have been HEARD (output latency removed). */
  playedMs(trackId: string): number {
    return this.ledger.playedMs(trackId, this.heardTime());
  }

  bufferedMs(): number {
    return this.ledger.bufferedMs(this.ctx.currentTime);
  }

  isPlaying(): boolean {
    return this.audible;
  }

  get isDucked(): boolean {
    return this.ducked;
  }

  /** L17: the user may be starting to talk — speech (and earcons) down to `level` within ~150 ms. */
  duck(level = DUCK_LEVEL): void {
    this.ramp(level, DUCK_TAU_S);
    this.ducked = true;
  }

  /** Nothing was admitted: back to full volume. */
  restore(): void {
    if (!this.ducked) return;
    this.ramp(1, RESTORE_TAU_S);
    this.ducked = false;
  }

  /**
   * Calls `fn(cut)` when audio scheduled at context time `at` is heard (output
   * latency + BOUNDARY_BIAS_MS). `stop()` delivers pending ones at once with
   * `cut = true`. Returns a canceller.
   */
  at(at: number, fn: (cut: boolean) => void): () => void {
    const id = ++this.boundarySeq;
    const delay = Math.max(0, (at - this.ctx.currentTime) * 1000 + this.latencyMs() + BOUNDARY_BIAS_MS);
    const fire = (cut: boolean): void => {
      const b = this.boundaries.get(id);
      if (!b) return;
      clearTimeout(b.timer);
      this.boundaries.delete(id);
      fn(cut);
    };
    this.boundaries.set(id, { timer: setTimeout(() => fire(false), delay), fire });
    return () => {
      const b = this.boundaries.get(id);
      if (b) clearTimeout(b.timer);
      this.boundaries.delete(id);
    };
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
    // Whatever was waiting to be "heard" never will be: tell its owners now (a pending card swap still happens).
    for (const b of [...this.boundaries.values()]) b.fire(true);
    // The stop fade runs on the per-utterance gains; the master comes back once it is over.
    if (this.ducked) {
      try {
        this.master.gain.cancelScheduledValues(now);
        this.master.gain.setValueAtTime(1, now + STOP_FADE_S + 0.01);
      } catch {
        /* context closed */
      }
      this.ducked = false;
    }
    this.setAudible(false);
  }

  /** Stops only these tracks (their provider was lost); anything else keeps playing. */
  cancel(trackIds: readonly string[]): void {
    if (!trackIds.length) return;
    const now = this.ctx.currentTime;
    const ids = new Set(trackIds);
    for (const id of ids) this.pending.delete(id);
    this.ledger.cancel(trackIds, now);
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
    this.disposed = true;
    this.element?.removeEventListener?.('pause', this.onElementPause);
    (this.ctx as unknown as EventTarget).removeEventListener?.('statechange', this.onContextState);
    try {
      this.earconBus.disconnect();
      this.master.disconnect();
    } catch {
      /* already disconnected */
    }
    this.startedListeners.clear();
    this.drainedListeners.clear();
    this.trackStartListeners.clear();
    this.interruptedListeners.clear();
  }

  private ramp(level: number, tau: number): void {
    const now = this.ctx.currentTime;
    const g = this.master.gain;
    try {
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.setTargetAtTime(level, now, tau);
    } catch {
      /* context closed */
    }
  }

  private flushPending(): void {
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
    for (const [trackId, p] of this.pending) {
      const merged = new Int16Array(p.samples);
      let at = 0;
      for (const chunk of p.chunks) {
        merged.set(chunk, at);
        at += chunk.length;
      }
      this.scheduleBuffer(trackId, merged, p.sampleRate);
    }
    this.pending.clear();
  }

  private scheduleBuffer(trackId: string, pcm: Int16Array, sampleRate: number): void {
    const now = this.ctx.currentTime;
    const first = this.ledger.firstStart(trackId) === null;
    const ms = pcmDurationMs(pcm.length, sampleRate);
    const start = this.ledger.schedule(trackId, ms, now);
    if (start === null) return;
    this.record({ trackId, start, ms, cue: false });
    const buffer = this.ctx.createBuffer(1, pcm.length, sampleRate);
    buffer.getChannelData(0).set(int16ToFloat32(pcm));
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    // Speed comes from the vendor (pitch-safe), never from resampling here.
    source.playbackRate.value = 1;
    source.connect(this.gainFor(trackId));
    source.onended = () => {
      this.sources.delete(source);
      this.checkDrained();
    };
    this.sources.set(source, trackId);
    source.start(start);
    if (first) this.announceStart(trackId, start);
    if (!this.audible && !this.startTimer) {
      this.startTimer = setTimeout(() => {
        this.startTimer = null;
        if (this.ledger.isPlaying(this.ctx.currentTime)) this.setAudible(true);
      }, Math.max(0, (start - now) * 1000));
    }
  }

  private announceStart(trackId: string, at: number): void {
    if (!this.trackStartListeners.size) return;
    this.at(at, (cut) => {
      for (const fn of [...this.trackStartListeners]) fn({ trackId, at, cut });
    });
  }

  private gainFor(trackId: string): GainNode {
    let gain = this.gains.get(trackId);
    if (!gain) {
      gain = this.ctx.createGain();
      gain.connect(this.master);
      this.gains.set(trackId, gain);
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

  private interrupted(why: OutputInterruption): void {
    if (this.disposed) return;
    for (const fn of [...this.interruptedListeners]) fn(why);
  }

  /** iOS pauses the stream-fed <audio> on a route change (headphones out) or a call: that is an interruption. */
  private readonly onElementPause = (): void => this.interrupted('element_paused');

  private readonly onContextState = (): void => {
    if ((this.ctx.state as string) === 'interrupted') this.interrupted('context_interrupted');
  };
}
