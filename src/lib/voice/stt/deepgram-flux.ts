/**
 * Deepgram Flux (`/v2/listen`, model flux-general-en) — LIVE-VERIFIED protocol,
 * see docs/VOICE-V3.md and scripts/voice/probe-stt-deepgram.mjs.
 *
 *   new WebSocket(url?model=…&encoding=linear16&sample_rate=16000&eot_threshold=…&eot_timeout_ms=…&keyterm=…, ['bearer', jwt])
 *   → binary PCM16 frames;  ← {type:'Connected'} then {type:'TurnInfo', event, transcript, …} every ~240 ms
 *   close: {"type":"CloseStream"}
 */
import { CAPTURE_SAMPLE_RATE, type SttGrant } from '../contract';
import { Emitter, SOCKET_OPEN, VoiceProviderError, browserSocket, type SocketFactory, type SocketLike } from '../emitter';
import { capitalizeFirst } from '../text';
import type { SttAdapter, SttEvents } from './types';

export type FluxGrant = Extract<SttGrant, { provider: 'deepgram-flux' }>;

const CONNECT_TIMEOUT_MS = 6000;
/** Audio captured while the socket is still opening (speech must not be lost): 2 s. */
const MAX_BUFFERED_FRAMES = 25;

export function buildFluxUrl(grant: FluxGrant): string {
  const qs = new URLSearchParams({
    model: grant.model,
    encoding: 'linear16',
    sample_rate: String(CAPTURE_SAMPLE_RATE),
    eot_threshold: String(grant.eotThreshold),
    eot_timeout_ms: String(grant.eotTimeoutMs),
  });
  for (const term of grant.keyterms) if (term.trim()) qs.append('keyterm', term.trim());
  return `${grant.url}?${qs.toString()}`;
}

export type FluxMessage =
  | { kind: 'connected' }
  | { kind: 'turn'; event: string; transcript: string; turnIndex: number; confidence?: number; trigger?: string }
  | { kind: 'error'; code: string; description: string }
  | { kind: 'other'; type: string };

export function parseFluxMessage(raw: string): FluxMessage | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = typeof m.type === 'string' ? m.type : '';
  if (type === 'Connected') return { kind: 'connected' };
  if (type === 'TurnInfo') {
    return {
      kind: 'turn',
      event: typeof m.event === 'string' ? m.event : '',
      transcript: typeof m.transcript === 'string' ? m.transcript : '',
      turnIndex: typeof m.turn_index === 'number' ? m.turn_index : 0,
      confidence: typeof m.end_of_turn_confidence === 'number' ? m.end_of_turn_confidence : undefined,
      trigger: typeof m.trigger === 'string' ? m.trigger : undefined,
    };
  }
  if (type === 'Error' || type === 'FatalError') {
    return { kind: 'error', code: String(m.code ?? m.err_code ?? ''), description: String(m.description ?? m.err_msg ?? m.message ?? 'Deepgram error') };
  }
  return { kind: 'other', type };
}

/** Close codes / error texts that mean "this provider will not work now" rather than "try again". */
export function isUnavailable(code: number | undefined, text: string): boolean {
  if (code === 1008 || code === 4001 || code === 4003 || code === 4008) return true;
  return /unauthor|forbidden|invalid.?(api|token|credential)|payment|quota|insufficient|not.?allowed|expired/i.test(text);
}

export class DeepgramFluxStt implements SttAdapter {
  readonly provider = 'deepgram-flux' as const;
  readonly needsAudio = true;
  readonly fullDuplex = true;
  private readonly events = new Emitter<SttEvents>();
  private ws: SocketLike | null = null;
  private opened = false;
  private closing = false;
  private buffered: Int16Array[] = [];

  constructor(private readonly createSocket: SocketFactory = browserSocket) {}

  on<K extends keyof SttEvents>(type: K, fn: (payload: SttEvents[K]) => void): () => void {
    return this.events.on(type, fn);
  }

  connect(grant: SttGrant): Promise<void> {
    if (grant.provider !== 'deepgram-flux') return Promise.reject(new VoiceProviderError('unavailable', 'Wrong grant for Deepgram Flux'));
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
        ws = this.createSocket(buildFluxUrl(grant), ['bearer', grant.token]);
      } catch (e) {
        reject(new VoiceProviderError('unavailable', e instanceof Error ? e.message : 'Could not open the Deepgram socket'));
        return;
      }
      const timer = setTimeout(() => {
        fail('Deepgram speech recognition did not answer');
        this.dropSocket(ws);
      }, CONNECT_TIMEOUT_MS);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.opened = true;
        settled = true;
        clearTimeout(timer);
        for (const frame of this.buffered) ws.send(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
        this.buffered = [];
        resolve();
        this.events.emit('open');
      };
      ws.onmessage = (ev) => {
        if (this.ws === ws && typeof ev.data === 'string') this.onMessage(ev.data);
      };
      ws.onerror = () => fail('Could not connect to Deepgram speech recognition');
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        const wasOpen = this.opened;
        this.opened = false;
        const reason = ev.reason || '';
        if (!wasOpen) {
          fail(`Deepgram closed the connection (${ev.code ?? 'no code'}${reason ? ` ${reason}` : ''})`);
          return;
        }
        if (!this.closing && isUnavailable(ev.code, reason)) this.events.emit('error', { kind: 'unavailable', message: `Deepgram closed the connection (${ev.code})` });
        this.events.emit('close', { code: ev.code, reason, expected: this.closing });
      };
    });
  }

  sendAudio(frame: Int16Array): void {
    const ws = this.ws;
    if (ws && this.opened && ws.readyState === SOCKET_OPEN) {
      ws.send(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
      return;
    }
    if (ws && !this.opened) {
      this.buffered.push(frame);
      if (this.buffered.length > MAX_BUFFERED_FRAMES) this.buffered.shift();
    }
  }

  /** Flux has no verified client-side finalize; the assembler sends what is on screen and drops the late final. */
  forceEndOfTurn(): void {}

  close(): void {
    this.closing = true;
    this.buffered = [];
    const ws = this.ws;
    if (!ws) return;
    try {
      if (ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
      ws.close(1000);
    } catch {
      /* already closed */
    }
  }

  private dropSocket(ws: SocketLike): void {
    if (this.ws === ws) this.ws = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  private onMessage(raw: string): void {
    const m = parseFluxMessage(raw);
    if (!m) return;
    if (m.kind === 'error') {
      this.events.emit('error', { kind: isUnavailable(undefined, `${m.code} ${m.description}`) ? 'unavailable' : 'transient', message: m.description });
      return;
    }
    if (m.kind !== 'turn') return;
    const text = capitalizeFirst(m.transcript.trim());
    switch (m.event) {
      case 'StartOfTurn':
        this.events.emit('speechStart');
        if (text) this.events.emit('interim', { text, turnProbability: m.confidence });
        break;
      case 'Update':
        if (text) this.events.emit('interim', { text, turnProbability: m.confidence });
        break;
      case 'EndOfTurn':
        this.events.emit('endOfTurn', { text, reason: m.trigger === 'timeout' ? 'timeout' : 'model', turnProbability: m.confidence });
        break;
      case 'EagerEndOfTurn':
        this.events.emit('hint', { kind: 'eager_end' });
        break;
      case 'TurnResumed':
        this.events.emit('hint', { kind: 'resumed' });
        break;
      default:
        break;
    }
  }
}
