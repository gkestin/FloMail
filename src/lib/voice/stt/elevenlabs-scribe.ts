/**
 * ElevenLabs Scribe v3 Live — LIVE-VERIFIED protocol, see docs/VOICE-V3.md and
 * scripts/voice/probe-stt-scribe.mjs.
 *
 *   wss://…/v1/speech-to-text/realtime?model_id=scribe_v3_live&token=…&audio_format=pcm_16000
 *        &commit_strategy=vad&vad_silence_threshold_secs=…&language_code=en&keyterms=…
 *   → {"message_type":"input_audio_chunk","audio_base_64":…,"commit":false,"sample_rate":16000}
 *   ← session_started | partial_transcript {text, turn_probability} | committed_transcript {text} | *_error
 *
 * The server closes after 15 s without client messages: the engine keeps
 * sending audio (silence included) for as long as it is listening.
 */
import { CAPTURE_SAMPLE_RATE, type SttGrant } from '../contract';
import { Emitter, SOCKET_OPEN, VoiceProviderError, browserSocket, type SocketFactory, type SocketLike } from '../emitter';
import { int16ToBase64 } from '../pcm';
import { capitalizeFirst, hasWords } from '../text';
import type { SttAdapter, SttEvents } from './types';

export type ScribeGrant = Extract<SttGrant, { provider: 'elevenlabs-scribe' }>;

const CONNECT_TIMEOUT_MS = 6000;
/** Scribe accepts 100 ms–1 s chunks; two 80 ms capture frames per message. */
const FRAMES_PER_CHUNK = 2;
const MAX_BUFFERED_FRAMES = 25;

export function buildScribeUrl(grant: ScribeGrant): string {
  const qs = new URLSearchParams({
    model_id: grant.model,
    token: grant.token,
    audio_format: `pcm_${CAPTURE_SAMPLE_RATE}`,
    commit_strategy: 'vad',
    vad_silence_threshold_secs: String(grant.vadSilenceSecs),
    language_code: 'en',
  });
  for (const term of grant.keyterms) if (term.trim()) qs.append('keyterms', term.trim());
  return `${grant.url}?${qs.toString()}`;
}

export function encodeScribeAudio(pcm: Int16Array, commit = false): string {
  return JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: int16ToBase64(pcm), commit, sample_rate: CAPTURE_SAMPLE_RATE });
}

export type ScribeMessage =
  | { kind: 'started' }
  | { kind: 'partial'; text: string; turnProbability?: number }
  | { kind: 'committed'; text: string }
  | { kind: 'error'; type: string; message: string; unavailable: boolean }
  | { kind: 'other'; type: string };

const UNAVAILABLE_ERRORS = /auth|quota|unaccepted|resource_exhausted|rate_limit|payment|forbidden/i;

export function parseScribeMessage(raw: string): ScribeMessage | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = typeof m.message_type === 'string' ? m.message_type : typeof m.type === 'string' ? m.type : '';
  if (type === 'session_started') return { kind: 'started' };
  if (type === 'partial_transcript') {
    return { kind: 'partial', text: typeof m.text === 'string' ? m.text : '', turnProbability: typeof m.turn_probability === 'number' ? m.turn_probability : undefined };
  }
  if (type === 'committed_transcript') return { kind: 'committed', text: typeof m.text === 'string' ? m.text : '' };
  if (type === 'error' || type === 'quota_exceeded' || type.endsWith('_error') || typeof m.error === 'string') {
    const message = String(m.error ?? m.message ?? m.reason ?? type);
    return { kind: 'error', type: type || 'error', message, unavailable: UNAVAILABLE_ERRORS.test(`${type} ${message}`) };
  }
  return { kind: 'other', type };
}

function concat(frames: Int16Array[]): Int16Array {
  const out = new Int16Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}

export class ElevenLabsScribeStt implements SttAdapter {
  readonly provider = 'elevenlabs-scribe' as const;
  readonly needsAudio = true;
  readonly fullDuplex = true;
  private readonly events = new Emitter<SttEvents>();
  private ws: SocketLike | null = null;
  private ready = false;
  private closing = false;
  private pending: Int16Array[] = [];
  private speaking = false;
  private lastProbability: number | undefined;

  constructor(private readonly createSocket: SocketFactory = browserSocket) {}

  on<K extends keyof SttEvents>(type: K, fn: (payload: SttEvents[K]) => void): () => void {
    return this.events.on(type, fn);
  }

  connect(grant: SttGrant): Promise<void> {
    if (grant.provider !== 'elevenlabs-scribe') return Promise.reject(new VoiceProviderError('unavailable', 'Wrong grant for ElevenLabs Scribe'));
    this.closing = false;
    this.ready = false;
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
        ws = this.createSocket(buildScribeUrl(grant));
      } catch (e) {
        reject(new VoiceProviderError('unavailable', e instanceof Error ? e.message : 'Could not open the ElevenLabs socket'));
        return;
      }
      const timer = setTimeout(() => {
        fail('ElevenLabs speech recognition did not answer');
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, CONNECT_TIMEOUT_MS);
      this.ws = ws;
      const becomeReady = (): void => {
        if (this.ready || this.ws !== ws) return;
        this.ready = true;
        settled = true;
        clearTimeout(timer);
        this.flush();
        resolve();
        this.events.emit('open');
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws || typeof ev.data !== 'string') return;
        const m = parseScribeMessage(ev.data);
        if (!m) return;
        if (m.kind === 'started') becomeReady();
        else if (m.kind === 'error' && !this.ready) fail(`ElevenLabs speech recognition: ${m.message}`);
        else this.onMessage(m);
      };
      ws.onerror = () => fail('Could not connect to ElevenLabs speech recognition');
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        const wasReady = this.ready;
        this.ready = false;
        if (!wasReady) {
          fail(`ElevenLabs closed the connection (${ev.code ?? 'no code'}${ev.reason ? ` ${ev.reason}` : ''})`);
          return;
        }
        if (!this.closing && ev.code === 1008) this.events.emit('error', { kind: 'unavailable', message: `ElevenLabs closed the connection (${ev.reason || ev.code})` });
        this.events.emit('close', { code: ev.code, reason: ev.reason, expected: this.closing });
      };
    });
  }

  sendAudio(frame: Int16Array): void {
    if (!this.ws) return;
    this.pending.push(frame);
    if (!this.ready) {
      if (this.pending.length > MAX_BUFFERED_FRAMES) this.pending.shift();
      return;
    }
    if (this.pending.length >= FRAMES_PER_CHUNK) this.flush();
  }

  forceEndOfTurn(): void {
    const ws = this.ws;
    if (!ws || !this.ready || ws.readyState !== SOCKET_OPEN) return;
    const audio = concat(this.pending);
    this.pending = [];
    ws.send(encodeScribeAudio(audio, true));
  }

  close(): void {
    this.closing = true;
    this.pending = [];
    try {
      this.ws?.close(1000);
    } catch {
      /* already closed */
    }
  }

  private flush(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== SOCKET_OPEN || !this.pending.length) return;
    while (this.pending.length >= FRAMES_PER_CHUNK) ws.send(encodeScribeAudio(concat(this.pending.splice(0, FRAMES_PER_CHUNK))));
  }

  private onMessage(m: ScribeMessage): void {
    switch (m.kind) {
      case 'partial': {
        this.lastProbability = m.turnProbability;
        if (!hasWords(m.text)) return;
        if (!this.speaking) {
          this.speaking = true;
          this.events.emit('speechStart');
        }
        this.events.emit('interim', { text: capitalizeFirst(m.text.trim()), turnProbability: m.turnProbability });
        return;
      }
      case 'committed': {
        this.speaking = false;
        const turnProbability = this.lastProbability;
        this.lastProbability = undefined;
        this.events.emit('endOfTurn', { text: capitalizeFirst(m.text.trim()), reason: 'commit', turnProbability });
        return;
      }
      case 'error':
        this.events.emit('error', { kind: m.unavailable ? 'unavailable' : 'transient', message: m.message });
        return;
      default:
        return;
    }
  }
}
