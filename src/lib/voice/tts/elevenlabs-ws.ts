/**
 * ElevenLabs TTS, `multi-stream-input` WebSocket — LIVE-VERIFIED protocol, see
 * docs/VOICE-V3.md and scripts/voice/probe-tts-elevenlabs.mjs.
 *
 * ONE socket per session, one `context_id` per utterance. `auto_mode=true`:
 * send WHOLE SENTENCES only (word-by-word input doubles the audio). Server
 * messages are camelCase {audio, isFinal, alignment{chars, charStartTimesMs,
 * charDurationsMs}, contextId}; alignment times are cumulative per context (measured).
 * `{"error":"payment_required"|"quota_exceeded"}` or close 1008 = unavailable.
 */
import { NATIVE_SPEED_RANGE, TTS_SAMPLE_RATE, type TtsGrant } from '../contract';
import { Emitter, SOCKET_OPEN, VoiceProviderError, browserSocket, type SocketFactory, type SocketLike } from '../emitter';
import { base64ToInt16, pcmDurationMs } from '../pcm';
import type { TtsAdapter, TtsAlignment, TtsEvents } from './types';

export type ElevenLabsTtsGrant = Extract<TtsGrant, { provider: 'elevenlabs' }>;

const CONNECT_TIMEOUT_MS = 6000;
/** After the final flush: no audio for this long means the utterance is complete. */
const IDLE_DONE_MS = 1500;
/** Flushed but nothing ever arrived. */
const SILENT_DONE_MS = 6000;
export const ELEVENLABS_VOICE_SETTINGS = { stability: 0.5, similarity_boost: 0.8 } as const;

export function buildElevenLabsTtsUrl(grant: ElevenLabsTtsGrant): string {
  const qs = new URLSearchParams({
    model_id: grant.model,
    output_format: `pcm_${grant.sampleRate || TTS_SAMPLE_RATE}`,
    sync_alignment: 'true',
    auto_mode: 'true',
    inactivity_timeout: '180',
    single_use_token: grant.token,
  });
  return `${grant.url}?${qs.toString()}`;
}

export interface ElevenLabsChunk {
  contextId: string;
  audio: string | null;
  isFinal: boolean;
  alignment: { chars: string[]; startMs: number[]; durMs: number[] } | null;
  error: string | null;
  message: string | null;
}

function numberArray(v: unknown): number[] {
  return Array.isArray(v) ? v.map((n) => (typeof n === 'number' ? n : Number(n) || 0)) : [];
}

/** Tolerates camelCase (measured) and snake_case (documented) field names. */
export function parseElevenLabsMessage(raw: string): ElevenLabsChunk | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const a = (m.alignment ?? m.normalizedAlignment ?? m.normalized_alignment ?? null) as Record<string, unknown> | null;
  const chars = a && Array.isArray(a.chars) ? a.chars.map(String) : null;
  return {
    contextId: String(m.contextId ?? m.context_id ?? ''),
    audio: typeof m.audio === 'string' && m.audio ? m.audio : null,
    isFinal: (m.isFinal ?? m.is_final) === true,
    alignment: chars
      ? { chars, startMs: numberArray(a?.charStartTimesMs ?? a?.char_start_times_ms), durMs: numberArray(a?.charDurationsMs ?? a?.char_durations_ms) }
      : null,
    error: typeof m.error === 'string' ? m.error : null,
    message: typeof m.message === 'string' ? m.message : null,
  };
}

export function elevenLabsUnavailable(text: string, code?: number): boolean {
  return code === 1008 || /payment|quota|unauthor|forbidden|invalid.?(api|token)|voice.?not.?found|not.?permitted|subscription/i.test(text);
}

const nonSpace = (s: string): number => s.replace(/\s+/g, '').length;

interface Context {
  id: string;
  receivedMs: number;
  sentChars: number;
  alignedChars: number;
  ended: boolean;
  done: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export class ElevenLabsTts implements TtsAdapter {
  readonly provider = 'elevenlabs' as const;
  readonly hasAlignment = true;
  private readonly events = new Emitter<TtsEvents>();
  private ws: SocketLike | null = null;
  private opened = false;
  private closing = false;
  private grant: ElevenLabsTtsGrant | null = null;
  private current: Context | null = null;
  private contexts = new Map<string, Context>();
  private cancelled = new Set<string>();
  private speed: number | null = null;

  constructor(private readonly createSocket: SocketFactory = browserSocket) {}

  get ready(): boolean {
    return this.opened && this.ws?.readyState === SOCKET_OPEN;
  }

  on<K extends keyof TtsEvents>(type: K, fn: (payload: TtsEvents[K]) => void): () => void {
    return this.events.on(type, fn);
  }

  connect(grant: TtsGrant): Promise<void> {
    if (grant.provider !== 'elevenlabs') return Promise.reject(new VoiceProviderError('unavailable', 'Wrong grant for ElevenLabs TTS'));
    this.grant = grant;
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
        ws = this.createSocket(buildElevenLabsTtsUrl(grant));
      } catch (e) {
        reject(new VoiceProviderError('unavailable', e instanceof Error ? e.message : 'Could not open the ElevenLabs socket'));
        return;
      }
      const timer = setTimeout(() => {
        fail('ElevenLabs voice did not answer');
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, CONNECT_TIMEOUT_MS);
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
        if (this.ws === ws && typeof ev.data === 'string') this.onMessage(ev.data);
      };
      ws.onerror = () => fail('Could not connect to ElevenLabs voice');
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        const wasOpen = this.opened;
        this.opened = false;
        const text = `${ev.reason ?? ''}`;
        if (!wasOpen) {
          fail(`ElevenLabs voice closed the connection (${ev.code ?? 'no code'}${text ? ` ${text}` : ''})`);
          return;
        }
        if (!this.closing && elevenLabsUnavailable(text, ev.code)) {
          this.events.emit('error', { kind: 'unavailable', message: `ElevenLabs voice is not available (${text || ev.code})` });
        }
        // Whatever was in flight will never finish on this socket. It is NOT done: the owner
        // learns it from `close` and hands the unspoken sentences to the next connection.
        for (const ctx of this.contexts.values()) if (ctx.timer) clearTimeout(ctx.timer);
        this.contexts.clear();
        this.current = null;
        this.events.emit('close', { code: ev.code, reason: text, expected: this.closing });
      };
    });
  }

  beginUtterance(id: string): void {
    const ctx: Context = { id, receivedMs: 0, sentChars: 0, alignedChars: 0, ended: false, done: false, timer: null };
    this.current = ctx;
    this.contexts.set(id, ctx);
    // The first message of a context carries the voice settings.
    this.send({ text: ' ', context_id: id, voice_settings: { ...ELEVENLABS_VOICE_SETTINGS, speed: this.speed ?? this.grant?.speed ?? 1 } });
  }

  /** Native speed is per context: the next utterance opens one at this speed (no reconnect). */
  setSpeed(speed: number): number {
    this.speed = Math.min(NATIVE_SPEED_RANGE.elevenlabs.max, Math.max(NATIVE_SPEED_RANGE.elevenlabs.min, speed));
    return this.speed;
  }

  speak(text: string): void {
    const ctx = this.current;
    const sentence = text.trim();
    if (!ctx || !sentence) return;
    ctx.sentChars += nonSpace(sentence);
    this.send({ text: `${sentence} `, context_id: ctx.id });
  }

  endUtterance(): void {
    const ctx = this.current;
    if (!ctx) return;
    this.current = null;
    ctx.ended = true;
    this.send({ context_id: ctx.id, flush: true });
    this.checkDone(ctx);
  }

  cancel(): void {
    for (const ctx of [...this.contexts.values()]) {
      this.cancelled.add(ctx.id);
      this.send({ context_id: ctx.id, close_context: true });
      this.finish(ctx);
    }
    this.current = null;
  }

  close(): void {
    this.closing = true;
    for (const ctx of this.contexts.values()) if (ctx.timer) clearTimeout(ctx.timer);
    this.contexts.clear();
    this.current = null;
    const ws = this.ws;
    if (!ws) return;
    try {
      if (ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify({ close_socket: true }));
      ws.close(1000);
    } catch {
      /* already closed */
    }
  }

  private send(message: Record<string, unknown>): void {
    const ws = this.ws;
    if (ws && this.opened && ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify(message));
  }

  private onMessage(raw: string): void {
    const m = parseElevenLabsMessage(raw);
    if (!m) return;
    if (m.error) {
      const text = `${m.error} ${m.message ?? ''}`.trim();
      this.events.emit('error', { kind: elevenLabsUnavailable(text) ? 'unavailable' : 'transient', message: `ElevenLabs voice: ${text}` });
      return;
    }
    const ctx = this.contexts.get(m.contextId) ?? (m.contextId ? undefined : this.current ?? undefined);
    if (!ctx || this.cancelled.has(ctx.id)) return;
    if (m.audio) {
      const pcm = base64ToInt16(m.audio);
      const sampleRate = this.grant?.sampleRate || TTS_SAMPLE_RATE;
      let alignment: TtsAlignment | undefined;
      if (m.alignment) {
        // LIVE-VERIFIED (scripts/voice/probe-tts-elevenlabs-align.mjs): charStartTimesMs are
        // CUMULATIVE per context (chunk 2 starts where chunk 1's audio ended), not per chunk.
        alignment = { chars: m.alignment.chars, startMs: m.alignment.startMs, durMs: m.alignment.durMs };
        ctx.alignedChars += nonSpace(m.alignment.chars.join(''));
      }
      ctx.receivedMs += pcmDurationMs(pcm.length, sampleRate);
      this.events.emit('audio', { pcm, sampleRate, utteranceId: ctx.id, alignment });
    }
    if (m.isFinal) this.finish(ctx);
    else this.checkDone(ctx);
  }

  /**
   * There is no "flush complete" message: an ended utterance is done when the
   * alignment covers every character we sent, or when audio stops arriving.
   */
  private checkDone(ctx: Context): void {
    if (!ctx.ended || ctx.done) return;
    if (ctx.sentChars === 0 || (ctx.alignedChars >= ctx.sentChars && ctx.receivedMs > 0)) {
      this.send({ context_id: ctx.id, close_context: true });
      this.finish(ctx);
      return;
    }
    if (ctx.timer) clearTimeout(ctx.timer);
    ctx.timer = setTimeout(
      () => {
        this.send({ context_id: ctx.id, close_context: true });
        this.finish(ctx);
      },
      ctx.receivedMs > 0 ? IDLE_DONE_MS : SILENT_DONE_MS,
    );
  }

  private finish(ctx: Context): void {
    if (ctx.done) return;
    ctx.done = true;
    if (ctx.timer) clearTimeout(ctx.timer);
    this.contexts.delete(ctx.id);
    if (this.current === ctx) this.current = null;
    this.events.emit('utteranceDone', ctx.id);
  }
}
