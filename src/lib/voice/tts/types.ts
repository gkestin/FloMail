/** TTS adapter contract (docs/VOICE-V3.md §4). One instance = one provider connection for the session. */
import type { TtsGrant, TtsProviderId } from '../contract';
import type { AdapterError } from '../emitter';

/** Character timing of an audio chunk; times are ms from the START OF THE UTTERANCE. */
export interface TtsAlignment {
  chars: string[];
  startMs: number[];
  durMs: number[];
}

export interface TtsAudio {
  pcm: Int16Array;
  sampleRate: number;
  utteranceId: string;
  alignment?: TtsAlignment;
}

/** "The first `chars` characters of this utterance take `audioMs` of audio" (providers without alignment). */
export interface TtsMark {
  utteranceId: string;
  chars: number;
  audioMs: number;
}

export interface TtsEvents {
  open: void;
  audio: TtsAudio;
  mark: TtsMark;
  /** Every byte of this utterance has been delivered (or it was cancelled). */
  utteranceDone: string;
  error: AdapterError;
  close: { code?: number; reason?: string; expected: boolean };
}

/** Adapters that play audio themselves (speechSynthesis) are their own playback clock. */
export interface TtsClock {
  playedMs(utteranceId: string): number;
  isPlaying(): boolean;
}

export interface TtsAdapter {
  readonly provider: TtsProviderId;
  /** Connected and able to take text right now. */
  readonly ready: boolean;
  /** Character-level alignment comes with the audio (exact captions). */
  readonly hasAlignment: boolean;
  readonly clock?: TtsClock;
  connect(grant: TtsGrant): Promise<void>;
  beginUtterance(id: string): void;
  /** One whole sentence (the speech queue chunks). */
  speak(text: string): void;
  /** A paragraph ended mid-utterance: providers without alignment may emit a sync `mark`. */
  checkpoint?(): void;
  /** No more text for this utterance: synthesize what is buffered. */
  endUtterance(): void;
  /** Barge-in: stop generating; audio that still arrives for the utterance is dropped. */
  cancel(): void;
  /**
   * Native speed for the NEXT utterance, when the vendor takes it per utterance
   * (ElevenLabs: per context, VOICE-UX §8.5). Returns the speed it will use.
   */
  setSpeed?(speed: number): number;
  close(): void;
  on<K extends keyof TtsEvents>(type: K, fn: (payload: TtsEvents[K]) => void): () => void;
}
