/** STT adapter contract (docs/VOICE-V3.md §4). One adapter instance = one provider connection. */
import type { SttGrant, SttProviderId } from '../contract';
import type { AdapterError } from '../emitter';

export type SttEndReason = 'model' | 'timeout' | 'commit' | 'final';

export interface SttInterim {
  text: string;
  /** Scribe `turn_probability` / Flux `end_of_turn_confidence`. */
  turnProbability?: number;
}

export interface SttEndOfTurn {
  text: string;
  reason: SttEndReason;
  turnProbability?: number;
}

export interface SttEvents {
  /** The provider is ready for audio. */
  open: void;
  /** The provider detected the start of speech. */
  speechStart: void;
  interim: SttInterim;
  endOfTurn: SttEndOfTurn;
  /** Flux EagerEndOfTurn / TurnResumed: speculative end, then "no, still talking". */
  hint: { kind: 'eager_end' | 'resumed' };
  error: AdapterError;
  /** The connection is gone. `expected` = we closed it. */
  close: { code?: number; reason?: string; expected: boolean };
}

export interface SttAdapter {
  readonly provider: SttProviderId;
  /** false = the adapter captures the microphone itself (Web Speech). */
  readonly needsAudio: boolean;
  /** false = cannot listen while the agent speaks (no voice barge-in). */
  readonly fullDuplex: boolean;
  /** Resolves when the provider is ready; rejects with VoiceProviderError. */
  connect(grant: SttGrant): Promise<void>;
  /** 80 ms of 16 kHz PCM16. Silence must keep flowing while listening. */
  sendAudio(frame: Int16Array): void;
  /** Tap-to-send: close the current utterance now if the provider can. */
  forceEndOfTurn(): void;
  /** Half-duplex adapters: stop / resume listening around agent speech. */
  setListening?(on: boolean): void;
  close(): void;
  on<K extends keyof SttEvents>(type: K, fn: (payload: SttEvents[K]) => void): () => void;
}
