/**
 * Unified voice settings (read-aloud TTS + voice mode) and their localStorage
 * mirror. Firestore is the source of truth (see user-settings-persistence.ts);
 * FloMailApp mirrors every change here so TTSController can read synchronously
 * on first play without waiting for Firestore.
 *
 * Replaces the two previous settings blobs:
 *   ttsSettings       { voice: 'nova'|…, speed, useNaturalVoice }   (OpenAI voices)
 *   voiceModeSettings { voiceId, voiceLabel, speed, stability }    (ElevenLabs voices)
 */
import {
  DEFAULT_DEEPGRAM_VOICE,
  DEFAULT_VOICE_ID,
  DEFAULT_VOICE_LABEL,
  clampSpeed,
  normalizeDeepgramVoice,
  normalizeVoiceId,
  voiceLabelFor,
} from './voices';
import type { SttProviderId, TtsProviderId } from './voice/contract';
import type { VoicePrefs } from './voice/providers';

export type SttChoice = SttProviderId | 'auto';
export type TtsChoice = TtsProviderId | 'auto';

export interface VoiceSettings {
  /** ElevenLabs voice id (see ELEVENLABS_VOICES). */
  voiceId: string;
  /** Display name of voiceId, kept for logs/UI. */
  voiceLabel: string;
  /** 0.5–2.0. The vendor applies what it supports (ElevenLabs 0.7–1.2); the rest is playback rate. */
  speed: number;
  /** false → read-aloud uses the browser's system voice (no API call). */
  useNaturalVoice: boolean;
  // ── voice mode (v3: docs/VOICE-V3.md) ──
  /** Speech recognition for voice mode. Auto = ElevenLabs Scribe → Deepgram Flux → browser. */
  sttProvider: SttChoice;
  /** Voice for voice mode. Auto = ElevenLabs → Deepgram → system. */
  ttsProvider: TtsChoice;
  /** Deepgram Aura-2 model id (see DEEPGRAM_VOICES). */
  deepgramVoice: string;
  /** Talking over the agent interrupts it. Off = tap to interrupt (loud speakers). */
  voiceInterrupt: boolean;
  /** Short exact commands ("archive it", "skip") run without the model. */
  instantCommands: boolean;
  /** Show the per-turn latency line under the voice controls. */
  showTimings: boolean;
  /** Voice mode pauses itself (mic + connections closed) after this many minutes without anyone speaking. 0 = never. */
  autoPauseMinutes: AutoPauseMinutes;
  /**
   * Which defaults the stored settings were saved under (the whole object is saved on any change,
   * so a stored value may be an old default nobody chose). 2: auto-pause after 1 minute (was 5).
   */
  settingsRev: number;
}

export const SETTINGS_REV = 2;
export const AUTO_PAUSE_CHOICES = [1, 2, 5, 15, 0] as const;
export type AutoPauseMinutes = (typeof AUTO_PAUSE_CHOICES)[number];

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  voiceId: DEFAULT_VOICE_ID,
  voiceLabel: DEFAULT_VOICE_LABEL,
  speed: 1.0,
  useNaturalVoice: true,
  sttProvider: 'auto',
  ttsProvider: 'auto',
  deepgramVoice: DEFAULT_DEEPGRAM_VOICE,
  voiceInterrupt: true,
  instantCommands: true,
  showTimings: false,
  autoPauseMinutes: 1,
  settingsRev: SETTINGS_REV,
};

const STT_CHOICES: readonly SttChoice[] = ['auto', 'deepgram-flux', 'elevenlabs-scribe', 'webspeech'];
const TTS_CHOICES: readonly TtsChoice[] = ['auto', 'elevenlabs', 'deepgram-aura', 'webspeech'];

function oneOf<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return typeof value === 'string' && (choices as readonly string[]).includes(value) ? (value as T) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** What the voice engine needs from the settings. */
export function voicePrefsFrom(settings: VoiceSettings): VoicePrefs {
  return {
    stt: settings.sttProvider,
    tts: settings.ttsProvider,
    elevenLabsVoice: settings.voiceId,
    deepgramVoice: settings.deepgramVoice,
    speed: settings.speed,
    voiceInterrupt: settings.voiceInterrupt,
    reflex: settings.instantCommands,
    idlePauseMs: settings.autoPauseMinutes * 60_000,
  };
}

export const VOICE_SETTINGS_STORAGE_KEY = 'flomail_voice_settings';
/** Legacy key written by the old TTS settings; read once for migration, never written. */
export const LEGACY_TTS_STORAGE_KEY = 'flomail_tts_settings';

interface LegacyTTSSettings {
  voice?: unknown;
  speed?: unknown;
  useNaturalVoice?: unknown;
}

interface LegacyVoiceModeSettings {
  voiceId?: unknown;
  voiceLabel?: unknown;
  speed?: unknown;
  stability?: unknown;
}

/** Coerces any stored shape (new or legacy) into a valid VoiceSettings. */
export function coerceVoiceSettings(input: unknown): VoiceSettings {
  const o = (input && typeof input === 'object' ? input : {}) as Partial<Record<keyof VoiceSettings, unknown>>;
  const voiceId = normalizeVoiceId(o.voiceId);
  const d = DEFAULT_VOICE_SETTINGS;
  const rev = typeof o.settingsRev === 'number' ? o.settingsRev : 1;
  return {
    voiceId,
    voiceLabel: typeof o.voiceLabel === 'string' && o.voiceLabel ? o.voiceLabel : voiceLabelFor(voiceId),
    speed: clampSpeed(o.speed),
    useNaturalVoice: bool(o.useNaturalVoice, true),
    // v3 fields: absent in settings stored before voice v3 → defaults.
    sttProvider: oneOf(o.sttProvider, STT_CHOICES, d.sttProvider),
    ttsProvider: oneOf(o.ttsProvider, TTS_CHOICES, d.ttsProvider),
    deepgramVoice: normalizeDeepgramVoice(o.deepgramVoice),
    voiceInterrupt: bool(o.voiceInterrupt, d.voiceInterrupt),
    instantCommands: bool(o.instantCommands, d.instantCommands),
    showTimings: bool(o.showTimings, d.showTimings),
    // Retired (voice v2 is the only screen): tapReads / voiceUiV2 in stored settings are ignored.
    // Saved before rev 2, a 5 is the old default (saved along with any other change): the new default replaces it.
    autoPauseMinutes:
      (AUTO_PAUSE_CHOICES as readonly unknown[]).includes(o.autoPauseMinutes) && !(rev < 2 && o.autoPauseMinutes === 5) ? (o.autoPauseMinutes as AutoPauseMinutes) : d.autoPauseMinutes,
    settingsRev: SETTINGS_REV,
  };
}

/**
 * Builds unified settings from the two legacy blobs. Old OpenAI voice names
 * (nova, alloy, …) have no ElevenLabs equivalent and map to the default voice;
 * the voice-mode voice (already an ElevenLabs id) wins when present.
 */
export function migrateLegacyVoiceSettings(
  tts: unknown,
  voiceMode: unknown,
): VoiceSettings {
  const t = (tts && typeof tts === 'object' ? tts : {}) as LegacyTTSSettings;
  const v = (voiceMode && typeof voiceMode === 'object' ? voiceMode : {}) as LegacyVoiceModeSettings;
  const voiceId = normalizeVoiceId(v.voiceId);
  return {
    ...DEFAULT_VOICE_SETTINGS,
    voiceId,
    voiceLabel: voiceLabelFor(voiceId),
    speed: clampSpeed(typeof t.speed === 'number' ? t.speed : v.speed),
    useNaturalVoice: typeof t.useNaturalVoice === 'boolean' ? t.useNaturalVoice : true,
  };
}

/** Synchronous read of the localStorage mirror (falls back to the legacy key, then defaults). */
export function readVoiceSettings(): VoiceSettings {
  if (typeof window === 'undefined') return DEFAULT_VOICE_SETTINGS;
  try {
    const stored = localStorage.getItem(VOICE_SETTINGS_STORAGE_KEY);
    if (stored) return coerceVoiceSettings(JSON.parse(stored));
    const legacy = localStorage.getItem(LEGACY_TTS_STORAGE_KEY);
    if (legacy) return migrateLegacyVoiceSettings(JSON.parse(legacy), null);
  } catch {
    // corrupt storage → defaults
  }
  return DEFAULT_VOICE_SETTINGS;
}

export function writeVoiceSettings(settings: VoiceSettings): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(VOICE_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // storage unavailable (private mode / quota) — Firestore still has it
  }
}
