/**
 * Voice v3 wire contract shared by the client engine (src/lib/voice/*), the
 * token route (/api/voice/token) and the brain (/api/agent/turn in voice mode).
 * Isomorphic: types and constants only. See docs/VOICE-V3.md.
 */

import type { AttentionMode, CardActionKind, UIEvent } from '@/lib/agent/types';
import type { ReadPlace } from '@/lib/agent/read-plan';
import type { SnoozeOptionId } from '@/lib/snooze-options';

export type SttProviderId = 'deepgram-flux' | 'elevenlabs-scribe' | 'webspeech';
export type TtsProviderId = 'deepgram-aura' | 'elevenlabs' | 'webspeech';

/**
 * Auto order (Dec 2026): ElevenLabs Scribe v3 Live first — about 2.3 % of words wrong against Flux's
 * 5.7 % on independent streaming benchmarks (Coval, Oct–Nov 2026), at about half the price; Flux,
 * built for turn-taking more than accuracy, is the fallback.
 */
export const STT_PROVIDER_ORDER: readonly SttProviderId[] = ['elevenlabs-scribe', 'deepgram-flux', 'webspeech'];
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
  /**
   * Looking at the screen ('screen' = Brief) or listening only ('eyes-free' = Full),
   * computed by the client from interaction (docs/VOICE-UX.md §10) and sent with
   * every turn. Absent = Full: "Full is the fallback when unsure".
   */
  attention?: AttentionMode;
  /** Where the client's reader is in a read of the email on screen (absent = nothing is being read). */
  reading?: ReadingReport;
  /** `event: 'card_action'`: the tap or key. */
  cardAction?: CardAction;
  /**
   * The email whose card was on screen when the user started speaking (captured at
   * speech onset). "It" / "this" mean this email, not a focus the screen has not
   * shown yet (docs/VOICE-UX.md §16.6b).
   */
  displayedThreadId?: string;
  /**
   * The AI summary sentence the user last heard or tapped when they started speaking (VOICE-UX-V2
   * §12.7.1): "where does it say that?" points at its passage. `sentence` indexes `summary.sentences`
   * of that email's intro. Absent: the server takes the last sentence it spoke. C0.2: used only while
   * that summary is the last line the agent spoke — after an answer (or any later line) the server
   * points at that line's own evidence instead; the client may keep sending it.
   */
  summarySentence?: { threadId: string; sentence: number };
  /**
   * The client renders the v2 screen (VOICE-UX-V2; the voiceUiV2 setting, always once v2 is the
   * default): a short email's intro then arrives as a `reading` (reason 'intro', lead "From Maya
   * —") read in place, instead of a `speak intro` holding the body. Absent: the v1 shape.
   */
  ui?: 'v2';
}

/**
 * Non-utterance turns in voice mode: the session opened (the client's list becomes
 * the server-owned voice queue), the user opened an email by hand, or a card button /
 * key was used (`voice.cardAction`).
 */
export type VoiceTurnEvent = 'open' | 'focus_changed' | 'card_action';

/** A tap or key on a card, run as a `card_action` event turn (docs/VOICE-UX.md §16.6a). */
export interface CardAction {
  kind: CardActionKind;
  /**
   * The card's email. Acted on even when it is no longer the focus (the speech then names it).
   * Absent only for kinds that are not about one email: results_more, close_results,
   * accept_offer, back, open_result (which names `resultsId` + `ref`), and undo of a
   * pending item (`undoId` = the pending id).
   */
  threadId?: string;
  /** open_result: the row ('r2') or web source ('w2'); accept_offer: the offer id. */
  ref?: string;
  /** open_result / results_more / close_results / archive_rows: the results set (`MailResults.id`; absent = the most recent). */
  resultsId?: string;
  /** archive_rows: the rows ('r2', 'r3' …). */
  refs?: string[];
  /** kind 'snooze': the preset (lib/snooze-options.ts); 'custom' needs `customDate`. */
  option?: SnoozeOptionId;
  /** ISO 8601 with offset, for option 'custom'. */
  customDate?: string;
  /** kind 'undo': the undo-stack entry (from `action.undo.id`) or a pending item (`pending_action.pending.id`); absent = the newest (pending items first). */
  undoId?: string;
  /** A re-send of a failed card action (automatic after 3 s, or the Retry button). */
  retry?: boolean;
}

/** The client reader's place, sent as `voice.reading` with every turn while a read of that email (or page) has a place. */
export interface ReadingReport {
  /** The plan's threadId (for a page: `page:<ref>`). */
  threadId: string;
  /** What is being read (absent = 'email'). */
  source?: 'email' | 'page';
  /** source 'page': the web source ref the page was opened from ('w2'). */
  pageRef?: string;
  /** The plan's selection and, for 'latest' / 'message', the message read (so "go on" continues the same text). */
  which?: 'latest' | 'all' | 'message';
  messageId?: string;
  /** `plan.hash` of the plan being read; a report for another hash is ignored. */
  hash: string;
  place: ReadPlace;
  state: 'reading' | 'paused' | 'ended';
  /** Epoch ms of the report (when the place was last current). */
  at: number;
}

/**
 * POST /api/agent/commit-pending (docs/VOICE-TOOLS.md §13.2): commit ONE pending item now — the
 * client calls it at the item's commitAt (or at once when the tab closes, by sendBeacon). Several
 * unsubscribes may be pending at once (newsletter triage), each with its own id; a request names one.
 */
export interface PendingCommitRequest {
  sessionId: string;
  kind: 'unsubscribe';
  /**
   * The pending item (`pending_action.pending.id`). Required for an early commit; a request
   * without it (older clients) commits only the session's items that are already due.
   */
  id: string;
  /** sendBeacon (no Authorization header): the Firebase ID token in the body. */
  idToken?: string;
}

export interface PendingCommitResponse {
  /**
   * done — committed now · retrying — a transient failure: still pending (undo still works) with a
   * new commitAt · failed — given up (the email is back in the inbox) · busy — another commit holds
   * it right now · not_due — commitAt is still ahead (requests without an id) · gone — not pending
   * any more (committed, undone or failed earlier: the events say which, when the server still knows).
   */
  status: 'done' | 'retrying' | 'failed' | 'busy' | 'not_due' | 'gone';
  /**
   * Through the same reducer as a turn's: done → pending_committed · retrying → pending_action with
   * the new commitAt · failed → pending_cancelled + tool_finished (Retry) · gone → pending_committed
   * or pending_cancelled (what became of it), or none · busy / not_due → none.
   */
  events: UIEvent[];
  /** Said only on a failure (the commit itself is silent, §14.9). */
  spoken?: string;
  /** busy / not_due / retrying: ask again after this long (a busy commit usually ends within seconds). */
  retryAfterMs?: number;
  /**
   * busy / not_due / retrying: WHEN to ask again, absolute epoch ms in the server's clock (the item's
   * commitAt; for busy, now + retryAfterMs) — what the client re-arms its timer to (C0.3).
   */
  commitAt?: number;
}

/** How long a receipt stays in the outcome slot (client). Voice "undo" outlives it (UNDO_STACK_MAX_AGE_MS). */
export const RECEIPT_MS = 10_000;
