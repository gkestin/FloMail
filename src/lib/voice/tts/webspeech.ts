/**
 * Browser speechSynthesis — the last-resort voice. It plays audio itself, so
 * the adapter is its own playback clock; `onboundary` (where the voice
 * supports it) gives word-level sync marks for the captions.
 */
import type { TtsGrant } from '../contract';
import { Emitter, VoiceProviderError } from '../emitter';
import type { TtsAdapter, TtsClock, TtsEvents } from './types';

export interface SynthUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onboundary: ((ev: { charIndex: number; name?: string }) => void) | null;
}
export interface SynthLike {
  speak(u: SynthUtteranceLike): void;
  cancel(): void;
}
export interface SynthDeps {
  synth: SynthLike | null;
  createUtterance(text: string): SynthUtteranceLike;
  now(): number;
}

function browserDeps(): SynthDeps {
  const has = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
  return {
    synth: has ? (window.speechSynthesis as unknown as SynthLike) : null,
    createUtterance: (text) => new SpeechSynthesisUtterance(text) as unknown as SynthUtteranceLike,
    now: () => performance.now(),
  };
}

export function webSpeechTtsSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

interface Run {
  id: string;
  /** Characters of sentences that finished speaking. */
  doneChars: number;
  queued: number;
  ended: boolean;
  startedAt: number | null;
  stoppedAt: number | null;
}

export class WebSpeechTts implements TtsAdapter {
  readonly provider = 'webspeech' as const;
  readonly hasAlignment = false;
  private readonly events = new Emitter<TtsEvents>();
  private readonly deps: SynthDeps;
  private lang = 'en-US';
  private rate = 1;
  private connected = false;
  private current: Run | null = null;
  private runs = new Map<string, Run>();
  private speaking = 0;
  /** Sentences handed to the browser and not finished (this generation). */
  private queued = 0;
  /** The browser started speaking and still has queued sentences: between two of them it is still talking. */
  private flowing = false;
  /** Held until they finish: Chrome can garbage-collect a queued utterance and then never fire its `end`. */
  private held = new Set<SynthUtteranceLike>();
  private generation = 0;

  readonly clock: TtsClock = {
    playedMs: (id) => {
      const run = this.runs.get(id);
      if (!run || run.startedAt === null) return 0;
      return (run.stoppedAt ?? this.deps.now()) - run.startedAt;
    },
    // Each sentence is its own browser utterance: the few ms between one's end and the next one's start
    // are not the voice stopping (that flipped the state to "thinking" between every two sentences, and
    // let the mic and the echo filter treat the gap as silence).
    isPlaying: () => this.speaking > 0 || (this.flowing && this.queued > 0),
  };

  constructor(deps?: SynthDeps) {
    this.deps = deps ?? browserDeps();
  }

  get ready(): boolean {
    return this.connected;
  }

  on<K extends keyof TtsEvents>(type: K, fn: (payload: TtsEvents[K]) => void): () => void {
    return this.events.on(type, fn);
  }

  connect(grant: TtsGrant): Promise<void> {
    if (!this.deps.synth) return Promise.reject(new VoiceProviderError('unavailable', 'This browser has no speech synthesis.'));
    if (grant.provider === 'webspeech') {
      this.lang = grant.lang || 'en-US';
      this.rate = grant.rate ?? 1;
    }
    this.connected = true;
    this.events.emit('open');
    return Promise.resolve();
  }

  setRate(rate: number): void {
    this.rate = Math.min(2, Math.max(0.5, rate));
  }

  beginUtterance(id: string): void {
    const run: Run = { id, doneChars: 0, queued: 0, ended: false, startedAt: null, stoppedAt: null };
    this.current = run;
    this.runs.set(id, run);
    if (this.runs.size > 8) this.runs.delete(this.runs.keys().next().value as string);
  }

  speak(text: string): void {
    const run = this.current;
    const synth = this.deps.synth;
    const sentence = text.trim();
    if (!run || !synth || !sentence) return;
    const generation = this.generation;
    const u = this.deps.createUtterance(sentence);
    u.lang = this.lang;
    u.rate = this.rate;
    const base = run.queued;
    run.queued += sentence.length + 1;
    const live = (): boolean => generation === this.generation;
    this.queued += 1;
    let started = false;
    let over = false;
    u.onstart = () => {
      if (!live() || started || over) return;
      started = true;
      this.flowing = true;
      this.speaking += 1;
      if (run.startedAt === null) run.startedAt = this.deps.now();
      this.mark(run, base);
    };
    u.onboundary = (ev) => {
      if (live() && (ev.name === undefined || ev.name === 'word')) this.mark(run, base + ev.charIndex);
    };
    // A browser may send both `error` and `end` for one sentence, or `error` before it ever started.
    const finished = (): void => {
      if (!live() || over) return;
      over = true;
      this.held.delete(u);
      this.queued = Math.max(0, this.queued - 1);
      if (this.queued === 0) this.flowing = false;
      if (started) this.speaking = Math.max(0, this.speaking - 1);
      run.doneChars = base + sentence.length + 1;
      this.mark(run, run.doneChars);
      this.maybeDone(run);
    };
    u.onend = finished;
    u.onerror = (ev) => {
      if (live() && ev.error && ev.error !== 'canceled' && ev.error !== 'interrupted') {
        this.events.emit('error', { kind: 'transient', message: `Browser voice: ${ev.error}` });
      }
      finished();
    };
    this.held.add(u);
    synth.speak(u);
  }

  endUtterance(): void {
    const run = this.current;
    if (!run) return;
    this.current = null;
    run.ended = true;
    this.maybeDone(run);
  }

  cancel(): void {
    this.generation += 1;
    this.speaking = 0;
    this.queued = 0;
    this.flowing = false;
    this.held.clear();
    this.deps.synth?.cancel();
    const now = this.deps.now();
    for (const run of this.runs.values()) {
      if (run.stoppedAt !== null) continue;
      run.stoppedAt = now;
      this.events.emit('utteranceDone', run.id);
    }
    this.current = null;
  }

  close(): void {
    this.cancel();
    this.connected = false;
    this.events.emit('close', { expected: true });
  }

  private mark(run: Run, chars: number): void {
    if (run.startedAt === null) return;
    this.events.emit('mark', { utteranceId: run.id, chars, audioMs: this.deps.now() - run.startedAt });
  }

  private maybeDone(run: Run): void {
    if (!run.ended || run.stoppedAt !== null || run.doneChars < run.queued) return;
    run.stoppedAt = this.deps.now();
    this.events.emit('utteranceDone', run.id);
  }
}
