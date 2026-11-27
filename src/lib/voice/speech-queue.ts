/**
 * Speech queue (docs/VOICE-V3.md §4): consumes, IN ARRIVAL ORDER, model text
 * deltas and `speak` events; cuts them into sentences; feeds the TTS adapter a
 * few seconds ahead of playback; and maps audio time back to characters so
 * captions are revealed at speech pace (never ahead of the audio) and can be
 * truncated to what was actually heard on barge-in.
 *
 * Pure: the TTS adapter, the playback clock and `now` are injected.
 */
import { SentenceChunker, toSpeech, wordEndAt, wordStartAt, words } from './text';
import { DEFAULT_WEIGHT_RATE, UtteranceTimeline } from './timeline';
import type { TtsAdapter, TtsAudio, TtsMark } from './tts/types';

export type RevealStatus = 'pending' | 'speaking' | 'done' | 'interrupted';

export interface Reveal {
  /** Characters of the item's display text that may be shown. */
  chars: number;
  status: RevealStatus;
}

export interface SpeechQueueDeps {
  /** Adapter to feed; null while none is connected. */
  tts(): TtsAdapter | null;
  /** Audio position (ms) of an utterance: playback clock, or the adapter's own clock. */
  playedMs(utteranceId: string): number;
  now(): number;
  /** Speaking-speed multiplier (1 = normal) for the caption estimate. */
  speed?(): number;
  /** Dev trace: a sentence was handed to the TTS. */
  onFeed?(utteranceId: string, text: string): void;
  /** Text was fed but no audio came back (or started playing) in time: the voice is not working. */
  onStall?(utteranceId: string): void;
}

export interface InterruptResult {
  /** What the user actually heard of the reply in progress. */
  spokenText: string;
  /** Some reply text was cut off (spoken partly or not at all). */
  cut: boolean;
  /** Utterances whose audio must be discarded. */
  cancelled: string[];
}

/** Text fed but not yet spoken; beyond this the queue waits for playback to catch up (~12 s). */
export const LOOKAHEAD_CHARS = 180;
/** Model text with no sentence end for this long is spoken anyway. */
const TAIL_WATCHDOG_MS = 1500;
/** Text fed, nothing heard: after this long the reply is shown as text and the provider is reported. */
export const NO_AUDIO_TIMEOUT_MS = 4000;
export const ECHO_WINDOW_MS = 6000;

interface Segment {
  item: Item;
  start: number;
  end: number;
  speech: string;
  timeline: UtteranceTimeline | null;
  offset: number;
  fed: boolean;
}

interface Item {
  key: string;
  text: string;
  cut: number;
  chunker: SentenceChunker;
  segments: Segment[];
  closed: boolean;
  /** `speak` paragraph: a natural place for a sync mark. */
  paragraph: boolean;
  shown: number;
  interruptedAt: number | null;
  lastDeltaAt: number;
  turn: number;
  reported: string;
}

export class SpeechQueue {
  private items = new Map<string, Item>();
  private order: Segment[] = [];
  private next = 0;
  private timelines = new Map<string, UtteranceTimeline>();
  private current: UtteranceTimeline | null = null;
  private seq = 0;
  private turn = 0;
  private turnOpen = false;
  private silent = false;
  private rate = DEFAULT_WEIGHT_RATE;
  private rateMeasured = false;
  private echoLog: Array<{ at: number; text: string }> = [];

  constructor(private readonly deps: SpeechQueueDeps) {}

  // ── input, in arrival order ────────────────────────────────────────────────

  beginTurn(): void {
    this.turn += 1;
    this.turnOpen = true;
    for (const [key, item] of this.items) if (item.turn < this.turn - 2) this.items.delete(key);
    if (this.next > 200) {
      this.order = this.order.slice(this.next);
      this.next = 0;
    }
  }

  /** `assistant_text {final:false}`: more words of the model's reply. */
  pushDelta(key: string, delta: string): void {
    const item = this.item(key);
    if (item.closed || item.interruptedAt !== null || !delta) return;
    item.text += delta;
    item.lastDeltaAt = this.deps.now();
    this.addChunks(item, item.chunker.push(delta));
    this.pump();
  }

  /** `assistant_text {final:true}`: the full text of the step — only what was not streamed is new. */
  pushFinal(key: string, fullText: string): void {
    const item = this.item(key);
    if (item.closed || item.interruptedAt !== null) return;
    const rest = fullText.startsWith(item.text) ? fullText.slice(item.text.length) : item.text ? '' : fullText;
    if (rest) {
      item.text += rest;
      this.addChunks(item, item.chunker.push(rest));
    }
    this.close(item);
    this.pump();
  }

  /** `speak`: complete text the model did not generate (one caption / one paragraph). */
  pushSpeak(key: string, text: string): void {
    const item = this.item(key);
    if (item.closed || item.interruptedAt !== null) return;
    item.text = text;
    item.paragraph = true;
    this.addChunks(item, item.chunker.push(text));
    this.close(item);
    this.pump();
  }

  /** The model's text step is over (a tool starts): speak its last sentence now, even without `final:true`. */
  closeOpen(): void {
    for (const item of this.items.values()) if (!item.closed && item.interruptedAt === null) this.close(item);
    this.pump();
  }

  /** `turn_done` (or the stream ended): nothing more will come for this turn. */
  endTurn(): void {
    for (const item of this.items.values()) if (!item.closed && item.interruptedAt === null) this.close(item);
    this.turnOpen = false;
    this.pump();
  }

  // ── TTS adapter events ─────────────────────────────────────────────────────

  onAudio(e: TtsAudio, durationMs: number): void {
    const tl = this.timelines.get(e.utteranceId);
    if (!tl || tl.cancelled) return;
    tl.addAudio(durationMs);
    if (e.alignment) tl.addAlignment(e.alignment);
  }

  onMark(e: TtsMark): void {
    this.timelines.get(e.utteranceId)?.addAnchor(e.chars, e.audioMs);
  }

  onUtteranceDone(utteranceId: string): void {
    const tl = this.timelines.get(utteranceId);
    if (!tl) return;
    const measured = tl.finish();
    if (measured) {
      // A real measurement of this voice beats the default; stay a little slow so captions do not lead.
      const rate = (measured / (this.deps.speed?.() || 1)) * 0.95;
      this.rate = this.rateMeasured ? (this.rate + rate) / 2 : rate;
      this.rateMeasured = true;
    }
    if (this.current === tl) this.current = null;
  }

  /** The adapter died. Text it had not started speaking goes to the next adapter. */
  onTtsLost(): void {
    for (const tl of this.timelines.values()) {
      if (tl.done || tl.cancelled) continue;
      const started = tl.startedBy(this.deps.playedMs(tl.id));
      tl.failed = true;
      const firstLost = this.order.findIndex((s) => s.timeline === tl && s.offset >= started && s.fed);
      if (firstLost >= 0 && firstLost < this.next) {
        for (let i = firstLost; i < this.next; i++) {
          this.order[i].fed = false;
          this.order[i].timeline = null;
        }
        this.next = firstLost;
      }
    }
    this.current = null;
  }

  /** A different voice/provider took over: forget the learned speaking rate. */
  resetRate(): void {
    this.rate = DEFAULT_WEIGHT_RATE;
    this.rateMeasured = false;
  }

  /** No voice at all: captions appear immediately. */
  setSilent(on: boolean): void {
    this.silent = on;
    if (on) {
      this.onTtsLost();
      this.pump();
    }
  }

  // ── clock ──────────────────────────────────────────────────────────────────

  /** Call every ~60 ms while a session is live. */
  tick(): void {
    const now = this.deps.now();
    for (const item of this.items.values()) {
      if (item.closed || item.interruptedAt !== null || now - item.lastDeltaAt < TAIL_WATCHDOG_MS) continue;
      if (words(item.chunker.pending).length >= 2) this.addChunks(item, item.chunker.cutAtWord());
    }
    for (const [id, tl] of this.timelines) {
      const played = this.deps.playedMs(id);
      if (!tl.failed && !tl.cancelled && tl.fedAt !== null && tl.receivedMs === 0 && played === 0 && now - tl.fedAt > NO_AUDIO_TIMEOUT_MS) {
        // Normally the engine switches provider, which hands the unspoken text to the next voice (onTtsLost).
        this.deps.onStall?.(id);
        if (!tl.failed) {
          tl.failed = true; // nobody took over: this utterance's captions show in full from now on
          if (this.current === tl) this.current = null;
        }
      }
      const started = tl.cancelled ? tl.logged : tl.startedBy(played);
      if (started > tl.logged) {
        this.echoLog.push({ at: now, text: tl.speech.slice(tl.logged, started) });
        tl.logged = started;
      }
      if (tl.finishedAt(played) && tl !== this.current) this.timelines.delete(id);
    }
    while (this.echoLog.length && now - this.echoLog[0].at > ECHO_WINDOW_MS) this.echoLog.shift();
    this.pump();
  }

  /** Speech is still owed: text not fed yet, or audio not played yet. */
  get pending(): boolean {
    if (this.silent) return false;
    if (this.next < this.order.length && this.order.slice(this.next).some((s) => s.item.interruptedAt === null && s.speech)) return true;
    if (this.current) return true;
    for (const [id, tl] of this.timelines) if (!tl.finishedAt(this.deps.playedMs(id))) return true;
    return false;
  }

  /** Words the agent audibly spoke in the last ~6 s (echo filter). */
  recentWords(): string[] {
    return words(this.echoLog.map((e) => e.text).join(' '));
  }

  /** Where each live utterance is (dev trace: audio position ↔ characters). */
  positions(): Record<string, { playedMs: number; started: number; fed: number; receivedMs: number }> {
    const out: Record<string, { playedMs: number; started: number; fed: number; receivedMs: number }> = {};
    for (const [id, tl] of this.timelines) {
      const playedMs = this.deps.playedMs(id);
      out[id] = { playedMs: Math.round(playedMs), started: tl.startedBy(playedMs), fed: tl.speech.length, receivedMs: Math.round(tl.receivedMs) };
    }
    return out;
  }

  /** Caption state of one item; null = unknown to the queue (show everything). */
  revealed(key: string): Reveal | null {
    const item = this.items.get(key);
    if (!item) return null;
    if (item.interruptedAt !== null) return { chars: item.interruptedAt, status: 'interrupted' };
    if (this.silent) return { chars: item.text.length, status: item.closed ? 'done' : 'speaking' };
    const { chars, complete } = this.progress(item, 'started');
    item.shown = Math.max(item.shown, chars);
    if (complete && item.closed) return { chars: item.text.length, status: 'done' };
    return { chars: item.shown, status: item.shown > 0 ? 'speaking' : 'pending' };
  }

  /** Captions that changed since the last call (the engine pushes them to the UI). */
  collectReveals(): Array<[string, Reveal]> {
    const out: Array<[string, Reveal]> = [];
    for (const item of this.items.values()) {
      if (item.reported === 'done' || item.reported === 'interrupted') continue;
      const reveal = this.revealed(item.key);
      if (!reveal) continue;
      const signature = reveal.status === 'speaking' || reveal.status === 'pending' ? `${reveal.status}:${reveal.chars}` : reveal.status;
      if (signature === item.reported) continue;
      item.reported = signature;
      out.push([item.key, reveal]);
    }
    return out;
  }

  /** What the user has actually heard of the current reply (whole words only). */
  spokenSoFar(): string {
    const parts: string[] = [];
    for (const item of this.items.values()) {
      if (item.turn !== this.turn) continue;
      const text = this.heard(item);
      if (text) parts.push(text);
    }
    return parts.join(' ');
  }

  /** Barge-in: cut every unfinished caption to what was heard and drop the rest. */
  interrupt(): InterruptResult {
    const spokenText = this.spokenSoFar();
    let cut = false;
    for (const item of this.items.values()) {
      if (item.interruptedAt !== null) continue;
      const heard = this.heard(item);
      const finished = item.closed && this.progress(item, 'ended').complete;
      if (finished) continue;
      item.interruptedAt = heard.length;
      item.closed = true;
      cut = true;
    }
    const cancelled: string[] = [];
    for (const [id, tl] of this.timelines) {
      if (tl.finishedAt(this.deps.playedMs(id))) continue;
      tl.cancelled = true;
      cancelled.push(id);
    }
    if (cancelled.length || this.current) this.deps.tts()?.cancel();
    this.next = this.order.length;
    this.current = null;
    this.turnOpen = false;
    return { spokenText, cut, cancelled };
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private item(key: string): Item {
    let item = this.items.get(key);
    if (!item) {
      // Text arrives in order: a new caption means the previous one is complete.
      for (const other of this.items.values()) if (!other.closed && other.interruptedAt === null) this.close(other);
      item = { key, text: '', cut: 0, chunker: new SentenceChunker(), segments: [], closed: false, paragraph: false, shown: 0, interruptedAt: null, lastDeltaAt: this.deps.now(), turn: this.turn, reported: '' };
      this.items.set(key, item);
    }
    return item;
  }

  private addChunks(item: Item, chunks: string[]): void {
    for (const chunk of chunks) {
      const segment: Segment = { item, start: item.cut, end: item.cut + chunk.length, speech: toSpeech(chunk), timeline: null, offset: 0, fed: false };
      item.cut = segment.end;
      item.segments.push(segment);
      this.order.push(segment);
    }
  }

  private close(item: Item): void {
    this.addChunks(item, item.chunker.flush());
    item.closed = true;
  }

  private pump(): void {
    if (this.silent) {
      // Shown as text: these sentences are finished, they must not be spoken when a voice comes back.
      for (; this.next < this.order.length; this.next++) this.order[this.next].fed = true;
      return;
    }
    const tts = this.deps.tts();
    if (!tts || !tts.ready) return;
    while (this.next < this.order.length) {
      const seg = this.order[this.next];
      if (seg.item.interruptedAt !== null) {
        this.next += 1;
        continue;
      }
      if (!seg.speech) {
        seg.fed = true;
        this.next += 1;
        continue;
      }
      if (this.current) {
        const ahead = this.current.speech.length - this.current.startedBy(this.deps.playedMs(this.current.id));
        if (ahead > LOOKAHEAD_CHARS) return;
      } else {
        this.seq += 1;
        this.current = new UtteranceTimeline(`u${this.seq}`, this.rate * (this.deps.speed?.() || 1), tts.hasAlignment);
        this.timelines.set(this.current.id, this.current);
        tts.beginUtterance(this.current.id);
      }
      seg.timeline = this.current;
      if (this.current.fedAt === null) this.current.fedAt = this.deps.now();
      seg.offset = this.current.feed(`${seg.speech} `);
      seg.fed = true;
      tts.speak(seg.speech);
      this.deps.onFeed?.(this.current.id, seg.speech);
      this.next += 1;
      const item = seg.item;
      if (item.paragraph && item.closed && item.segments[item.segments.length - 1] === seg) tts.checkpoint?.();
    }
    if (!this.turnOpen && this.current) {
      tts.endUtterance();
      this.current = null;
    }
  }

  /** Display characters of `item` whose audio has started / ended, and whether that is all of it. */
  private progress(item: Item, edge: 'started' | 'ended'): { chars: number; complete: boolean } {
    let chars = 0;
    for (const seg of item.segments) {
      if (!seg.fed) return { chars, complete: false };
      const tl = seg.timeline;
      if (!seg.speech || !tl) {
        chars = seg.end;
        continue;
      }
      const played = this.deps.playedMs(tl.id);
      const local = (edge === 'started' ? tl.startedBy(played) : tl.endedBy(played)) - seg.offset;
      if (local >= seg.speech.length) {
        chars = seg.end;
        continue;
      }
      if (local <= 0) return { chars, complete: false };
      const chunk = item.text.slice(seg.start, seg.end);
      const lead = chunk.length - chunk.trimStart().length;
      const within = chunk.trim() === seg.speech ? lead + local : Math.round(((seg.end - seg.start) * local) / seg.speech.length);
      const index = seg.start + Math.min(within, seg.end - seg.start);
      return { chars: edge === 'started' ? wordEndAt(item.text, index) : wordStartAt(item.text, index), complete: false };
    }
    return { chars, complete: item.cut >= item.text.length };
  }

  private heard(item: Item): string {
    if (item.interruptedAt !== null) return item.text.slice(0, item.interruptedAt);
    const { chars } = this.progress(item, 'ended');
    return item.text.slice(0, chars).trimEnd();
  }
}
