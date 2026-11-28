/**
 * Deepgram Aura-2 TTS WebSocket (`/v1/speak`) — LIVE-VERIFIED protocol, see
 * docs/VOICE-V3.md and scripts/voice/probe-tts-deepgram*.mjs.
 *
 *   new WebSocket(url?model=…&encoding=linear16&sample_rate=24000, ['bearer', jwt])
 *   → {"type":"Speak","text":…} | {"type":"Flush"} | {"type":"Clear"} | {"type":"Close"}
 *   ← binary PCM16 (40 ms frames) | Metadata | Flushed | Cleared | Warning
 *
 * Aura starts speaking at sentence boundaries by itself and RATE-LIMITS flushes
 * (20 per 60 s): text is sent as it comes and flushed once at the end of an
 * utterance, plus a watchdog flush when text sits unspoken for 1.5 s.
 * Deepgram limits: 2,000 characters per Speak message (docs "Getting Started",
 * checked 2026-11-27), so long text is split. No timestamps: `Flushed` yields a
 * `mark` (characters ↔ audio duration) that the speech queue paces captions with.
 */
import { TTS_SAMPLE_RATE, type TtsGrant } from '../contract';
import { Emitter, SOCKET_OPEN, VoiceProviderError, browserSocket, type SocketFactory, type SocketLike } from '../emitter';
import { bytesToInt16, pcmDurationMs } from '../pcm';
import { endsWithTerminal, splitForLimit } from '../text';
import type { TtsAdapter, TtsEvents } from './types';

export type AuraGrant = Extract<TtsGrant, { provider: 'deepgram-aura' }>;

const CONNECT_TIMEOUT_MS = 6000;
export const AURA_MAX_SPEAK_CHARS = 1800;
const WATCHDOG_MS = 1500;
/** Stay under Deepgram's 20 flushes / 60 s. */
export const AURA_MAX_FLUSHES_PER_MINUTE = 18;
/** Safety net for a final flush that is never confirmed (rate limit): no audio for this long = done. */
const IDLE_DONE_MS = 4000;
/** Mid-utterance sync marks (long read-aloud) are at least this far apart. */
const CHECKPOINT_GAP_MS = 4000;
/** `Cleared` normally arrives in ~40 ms; never drop audio for longer than this. */
const CLEAR_TIMEOUT_MS = 1000;

export function buildAuraUrl(grant: AuraGrant): string {
  const qs = new URLSearchParams({ model: grant.model, encoding: 'linear16', sample_rate: String(grant.sampleRate || TTS_SAMPLE_RATE) });
  if (grant.speed && grant.speed !== 1) qs.set('speed', String(grant.speed));
  return `${grant.url}?${qs.toString()}`;
}

export type AuraMessage =
  | { kind: 'metadata' }
  | { kind: 'flushed'; sequenceId: number }
  | { kind: 'cleared'; sequenceId: number }
  | { kind: 'warning'; code: string; description: string }
  | { kind: 'error'; code: string; description: string }
  | { kind: 'other'; type: string };

export function parseAuraMessage(raw: string): AuraMessage | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = typeof m.type === 'string' ? m.type : '';
  const seq = typeof m.sequence_id === 'number' ? m.sequence_id : 0;
  if (type === 'Metadata') return { kind: 'metadata' };
  if (type === 'Flushed') return { kind: 'flushed', sequenceId: seq };
  if (type === 'Cleared') return { kind: 'cleared', sequenceId: seq };
  const code = String(m.code ?? m.warn_code ?? m.err_code ?? '');
  const description = String(m.description ?? m.warn_msg ?? m.err_msg ?? m.message ?? type);
  if (type === 'Warning') return { kind: 'warning', code, description };
  if (type === 'Error') return { kind: 'error', code, description };
  return { kind: 'other', type };
}

interface Utterance {
  id: string;
  sentChars: number;
  receivedMs: number;
  ended: boolean;
  done: boolean;
  cancelled: boolean;
}

interface FlushRecord {
  utterance: Utterance;
  chars: number;
  final: boolean;
}

export class DeepgramAuraTts implements TtsAdapter {
  readonly provider = 'deepgram-aura' as const;
  readonly hasAlignment = false;
  private readonly events = new Emitter<TtsEvents>();
  private ws: SocketLike | null = null;
  private opened = false;
  private closing = false;
  private sampleRate = TTS_SAMPLE_RATE;
  private current: Utterance | null = null;
  /** Utterances whose audio is still (or may still be) arriving, oldest first. */
  private active: Utterance[] = [];
  /** Most recently finished utterance: late audio (after the idle safety net) still belongs to it. */
  private last: Utterance | null = null;
  private flushes: FlushRecord[] = [];
  private flushTimes: number[] = [];
  /** A Clear is in flight: binary frames belong to cancelled speech until `Cleared`. */
  private clearing = false;
  private carry: Uint8Array | undefined;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private clearTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;

  constructor(
    private readonly createSocket: SocketFactory = browserSocket,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get ready(): boolean {
    return this.opened && this.ws?.readyState === SOCKET_OPEN;
  }

  on<K extends keyof TtsEvents>(type: K, fn: (payload: TtsEvents[K]) => void): () => void {
    return this.events.on(type, fn);
  }

  connect(grant: TtsGrant): Promise<void> {
    if (grant.provider !== 'deepgram-aura') return Promise.reject(new VoiceProviderError('unavailable', 'Wrong grant for Deepgram Aura'));
    this.sampleRate = grant.sampleRate || TTS_SAMPLE_RATE;
    this.closing = false;
    this.opened = false;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (message: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new VoiceProviderError('unavailable', message));
      };
      let ws: SocketLike;
      try {
        ws = this.createSocket(buildAuraUrl(grant), ['bearer', grant.token]);
      } catch (e) {
        reject(new VoiceProviderError('unavailable', e instanceof Error ? e.message : 'Could not open the Deepgram socket'));
        return;
      }
      const timer = setTimeout(() => {
        fail('Deepgram voice did not answer');
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, CONNECT_TIMEOUT_MS);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.opened = true;
        settled = true;
        clearTimeout(timer);
        resolve();
        this.events.emit('open');
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        if (typeof ev.data === 'string') this.onMessage(ev.data);
        else if (ev.data instanceof ArrayBuffer) this.onAudio(ev.data);
      };
      ws.onerror = () => fail('Could not connect to Deepgram voice');
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        const wasOpen = this.opened;
        this.opened = false;
        if (!wasOpen) {
          fail(`Deepgram voice closed the connection (${ev.code ?? 'no code'}${ev.reason ? ` ${ev.reason}` : ''})`);
          return;
        }
        if (!this.closing && ev.code === 1008) this.events.emit('error', { kind: 'unavailable', message: `Deepgram voice is not available (${ev.reason || ev.code})` });
        this.clearTimers();
        // Unfinished utterances are lost, not done: `close` tells the owner to re-feed them elsewhere.
        this.active = [];
        this.flushes = [];
        this.current = null;
        this.last = null;
        this.events.emit('close', { code: ev.code, reason: ev.reason, expected: this.closing });
      };
    });
  }

  beginUtterance(id: string): void {
    const u: Utterance = { id, sentChars: 0, receivedMs: 0, ended: false, done: false, cancelled: false };
    this.current = u;
    this.active.push(u);
  }

  speak(text: string): void {
    const u = this.current;
    const sentence = text.trim();
    if (!u || !sentence) return;
    for (const part of splitForLimit(`${sentence} `, AURA_MAX_SPEAK_CHARS)) this.send({ type: 'Speak', text: part });
    u.sentChars += sentence.length + 1;
    // Aura starts on its own at a sentence end; anything else needs a flush if no more text comes.
    this.armWatchdog(!endsWithTerminal(sentence));
  }

  endUtterance(): void {
    const u = this.current;
    if (!u) return;
    this.current = null;
    u.ended = true;
    this.armWatchdog(false);
    if (u.sentChars === 0) {
      this.finish(u);
      return;
    }
    // The end-of-utterance flush is never skipped: without it trailing text may never be spoken.
    this.flush(u, true);
  }

  /** A natural pause in a long read: ask for a sync mark if the flush budget allows. */
  checkpoint(): void {
    const u = this.current;
    if (!u || u.ended || u.sentChars === 0) return;
    if (this.now() - this.lastFlushAt < CHECKPOINT_GAP_MS) return;
    this.flush(u, false);
  }

  cancel(): void {
    this.armWatchdog(false);
    if (this.last) this.last.cancelled = true;
    if (!this.active.length) return;
    this.clearing = true;
    if (this.clearTimer) clearTimeout(this.clearTimer);
    this.clearTimer = setTimeout(() => {
      this.clearing = false;
    }, CLEAR_TIMEOUT_MS);
    this.carry = undefined;
    this.flushes = [];
    this.send({ type: 'Clear' });
    for (const u of [...this.active]) {
      u.cancelled = true;
      this.finish(u);
    }
    this.current = null;
  }

  close(): void {
    this.closing = true;
    this.clearTimers();
    this.active = [];
    this.flushes = [];
    this.current = null;
    const ws = this.ws;
    if (!ws) return;
    try {
      if (ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify({ type: 'Close' }));
      ws.close(1000);
    } catch {
      /* already closed */
    }
  }

  private send(message: Record<string, unknown>): void {
    const ws = this.ws;
    if (ws && this.opened && ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify(message));
  }

  private flush(u: Utterance, final: boolean): void {
    const now = this.now();
    this.flushTimes = this.flushTimes.filter((t) => now - t < 60_000);
    if (!final && this.flushTimes.length >= AURA_MAX_FLUSHES_PER_MINUTE) return;
    this.flushTimes.push(now);
    this.lastFlushAt = now;
    this.flushes.push({ utterance: u, chars: u.sentChars, final });
    this.send({ type: 'Flush' });
    if (final) this.armIdle();
  }

  private armWatchdog(on: boolean): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
    if (!on) return;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (this.current && !this.current.ended) this.flush(this.current, false);
    }, WATCHDOG_MS);
  }

  /** Safety net for an unconfirmed final flush: no audio for a while means it is over. */
  private armIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = null;
      for (const u of [...this.active]) if (u.ended) this.finish(u);
      this.flushes = this.flushes.filter((f) => !f.utterance.done);
    }, IDLE_DONE_MS);
  }

  private clearTimers(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    if (this.idle) clearTimeout(this.idle);
    if (this.clearTimer) clearTimeout(this.clearTimer);
    this.watchdog = null;
    this.idle = null;
    this.clearTimer = null;
  }

  private onAudio(data: ArrayBuffer): void {
    if (this.clearing) return;
    // Audio belongs to the oldest utterance that is still being delivered.
    const u = this.active[0] ?? this.last;
    if (!u || u.cancelled) return;
    const { pcm, carry } = bytesToInt16(data, this.carry);
    this.carry = carry;
    if (!pcm.length) return;
    u.receivedMs += pcmDurationMs(pcm.length, this.sampleRate);
    this.events.emit('audio', { pcm, sampleRate: this.sampleRate, utteranceId: u.id });
    if (u.ended) this.armIdle();
  }

  private onMessage(raw: string): void {
    const m = parseAuraMessage(raw);
    if (!m) return;
    switch (m.kind) {
      case 'flushed': {
        // Between Clear and Cleared any Flushed answers a flush that was cancelled.
        if (this.clearing) return;
        const record = this.flushes.shift();
        if (!record || record.utterance.done) return;
        const u = record.utterance;
        this.events.emit('mark', { utteranceId: u.id, chars: record.chars, audioMs: u.receivedMs });
        if (record.final) this.finish(u);
        return;
      }
      case 'cleared':
        this.clearing = false;
        this.carry = undefined;
        if (this.clearTimer) clearTimeout(this.clearTimer);
        this.clearTimer = null;
        return;
      case 'warning':
        // EXCESSIVE_FLUSH: the text is still spoken but this flush is never confirmed.
        if (/flush/i.test(`${m.code} ${m.description}`)) {
          const record = this.flushes.shift();
          if (record?.final) this.armIdle();
        }
        return;
      case 'error':
        this.events.emit('error', { kind: /auth|payment|quota|forbidden|insufficient/i.test(`${m.code} ${m.description}`) ? 'unavailable' : 'transient', message: `Deepgram voice: ${m.description}` });
        return;
      default:
        return;
    }
  }

  private finish(u: Utterance): void {
    if (u.done) return;
    u.done = true;
    this.active = this.active.filter((x) => x !== u);
    this.last = u;
    if (this.current === u) this.current = null;
    this.events.emit('utteranceDone', u.id);
  }
}
