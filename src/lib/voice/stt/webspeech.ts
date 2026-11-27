/**
 * Browser SpeechRecognition — the last-resort STT. Half-duplex: recognition is
 * paused while the agent speaks (the browser has no echo reference for it), so
 * there is no voice barge-in on this path; tap to interrupt.
 */
import type { SttGrant } from '../contract';
import { Emitter, VoiceProviderError } from '../emitter';
import { capitalizeFirst } from '../text';
import type { SttAdapter, SttEvents } from './types';

interface RecognitionAlternative {
  transcript: string;
}
interface RecognitionResult {
  isFinal: boolean;
  0: RecognitionAlternative;
}
interface RecognitionResultEvent {
  resultIndex: number;
  results: { length: number; [index: number]: RecognitionResult };
}
export interface RecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((ev: RecognitionResultEvent) => void) | null;
  onerror: ((ev: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
export type RecognitionFactory = () => RecognitionLike | null;

const browserRecognition: RecognitionFactory = () => {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: new () => RecognitionLike; webkitSpeechRecognition?: new () => RecognitionLike };
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return Ctor ? new Ctor() : null;
};

export function webSpeechSttSupported(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  return !!(w.SpeechRecognition ?? w.webkitSpeechRecognition);
}

const FATAL_ERRORS = new Set(['not-allowed', 'service-not-allowed', 'language-not-supported', 'audio-capture']);
const RESTART_DELAY_MS = 150;

export class WebSpeechStt implements SttAdapter {
  readonly provider = 'webspeech' as const;
  readonly needsAudio = false;
  readonly fullDuplex = false;
  private readonly events = new Emitter<SttEvents>();
  private rec: RecognitionLike | null = null;
  private wanted = false;
  private listening = true;
  private running = false;
  private speaking = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly create: RecognitionFactory = browserRecognition) {}

  on<K extends keyof SttEvents>(type: K, fn: (payload: SttEvents[K]) => void): () => void {
    return this.events.on(type, fn);
  }

  connect(grant: SttGrant): Promise<void> {
    const rec = this.create();
    if (!rec) return Promise.reject(new VoiceProviderError('unavailable', 'This browser has no speech recognition.'));
    rec.lang = grant.provider === 'webspeech' ? grant.lang : 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    this.rec = rec;
    this.wanted = true;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      rec.onstart = () => {
        this.running = true;
        if (settled) return;
        settled = true;
        resolve();
        this.events.emit('open');
      };
      rec.onresult = (ev) => this.onResult(ev);
      rec.onerror = (ev) => {
        const fatal = FATAL_ERRORS.has(ev.error);
        if (!settled && fatal) {
          settled = true;
          this.wanted = false;
          reject(new VoiceProviderError('unavailable', `Browser speech recognition: ${ev.error}`));
          return;
        }
        if (fatal) {
          this.wanted = false;
          this.events.emit('error', { kind: 'unavailable', message: `Browser speech recognition: ${ev.error}` });
        } else if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
          this.events.emit('error', { kind: 'transient', message: `Browser speech recognition: ${ev.error}` });
        }
      };
      rec.onend = () => {
        this.running = false;
        this.speaking = false;
        if (!this.wanted) {
          this.events.emit('close', { expected: true });
          return;
        }
        // Chrome ends recognition after silence or ~60 s: restart while we still want to listen.
        if (this.listening) this.scheduleStart();
      };
      this.startNow();
    });
  }

  sendAudio(): void {}

  /** Stopping makes the browser finalize whatever it has; onend restarts recognition. */
  forceEndOfTurn(): void {
    if (this.running) this.rec?.stop();
  }

  setListening(on: boolean): void {
    if (this.listening === on) return;
    this.listening = on;
    if (!this.wanted || !this.rec) return;
    if (on) this.scheduleStart();
    else if (this.running) this.rec.abort();
  }

  close(): void {
    this.wanted = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    try {
      this.rec?.abort();
    } catch {
      /* not started */
    }
    if (!this.running) this.events.emit('close', { expected: true });
  }

  private scheduleStart(): void {
    if (this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.wanted && this.listening && !this.running) this.startNow();
    }, RESTART_DELAY_MS);
  }

  private startNow(): void {
    try {
      this.rec?.start();
    } catch {
      /* already started */
    }
  }

  private onResult(ev: RecognitionResultEvent): void {
    let interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const result = ev.results[i];
      const text = result[0]?.transcript ?? '';
      if (result.isFinal) {
        this.speaking = false;
        this.events.emit('endOfTurn', { text: capitalizeFirst(text.trim()), reason: 'final' });
      } else {
        interim += text;
      }
    }
    const trimmed = interim.trim();
    if (!trimmed) return;
    if (!this.speaking) {
      this.speaking = true;
      this.events.emit('speechStart');
    }
    this.events.emit('interim', { text: capitalizeFirst(trimmed) });
  }
}
