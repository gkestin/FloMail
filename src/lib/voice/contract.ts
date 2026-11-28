/**
 * Voice v3 wire contract shared by the client engine (src/lib/voice/*), the
 * token route (/api/voice/token) and the brain (/api/agent/turn in voice mode).
 * Isomorphic: types and constants only. See docs/VOICE-V3.md.
 */

import type { AttentionMode } from '@/lib/agent/types';

export type SttProviderId = 'deepgram-flux' | 'elevenlabs-scribe' | 'webspeech';
export type TtsProviderId = 'deepgram-aura' | 'elevenlabs' | 'webspeech';

export const STT_PROVIDER_ORDER: readonly SttProviderId[] = ['deepgram-flux', 'elevenlabs-scribe', 'webspeech'];
/** Auto order: ElevenLabs gives char-level alignment (exact captions); Aura is the fast, cheap fallback. */
export const TTS_PROVIDER_ORDER: readonly TtsProviderId[] = ['elevenlabs', 'deepgram-aura', 'webspeech'];

/** Capture format every STT adapter receives from capture.ts. */
export const CAPTURE_SAMPLE_RATE = 16_000;
/** Frame length handed to adapters (Deepgram recommends 80 ms; Scribe accepts 100 ms–1 s). */
export const CAPTURE_FRAME_MS = 80;
/** PCM sample rate requested from TTS vendors. */
export const TTS_SAMPLE_RATE = 24_000;

/**
 * Speaking-speed setting and each vendor's NATIVE, pitch-preserving range (LIVE-VERIFIED
 * 2026-11-28, scripts/voice/probe-speed-pitch.mjs: Aura 0.8/1.2/1.5 and ElevenLabs 0.8/1.2
 * change duration as asked with median F0 within ±7 %; Aura rejects 1.8, ElevenLabs rejects 1.4).
 * Never use AudioBufferSourceNode.playbackRate for speed — resampling ×1.25 raised F0 226 → 270 Hz.
 * Speed beyond a vendor's range is made up client-side with a pitch-preserving time-stretch.
 */
export const SPEED_RANGE = { min: 0.7, max: 1.5 } as const;
export const NATIVE_SPEED_RANGE: Readonly<Record<'deepgram-aura' | 'elevenlabs', { min: number; max: number }>> = {
  'deepgram-aura': { min: 0.7, max: 1.5 },
  elevenlabs: { min: 0.7, max: 1.2 },
};

export interface VoiceTokenRequest {
  sessionId: string;
  want: Array<'stt' | 'tts'>;
  prefer?: {
    stt?: SttProviderId | 'auto';
    tts?: TtsProviderId | 'auto';
    /** Vendor voice/model id for TTS (e.g. 'aura-2-thalia-en' or an ElevenLabs voice id); server validates. */
    ttsVoice?: string;
    /** Speaking rate multiplier (1 = normal); applied vendor-side when supported, else client-side. */
    ttsSpeed?: number;
  };
  /** Thread on screen (for STT keyterms) when the session focus may be stale. */
  threadId?: string;
  /** Providers that just failed on this client; the server skips them. */
  exclude?: { stt?: SttProviderId[]; tts?: TtsProviderId[] };
}

export type SttGrant =
  | {
      provider: 'deepgram-flux';
      /** Short-lived JWT; open the socket with subprotocols ['bearer', token]. */
      token: string;
      expiresAt: number;
      /** e.g. wss://api.deepgram.com/v2/listen */
      url: string;
      model: string; // flux-general-en
      eotThreshold: number;
      eotTimeoutMs: number;
      keyterms: string[];
    }
  | {
      provider: 'elevenlabs-scribe';
      /** Single-use token; query param `token`. */
      token: string;
      expiresAt: number;
      url: string; // wss://api.elevenlabs.io/v1/speech-to-text/realtime
      model: string; // scribe_v3_live
      vadSilenceSecs: number;
      keyterms: string[];
    }
  | { provider: 'webspeech'; lang: string };

export type TtsGrant =
  | {
      provider: 'deepgram-aura';
      token: string; // JWT, subprotocols ['bearer', token]
      expiresAt: number;
      url: string; // wss://api.deepgram.com/v1/speak
      model: string; // aura-2-…-en
      sampleRate: number;
      /** Only set when the vendor applies it; otherwise the client adjusts playback. */
      speed?: number;
    }
  | {
      provider: 'elevenlabs';
      token: string; // single-use; query param `single_use_token`
      expiresAt: number;
      url: string; // wss://api.elevenlabs.io/v1/text-to-speech/{voice_id}/multi-stream-input (one socket per session, one context per utterance)
      model: string; // eleven_flash_v2_5
      voiceId: string;
      sampleRate: number;
      speed?: number;
    }
  | { provider: 'webspeech'; lang: string; rate?: number };

export interface VoiceGrants {
  stt?: SttGrant;
  tts?: TtsGrant;
  /** What the server could offer right now (for the settings UI and fallback). */
  available: { stt: SttProviderId[]; tts: TtsProviderId[] };
  /** Human-readable reasons a configured provider was skipped (shown as notices). */
  notes?: string[];
}

/** Client-side timings of one voice turn (ms since end of turn unless noted). Sent with the NEXT turn. */
export interface ClientTurnMetrics {
  turnId: string;
  sttProvider: SttProviderId;
  ttsProvider: TtsProviderId;
  /** Speech duration of the utterance. */
  utteranceMs?: number;
  /** End of speech (vendor estimate) → end-of-turn decision. */
  endpointMs?: number;
  /** End-of-turn decision → request sent. */
  requestMs?: number;
  /** → first SSE event. */
  firstEventMs?: number;
  /** → first text to speak (assistant_text delta or speak event). */
  firstTextMs?: number;
  /** → first audio sample played. */
  firstAudioMs?: number;
  interrupted?: boolean;
  reflex?: boolean;
}

/** Server-side timings of one turn, emitted as a `turn_metrics` UIEvent. */
export interface ServerTurnMetrics {
  turnId?: string;
  path: 'reflex' | 'model' | 'canned' | 'guard';
  modelId?: string;
  /** Request received → session + token loaded. */
  loadMs?: number;
  /** → first model token (first model call). */
  firstTokenMs?: number;
  modelCalls?: number;
  toolMs?: number;
  totalMs: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
}

export interface VoiceTurnExtras {
  /** The previous agent reply was cut off; this is the part the user actually heard. */
  interrupted?: { spokenText: string };
  /** Metrics of the previous turn (the client only knows them after playback started). */
  client?: ClientTurnMetrics;
  /** false disables the reflex layer for this turn (Settings → "Instant commands"). Default true. */
  reflex?: boolean;
  /** Client-generated id echoed back in `turn_metrics`. */
  turnId?: string;
  /** Looking at the screen or listening only (docs/VOICE-V3.md §9.4). Default 'screen'. */
  attention?: AttentionMode;
}

/** Non-utterance turns in voice mode. */
export type VoiceTurnEvent = 'open' | 'focus_changed';
