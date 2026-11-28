/**
 * Speech queue (docs/VOICE-V3.md §4): consumes, IN ARRIVAL ORDER, model text
 * deltas and `speak` events; cuts them into sentences; feeds the TTS adapter a
 * few seconds ahead of playback; and maps audio time back to characters so
 * captions are revealed at speech pace (never ahead of the audio) and can be
 * truncated to what was actually heard on barge-in.
 *
 * Pure: the TTS adapter, the playback clock and `now` are injected.
 */
import type { Earcon, SpeakKind } from '@/lib/agent/types';
import { ECHO_TAIL_MS, type EchoReference, type EchoWord } from './barge';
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
  /** Speech is owed but nothing has been buffered or played for STARVE_FAIL_MS: the voice is not working. */
  onStall?(utteranceId: string | null): void;
  /**
   * A cue was reached in play order (an utterance break: the start of an ack, the
   * silence between emails). The engine schedules it in the playback graph
   * (earcon or zero-length marker, after `gapMs` of silence).
   */
  cue?(cue: SpeechCue): void;
  /** A new TTS utterance begins; `meta` describes its first item (for boundary callbacks). */
  utteranceBegins?(utteranceId: string, meta: SpeechMeta & { key: string }): void;
}

/** What an item of speech is (VOICE-UX §8): the engine passes it with every push. */
export interface SpeechMeta {
  /** `speak` kind, or 'model' for assistant_text. */
  kind?: SpeakKind | 'model' | 'read';
  /** The email the words are about (null = inbox level, undefined = unknown). */
  threadId?: string | null;
  /** Play this earcon where the item starts. */
  earcon?: Earcon;
}

export interface SpeechCue {
  id: string;
  /** Caption key of the item that starts here. */
  key: string;
  kind?: SpeechMeta['kind'];
  threadId?: string | null;
  earcon?: Earcon;
  /** Silence before it (after the end of everything scheduled earlier). */
  gapMs: number;
}

/** Silence between emails after an action's acknowledgement (VOICE-UX §7 ITEM_GAP, §8.3). */
export const ITEM_GAP_MS = 450;
/** Silence between emails after a skip (no ack). */
export const SKIP_GAP_MS = 300;
/** A cue waits at most this long for the audio of earlier utterances to arrive (so it lands after it). */
export const CUE_WAIT_MS = 1200;

const isReadKind = (kind: SpeechMeta['kind']): boolean => kind === 'email' || kind === 'draft' || kind === 'read';

export interface InterruptResult {
  /** What the user actually heard of the reply in progress (read-aloud excluded: it is the email, not the agent's turn). */
  spokenText: string;
  /** Some of the agent's own words were cut off (spoken partly or not at all). Read-aloud never counts. */
  cut: boolean;
  /** Read-aloud audio was cut (the reading controller keeps its place). */
  readCut: boolean;
  /** Utterances whose audio must be discarded. */
  cancelled: string[];
}

/**
 * Feeding is gated on AUDIO, not on the caption estimate: stop when this much
 * audio is buffered ahead of playback…
 */
export const BUFFER_AHEAD_MS = 4000;
/** …or when this much text has been fed without any audio for it yet (whichever is hit first). */
export const PENDING_CHARS = 250;
/**
 * Fastest plausible speech at 1x (characters per second). Used two ways, both of
 * which can only make the queue feed MORE, never less: as the upper bound of
 * what the received audio covers for providers without timestamps, and as the
 * lower bound of the audio that unanswered text will still produce.
 */
const MAX_CHARS_PER_SEC = 25;
/** Model text with no sentence end for this long is spoken anyway. */
const TAIL_WATCHDOG_MS = 1500;
/** Speech owed, nothing buffered, nothing playing: after this long push the next sentence / a flush… */
export const STARVE_NUDGE_MS = 1500;
/** …and after this long report the provider (failover), or show the text. */
export const STARVE_FAIL_MS = 4000;
/** Words about to be played count as echo candidates this far ahead (estimated positions can lag the voice). */
const ECHO_LOOKAHEAD_EXACT_MS = 400;
const ECHO_LOOKAHEAD_ESTIMATE_MS = 3000;
/** A pause in agent speech longer than this starts a new echo stretch. */
const ECHO_STRETCH_GAP_MS = 8000;
const ECHO_MAX_WORDS = 400;

interface Segment {
  item: Item;
  start: number;
  end: number;
  speech: string;
  timeline: UtteranceTimeline | null;
  offset: number;
  fed: boolean;
  /** An utterance break (and maybe an earcon / a silence) before the item's text. */
  cue?: SpeechCue & { heldSince: number | null; sent: boolean };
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
  meta: SpeechMeta;
  /** Read-aloud (the email or the draft itself): never part of what the agent "said". */
  read: boolean;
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
  /** Words of the current stretch of agent speech, in play order (echo reference). */
  private echoWords: EchoWord[] = [];
  private lastAudibleAt = Number.NEGATIVE_INFINITY;
  private lastPlayed = new Map<string, number>();
  private starvedSince: number | null = null;
  private nudged = false;
  private lastFlowAt = Number.NEGATIVE_INFINITY;
  private lastFeedAt = Number.NEGATIVE_INFINITY;
  /** The group (ack or not, thread) of the last item created: an utterance breaks when it changes. */
  private lastGroup: { ack: boolean; threadId: string | null | undefined } | null = null;
  private cueSeq = 0;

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

  /** A turn's text may still arrive (between beginTurn and endTurn / an interruption). */
  get turnIsOpen(): boolean {
    return this.turnOpen;
  }

  /** `assistant_text {final:false}`: more words of the model's reply. */
  pushDelta(key: string, delta: string, meta?: SpeechMeta): void {
    const item = this.item(key, meta);
    if (item.closed || item.interruptedAt !== null || !delta) return;
    item.text += delta;
    item.lastDeltaAt = this.deps.now();
    this.addChunks(item, item.chunker.push(delta));
    this.pump();
  }

  /** `assistant_text {final:true}`: the full text of the step — only what was not streamed is new. */
  pushFinal(key: string, fullText: string, meta?: SpeechMeta): void {
    const item = this.item(key, meta);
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
  pushSpeak(key: string, text: string, meta?: SpeechMeta): void {
    const item = this.item(key, meta);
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

  /**
   * The adapter died (socket closed, error, stall). Sentences that were played to
   * their end stay spoken; everything from the first sentence that was not goes
   * to the next voice. Returns the utterances whose remaining audio must be
   * dropped NOW — otherwise the unfinished sentence would be heard twice.
   */
  onTtsLost(): string[] {
    const lost: string[] = [];
    let firstUnplayed = this.next;
    for (const tl of this.timelines.values()) {
      // All audio delivered: nothing of it is lost.
      if (tl.done || tl.cancelled || tl.failed || tl.lostAt !== null) continue;
      const ended = tl.endedBy(this.deps.playedMs(tl.id));
      const index = this.order.findIndex((seg, i) => i < this.next && seg.timeline === tl && seg.offset + seg.speech.length > ended);
      tl.lostAt = index >= 0 ? this.order[index].offset : tl.speech.length;
      lost.push(tl.id);
      if (index >= 0) firstUnplayed = Math.min(firstUnplayed, index);
    }
    for (let i = firstUnplayed; i < this.next; i++) {
      const seg = this.order[i];
      seg.fed = false;
      if (seg.cue) continue; // re-fed it breaks the utterance again; its earcon / silence is not repeated (`sent`)
      seg.timeline = null;
      // The caption goes back to the last sentence that was really spoken.
      seg.item.shown = Math.min(seg.item.shown, seg.start);
      seg.item.reported = '';
    }
    this.next = firstUnplayed;
    this.current = null;
    this.starvedSince = null;
    return lost;
  }

  /** A different voice/provider took over: forget the learned speaking rate. */
  resetRate(): void {
    this.rate = DEFAULT_WEIGHT_RATE;
    this.rateMeasured = false;
  }

  /** No voice at all: captions appear immediately. */
  setSilent(on: boolean): string[] {
    this.silent = on;
    if (!on) return [];
    const lost = this.onTtsLost();
    this.pump();
    return lost;
  }

  // ── clock ──────────────────────────────────────────────────────────────────

  /** Call every ~60 ms while a session is live. */
  tick(): void {
    const now = this.deps.now();
    for (const item of this.items.values()) {
      if (item.closed || item.interruptedAt !== null || now - item.lastDeltaAt < TAIL_WATCHDOG_MS) continue;
      if (words(item.chunker.pending).length >= 2) this.addChunks(item, item.chunker.cutAtWord());
    }
    let buffered = false;
    let advancing = false;
    for (const [id, tl] of this.timelines) {
      const played = this.deps.playedMs(id);
      if (played > (this.lastPlayed.get(id) ?? 0) + 0.5) {
        this.lastPlayed.set(id, played);
        if (!tl.cancelled && tl.lostAt === null) advancing = true;
      }
      if (!tl.cancelled && tl.lostAt === null && Math.max(tl.receivedMs, played) - played > 60) buffered = true;
      if (!tl.cancelled) this.logSpoken(tl, tl.startedBy(played), now);
      if (tl.finishedAt(played) && tl !== this.current) {
        this.timelines.delete(id);
        this.lastPlayed.delete(id);
      }
    }
    if (advancing) this.lastAudibleAt = now;
    this.pump();
    this.watchStarvation(now, buffered || advancing);
  }

  /** Speech is still owed: text not fed yet, or audio not played yet. */
  /** Words (or a cue) waiting to be fed to the voice — not the utterance that merely stays open between them. */
  get unfed(): boolean {
    return !this.silent && this.hasUnfed();
  }

  get pending(): boolean {
    if (this.silent) return false;
    if (this.hasUnfed()) return true;
    if (this.current) return true;
    for (const [id, tl] of this.timelines) if (!tl.finishedAt(this.deps.playedMs(id))) return true;
    return false;
  }

  /**
   * What the agent has audibly said in the current stretch of speech, in play
   * order, plus the few words it is about to say (estimated positions can lag
   * the real voice). `active` only while audio is audible or stopped less than
   * ECHO_TAIL_MS ago: when the agent is silent nothing is filtered.
   */
  echoReference(): EchoReference | null {
    const now = this.deps.now();
    const active = now - this.lastAudibleAt <= ECHO_TAIL_MS;
    if (!this.echoWords.length || now - this.lastAudibleAt > ECHO_STRETCH_GAP_MS) return null;
    const upcoming: EchoWord[] = [];
    if (active) {
      for (const [id, tl] of this.timelines) {
        if (tl.cancelled || tl.lostAt !== null) continue;
        const ahead = tl.startedBy(this.deps.playedMs(id) + (tl.exact ? ECHO_LOOKAHEAD_EXACT_MS : ECHO_LOOKAHEAD_ESTIMATE_MS));
        for (const w of words(tl.speech.slice(tl.logged, Math.max(tl.logged, ahead)))) upcoming.push({ word: w, at: now + 1 });
      }
    }
    return { active, words: upcoming.length ? [...this.echoWords, ...upcoming] : this.echoWords, now };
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
      if (item.turn !== this.turn || item.read) continue;
      const text = this.heard(item);
      if (text) parts.push(text);
    }
    return parts.join(' ');
  }

  /** Barge-in: cut every unfinished caption to what was heard and drop the rest. */
  interrupt(): InterruptResult {
    const spokenText = this.spokenSoFar();
    let cut = false;
    let readCut = false;
    for (const item of this.items.values()) {
      if (item.interruptedAt !== null) continue;
      const heard = this.heard(item);
      const finished = item.closed && this.progress(item, 'ended').complete;
      if (finished) continue;
      item.interruptedAt = heard.length;
      item.closed = true;
      // Read audio never marks the agent's turn as interrupted (VOICE-UX §7.6.6).
      if (item.read) readCut = true;
      else cut = true;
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
    return { spokenText, cut, readCut, cancelled };
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private item(key: string, meta: SpeechMeta = {}): Item {
    let item = this.items.get(key);
    if (!item) {
      // Text arrives in order: a new caption means the previous one is complete.
      for (const other of this.items.values()) if (!other.closed && other.interruptedAt === null) this.close(other);
      item = { key, text: '', cut: 0, chunker: new SentenceChunker(), segments: [], closed: false, paragraph: false, shown: 0, interruptedAt: null, lastDeltaAt: this.deps.now(), turn: this.turn, reported: '', meta, read: isReadKind(meta.kind) };
      this.items.set(key, item);
      this.addCue(item);
    }
    return item;
  }

  /**
   * Utterance break rules (VOICE-UX §8.3, VOICE-V3 §9.2): the ack and what
   * follows are never one TTS utterance; neither are two emails. A break that
   * leaves an ack gets ITEM_GAP of silence, a change of email without an ack
   * (skip) SKIP_GAP; an earcon plays where its item starts.
   */
  private addCue(item: Item): void {
    const ack = item.meta.kind === 'ack';
    const threadId = item.meta.threadId;
    const prev = this.lastGroup;
    // Unattributed text (legacy events) inherits the email of what came before.
    this.lastGroup = { ack, threadId: threadId === undefined ? prev?.threadId : threadId };
    const threadChanged = !!prev && threadId !== undefined && prev.threadId !== undefined && prev.threadId !== threadId;
    const ackChanged = !!prev && prev.ack !== ack;
    if (!threadChanged && !ackChanged && !item.meta.earcon && !(ack && !prev)) return;
    const gapMs = prev?.ack && !ack ? ITEM_GAP_MS : threadChanged && !ack ? SKIP_GAP_MS : 0;
    this.cueSeq += 1;
    const cue = { id: `c${this.cueSeq}`, key: item.key, kind: item.meta.kind, threadId, earcon: item.meta.earcon, gapMs, heldSince: null, sent: false };
    this.order.push({ item, start: 0, end: 0, speech: '', timeline: null, offset: 0, fed: false, cue });
  }

  /**
   * No voice connected (the socket closed while idle and is reopening): a cue at
   * the head of what is left needs none — its earcon and the card change it
   * carries go out now; the words after it wait for the voice.
   */
  private sendHeadCues(): void {
    if (this.current) return;
    while (this.next < this.order.length) {
      const seg = this.order[this.next];
      if (seg.item.interruptedAt !== null || (seg.cue && seg.fed)) {
        this.next += 1;
        continue;
      }
      if (!seg.cue || !this.earlierDelivered()) return;
      seg.fed = true;
      this.next += 1;
      if (!seg.cue.sent) {
        seg.cue.sent = true;
        this.deps.cue?.(seg.cue);
      }
    }
  }

  /** Every earlier utterance has received all of its audio (or never will): a cue scheduled now lands after it. */
  private earlierDelivered(): boolean {
    for (const tl of this.timelines.values()) {
      if (tl === this.current) continue;
      if (!(tl.done || tl.cancelled || tl.failed || tl.lostAt !== null)) return false;
    }
    return true;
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

  private hasUnfed(): boolean {
    for (let i = this.next; i < this.order.length; i++) {
      const seg = this.order[i];
      if (seg.item.interruptedAt === null && (seg.speech || (seg.cue && !seg.cue.sent))) return true;
    }
    return false;
  }

  /** Appends the words that started playing since the last tick to the echo reference. */
  private logSpoken(tl: UtteranceTimeline, started: number, now: number): void {
    if (started <= tl.logged) return;
    const word = /[\p{L}\p{N}'’]+/gu;
    word.lastIndex = tl.logged;
    let m: RegExpExecArray | null;
    while ((m = word.exec(tl.speech)) && m.index < started) {
      // After a long silence this is a new stretch of speech: the old one cannot echo any more.
      if (this.echoWords.length && now - this.echoWords[this.echoWords.length - 1].at > ECHO_STRETCH_GAP_MS) this.echoWords = [];
      for (const w of words(m[0])) this.echoWords.push({ word: w, at: now });
      tl.logged = m.index + m[0].length;
    }
    if (tl.logged < started && !/[\p{L}\p{N}]/u.test(tl.speech.slice(tl.logged, started))) tl.logged = started;
    if (this.echoWords.length > ECHO_MAX_WORDS) this.echoWords = this.echoWords.slice(-ECHO_MAX_WORDS);
  }

  /**
   * Feeds whole sentences while there is room: less than BUFFER_AHEAD_MS of audio
   * waiting to be played (counting text the provider has not answered yet as the
   * least audio it can become) and less than PENDING_CHARS unanswered. The gate
   * is real audio (received − played), never the caption estimate — an estimate
   * that runs slow must not be able to stop the voice. `force` pushes one sentence
   * regardless (starvation watchdog).
   */
  private pump(force = false): void {
    if (this.silent) {
      // Shown as text: these sentences are finished, they must not be spoken when a voice comes back.
      // Cues still go out: an earcon / a card change does not need a voice.
      for (; this.next < this.order.length; this.next++) {
        const seg = this.order[this.next];
        if (seg.cue && !seg.cue.sent && seg.item.interruptedAt === null) {
          seg.cue.sent = true;
          this.deps.cue?.(seg.cue);
        }
        seg.fed = true;
      }
      return;
    }
    const tts = this.deps.tts();
    if (!tts || !tts.ready) {
      this.sendHeadCues();
      return;
    }
    const speed = this.deps.speed?.() || 1;
    while (this.next < this.order.length) {
      const seg = this.order[this.next];
      if (seg.item.interruptedAt !== null || (seg.cue && seg.fed)) {
        this.next += 1;
        continue;
      }
      if (seg.cue) {
        // Utterance break: what came before is one TTS utterance, what follows another.
        if (this.current) {
          tts.endUtterance();
          this.current = null;
        }
        const now = this.deps.now();
        seg.cue.heldSince ??= now;
        if (!this.earlierDelivered() && now - seg.cue.heldSince < CUE_WAIT_MS) return;
        seg.fed = true;
        this.next += 1;
        if (!seg.cue.sent) {
          seg.cue.sent = true;
          this.deps.cue?.(seg.cue);
        }
        continue;
      }
      if (!seg.speech) {
        seg.fed = true;
        this.next += 1;
        continue;
      }
      if (this.current) {
        const tl = this.current;
        const played = this.deps.playedMs(tl.id);
        const heard = Math.max(tl.receivedMs, played); // self-clocked voices deliver no PCM
        const buffered = heard - played;
        const unanswered = tl.speech.length - tl.coveredChars(heard, MAX_CHARS_PER_SEC * speed);
        // Text already on its way counts as the audio it will become (at least): the buffer is not
        // overshot by a burst. With nothing unanswered a low buffer ALWAYS lets the next sentence out.
        const pendingLimit = Math.min(PENDING_CHARS, ((BUFFER_AHEAD_MS - buffered) * MAX_CHARS_PER_SEC * speed) / 1000);
        const room = buffered < BUFFER_AHEAD_MS && (unanswered <= 0 || unanswered < pendingLimit);
        if (!room && !force) return;
      } else {
        this.seq += 1;
        this.current = new UtteranceTimeline(`u${this.seq}`, this.rate * speed, tts.hasAlignment);
        this.timelines.set(this.current.id, this.current);
        this.deps.utteranceBegins?.(this.current.id, { ...seg.item.meta, key: seg.item.key });
        tts.beginUtterance(this.current.id);
      }
      const tl = this.current;
      seg.timeline = tl;
      this.lastFeedAt = this.deps.now();
      if (tl.fedAt === null) tl.fedAt = this.lastFeedAt;
      tl.heardAtFeed = Math.max(tl.receivedMs, this.deps.playedMs(tl.id));
      seg.offset = tl.feed(`${seg.speech} `);
      seg.fed = true;
      tts.speak(seg.speech);
      this.deps.onFeed?.(tl.id, seg.speech);
      this.next += 1;
      const item = seg.item;
      if (item.paragraph && item.closed && item.segments[item.segments.length - 1] === seg) tts.checkpoint?.();
      if (force) break;
    }
    if (!this.turnOpen && this.current && !this.hasUnfed()) {
      tts.endUtterance();
      this.current = null;
    }
  }

  /**
   * Starvation watchdog. Speech is owed (sentences not fed, or fed text the
   * provider never answered) while nothing is buffered and nothing plays:
   * after STARVE_NUDGE_MS push the next sentence / ask for a flush; after
   * STARVE_FAIL_MS report the provider so the engine fails over — and if nobody
   * takes the text, show it. "Thinking…" can not hide a silent voice.
   */
  private watchStarvation(now: number, audioFlowing: boolean): void {
    if (audioFlowing) this.lastFlowAt = now;
    if (this.silent || audioFlowing) {
      this.starvedSince = null;
      return;
    }
    let unanswered: UtteranceTimeline | null = null;
    for (const [id, tl] of this.timelines) {
      if (tl.done || tl.cancelled || tl.failed || tl.lostAt !== null || tl.fedAt === null) continue;
      if (Math.max(tl.receivedMs, this.deps.playedMs(id)) <= tl.heardAtFeed) unanswered = tl;
    }
    if (!unanswered && !this.hasUnfed()) {
      this.starvedSince = null;
      return;
    }
    if (this.starvedSince === null) {
      // Starved since the text went out, or since the last audio stopped — whichever is later.
      const since = unanswered ? Math.max(this.lastFeedAt, this.lastFlowAt) : now;
      this.starvedSince = Number.isFinite(since) ? since : now;
      this.nudged = false;
    }
    const starved = now - this.starvedSince;
    if (!this.nudged && starved >= STARVE_NUDGE_MS) {
      this.nudged = true;
      this.pump(true);
      this.deps.tts()?.checkpoint?.();
    }
    if (starved < STARVE_FAIL_MS) return;
    this.starvedSince = now;
    this.nudged = false;
    // Normally the engine switches provider, which hands the unspoken text to the next voice (onTtsLost).
    this.deps.onStall?.(unanswered?.id ?? null);
    if (unanswered && unanswered.lostAt === null && !unanswered.failed) {
      unanswered.failed = true; // nobody took over: this utterance's captions show in full from now on
      if (this.current === unanswered) this.current = null;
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
