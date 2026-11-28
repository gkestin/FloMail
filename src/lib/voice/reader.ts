/**
 * The reading controller (docs/VOICE-UX.md §7.5–7.6, §9). The server sends a
 * ReadPlan (`reading` event); the client owns playback from there: it speaks
 * the plan sentence by sentence through the engine's speech queue (as read
 * items: never the agent's "heard" words), knows where the listener is from
 * the audio clock (reveals), keeps a place marker when it is interrupted,
 * resumes by re-synthesis from the marked sentence, answers the local control
 * words, and reports its place (`voice.reading`) with every turn.
 *
 * Pure: the audio side is injected (ReaderAudio); the clock is injected.
 */
import { firstPlace, isPlace, step, wordsFrom, type ReadPlace, type ReadPlan } from '@/lib/agent/read-plan';
import { normalizeUtterance } from '@/lib/agent/reflex';
import type { ReadingReport } from './contract';
import type { Reveal } from './speech-queue';

export type ReaderState = 'reading' | 'paused' | 'ended';
/** Why a read paused: the user (⏸ / "wait"), a barge-in (a question), the platform (call, headphones). */
export type PauseReason = 'user' | 'barge' | 'output' | 'collapse';

export interface ReaderAudio {
  /** Speak these sentences as one stretch of read audio (after `lead`, a line of the app's own). False: no voice now. */
  speak(items: ReadonlyArray<{ key: string; text: string }>, options: { threadId: string; lead?: string }): boolean;
  /** Stop the read audio now (no turn is aborted). */
  stop(): void;
  reveal(key: string): Reveal | undefined;
}

/** Speed presets on every voice (§8.5; 1.4 / 1.5 are v2). */
export const SPEED_PRESETS = [0.8, 1, 1.2] as const;
/** After this long paused, "go on" restarts the paragraph, not the sentence (§7.6.2). */
export const PARAGRAPH_RESUME_AFTER_MS = 5 * 60_000;
/** Words per minute at 1.0× for "1:10 left". */
export const READ_RATE_WPM = 165;
export const BACK_TO_EMAIL = 'Back to the email —';

export type ReaderCommand = 'pause' | 'resume' | 'repeat' | 'skip' | 'faster' | 'slower' | 'stop' | 'restart';

const COMMANDS: Array<[RegExp, ReaderCommand]> = [
  [/^(wait|hold on|hang on|pause|one sec|one second|wait a sec|wait a second)$/, 'pause'],
  [/^(go on|continue|keep reading|keep going|resume|carry on|go ahead|read on)$/, 'resume'],
  [/^(repeat that|repeat|say that again|again|come again|what was that)$/, 'repeat'],
  [/^(skip this part|skip this|skip ahead|next paragraph|skip that part|skip the rest of this)$/, 'skip'],
  [/^(faster|speed up|read faster|go faster)$/, 'faster'],
  [/^(slower|slow down|read slower|go slower)$/, 'slower'],
  [/^(stop|stop reading|thats enough|enough|stop it)$/, 'stop'],
  [/^(start over|from the top|from the beginning|start again|read it again)$/, 'restart'],
];

/** A control word while reading (client-local, §7.6.2); null = an ordinary utterance. */
export function readerCommand(text: string): ReaderCommand | null {
  const u = normalizeUtterance(text);
  for (const [re, cmd] of COMMANDS) if (re.test(u)) return cmd;
  return null;
}

export const placeKey = (p: ReadPlace): string => `${p.message}.${p.block}.${p.sentence}`;

export interface ReaderSnapshot {
  threadId: string;
  plan: ReadPlan;
  state: ReaderState;
  /** The sentence being read, or the marked one (paused / ended by the user). */
  place: ReadPlace | null;
  /** Grey marker (paused / stopped mid-read). */
  marker: ReadPlace | null;
  pauseReason: PauseReason | null;
  /** The plan was read to its end ("End of message"). */
  finished: boolean;
  /** Keys of the stretch being played, by sentence. */
  keys: Record<string, string>;
  /** The app's own line spoken before the stretch ("From Maya —", "Back to the email —") and its caption key. */
  lead?: { key: string; text: string };
  seq: number;
}

export interface ReaderOptions {
  audio: ReaderAudio;
  now: () => number;
  /** Something changed (the screen re-renders the reader's chrome, not the highlight). */
  onChange?: () => void;
}

export class Reader {
  private snap: ReaderSnapshot;
  private pausedAt: number | null = null;
  private stretch = 0;
  /** Sentence keys of the current stretch, in reading order. */
  private order: Array<{ key: string; place: ReadPlace; text: string }> = [];

  constructor(
    plan: ReadPlan,
    private readonly opts: ReaderOptions,
  ) {
    this.snap = { threadId: plan.threadId, plan, state: 'paused', place: firstPlace(plan), marker: null, pauseReason: null, finished: false, keys: {}, seq: 0 };
  }

  get snapshot(): ReaderSnapshot {
    return this.snap;
  }

  get plan(): ReadPlan {
    return this.snap.plan;
  }

  /** Start (or restart) at `at`. A new plan for the same email replaces the old one (the server's copy wins). */
  start(at: ReadPlace | null, plan?: ReadPlan, lead?: string): void {
    if (plan) this.snap = { ...this.snap, plan, threadId: plan.threadId };
    const from = at && isPlace(this.snap.plan, at) ? at : firstPlace(this.snap.plan);
    if (!from) {
      this.set({ state: 'ended', finished: true, place: null, marker: null });
      return;
    }
    // `lead`: a short email's intro ("From Maya —") is spoken as part of the read (VOICE-UX-V2 §11.2).
    this.play(from, lead);
  }

  /** ▶ / "go on": from the marker (its paragraph after 5 min); `lead` = "Back to the email —". */
  resume(options: { lead?: boolean } = {}): void {
    const marker = this.snap.marker ?? this.snap.place ?? firstPlace(this.snap.plan);
    if (!marker) return;
    let from = marker;
    if (this.pausedAt !== null && this.opts.now() - this.pausedAt > PARAGRAPH_RESUME_AFTER_MS) from = { ...marker, sentence: 0 };
    if (this.snap.finished && !this.snap.marker) from = firstPlace(this.snap.plan) ?? marker;
    this.play(from, options.lead ? BACK_TO_EMAIL : undefined);
  }

  /**
   * Stop where the listener is and keep the place: the sentence being read (or
   * the next one not yet heard) gets the marker.
   */
  pause(reason: PauseReason): void {
    if (this.snap.state !== 'reading') {
      if (this.snap.state === 'paused' && reason !== this.snap.pauseReason) this.set({ pauseReason: reason });
      return;
    }
    const marker = this.heardPlace() ?? this.snap.place;
    this.opts.audio.stop();
    this.pausedAt = this.opts.now();
    this.set({ state: 'paused', marker, place: marker, pauseReason: reason });
  }

  /** The engine cut the read audio (barge-in, a call): same as a pause, without stopping anything again. */
  cut(reason: PauseReason = 'barge'): void {
    if (this.snap.state !== 'reading') return;
    const marker = this.heardPlace() ?? this.snap.place;
    this.pausedAt = this.opts.now();
    this.set({ state: 'paused', marker, place: marker, pauseReason: reason });
  }

  /** "stop": end the reading; the marker is kept ("Continue · 1:10 left"). */
  stop(): void {
    if (this.snap.state === 'reading') this.pause('user');
    this.set({ state: 'ended', pauseReason: null });
  }

  /** ⟲ / "repeat that": the previous sentence. */
  repeat(): void {
    const at = this.snap.marker ?? this.heardPlace() ?? this.snap.place;
    if (!at) return;
    this.play(step(this.snap.plan, at, 'sentence', -1) ?? at);
  }

  /** ⟳ / "skip this part": the next paragraph. */
  skipBlock(): void {
    const at = this.heardPlace() ?? this.snap.marker ?? this.snap.place;
    if (!at) return;
    const next = step(this.snap.plan, at, 'block', 1);
    if (next) this.play(next);
    else this.finish();
  }

  /** Re-synthesize from the sentence being heard (a new speed, a new voice). */
  restartHere(): void {
    if (this.snap.state !== 'reading') return;
    const at = this.heardPlace() ?? this.snap.place;
    if (at) this.play(at);
  }

  /** A local control word; true when it was one and the reader acted. */
  command(cmd: ReaderCommand, speed: { set: (s: number) => void; current: number }): boolean {
    switch (cmd) {
      case 'pause':
        this.pause('user');
        return true;
      case 'resume':
        this.resume();
        return true;
      case 'repeat':
        this.repeat();
        return true;
      case 'skip':
        this.skipBlock();
        return true;
      case 'stop':
        this.stop();
        return true;
      case 'restart':
        this.play(firstPlace(this.snap.plan) ?? this.snap.place ?? { message: 0, block: 0, sentence: 0 });
        return true;
      case 'faster':
      case 'slower': {
        const i = SPEED_PRESETS.findIndex((s) => Math.abs(s - speed.current) < 0.05);
        const j = Math.max(0, Math.min(SPEED_PRESETS.length - 1, (i < 0 ? 1 : i) + (cmd === 'faster' ? 1 : -1)));
        speed.set(SPEED_PRESETS[j]);
        if (this.snap.state === 'paused') this.resume();
        return true;
      }
    }
  }

  /**
   * Where the listener is: the last sentence of the stretch whose audio has
   * started; when the one after it has not started and this one is done, the
   * next one (so a resume does not repeat a sentence that was heard whole).
   */
  heardPlace(): ReadPlace | null {
    let current: ReadPlace | null = null;
    for (let i = 0; i < this.order.length; i++) {
      const r = this.opts.audio.reveal(this.order[i].key);
      if (!r || r.chars <= 0) break;
      const whole = r.status === 'done' || r.chars >= this.order[i].text.length;
      current = whole && i + 1 < this.order.length ? this.order[i + 1].place : this.order[i].place;
      if (!whole) break;
    }
    return current ?? this.order[0]?.place ?? null;
  }

  /** The sentence being spoken right now (for the highlight), or null between sentences. */
  speakingKey(): string | null {
    for (const item of this.order) {
      const r = this.opts.audio.reveal(item.key);
      if (r?.status === 'speaking') return item.key;
    }
    return null;
  }

  /** Called on every reveal change while reading: notices the end. */
  tick(): void {
    if (this.snap.state !== 'reading' || !this.order.length) return;
    const last = this.order[this.order.length - 1];
    if (this.opts.audio.reveal(last.key)?.status === 'done') this.finish();
    else {
      const place = this.heardPlace();
      if (place && (!this.snap.place || placeKey(place) !== placeKey(this.snap.place))) this.set({ place });
    }
  }

  /** What the next turn tells the server (§16.5); null when nothing is being read. */
  report(): ReadingReport | null {
    const place = this.snap.state === 'reading' ? this.heardPlace() ?? this.snap.place : this.snap.marker ?? this.snap.place;
    if (!place) return null;
    const plan = this.snap.plan;
    const report: ReadingReport = { threadId: this.snap.threadId, which: plan.which, hash: plan.hash, place, state: this.snap.state, at: Date.now() };
    // 'latest' / 'message': the message read, so "go on" continues the same text (m5).
    const messageId = plan.which !== 'all' ? plan.messages[place.message]?.messageId : undefined;
    if (messageId) report.messageId = messageId;
    // A web page (docs/VOICE-TOOLS.md §14 contract): the server resumes it from this report.
    if (plan.source === 'page') {
      report.source = 'page';
      report.pageRef = plan.threadId.replace(/^page:/, '');
    }
    return report;
  }

  /** Seconds left at `speed` from the current place. */
  remainingSeconds(speed: number): number {
    const place = this.snap.place ?? this.snap.marker;
    if (!place) return 0;
    return (wordsFrom(this.snap.plan, place) / READ_RATE_WPM / Math.max(0.5, speed)) * 60;
  }

  /** Fraction of the plan's words before the current place (the progress line). */
  progress(): number {
    const place = this.snap.place ?? this.snap.marker;
    if (!place || !this.snap.plan.words) return this.snap.finished ? 1 : 0;
    return Math.max(0, Math.min(1, 1 - wordsFrom(this.snap.plan, place) / this.snap.plan.words));
  }

  private play(from: ReadPlace, lead?: string): void {
    // A stretch of ours still playing is replaced; anything else (the agent's own words) is not cut.
    if (this.snap.state === 'reading' && this.order.length) this.opts.audio.stop();
    this.stretch += 1;
    const items: Array<{ key: string; place: ReadPlace; text: string }> = [];
    let at: ReadPlace | null = from;
    while (at) {
      const text = this.snap.plan.messages[at.message]?.blocks[at.block]?.sentences[at.sentence];
      if (text) items.push({ key: `r${this.stretch}:${placeKey(at)}`, place: at, text });
      at = step(this.snap.plan, at, 'sentence', 1);
    }
    this.order = items;
    this.pausedAt = null;
    this.set({ state: 'reading', place: from, marker: null, pauseReason: null, finished: false, keys: Object.fromEntries(items.map((i) => [placeKey(i.place), i.key])), lead: lead && items[0] ? { key: `${items[0].key}~lead`, text: lead } : undefined });
    const playing = this.opts.audio.speak(
      items.map(({ key, text }) => ({ key, text })),
      { threadId: this.snap.threadId, lead },
    );
    // No voice right now (paused, reconnecting): the place waits, marked.
    if (!playing) {
      this.order = [];
      this.pausedAt = this.opts.now();
      this.set({ state: 'paused', marker: from, place: from, pauseReason: 'output' });
    }
  }

  private finish(): void {
    this.order = [];
    this.set({ state: 'ended', finished: true, marker: null, pauseReason: null, keys: {} });
  }

  private set(patch: Partial<ReaderSnapshot>): void {
    this.snap = { ...this.snap, ...patch, seq: this.snap.seq + 1 };
    this.opts.onChange?.();
  }
}
