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
  DEFAULT_VOICE_ID,
  DEFAULT_VOICE_LABEL,
  clampSpeed,
  normalizeVoiceId,
  voiceLabelFor,
} from './voices';

export interface VoiceSettings {
  /** ElevenLabs voice id (see ELEVENLABS_VOICES). */
  voiceId: string;
  /** Display name of voiceId, kept for logs/UI. */
  voiceLabel: string;
  /** 0.5–2.0. Read-aloud: synthesised up to 0.7–1.2, remainder via playbackRate. Voice mode clamps to 0.7–1.2. */
  speed: number;
  /** false → read-aloud uses the browser's system voice (no API call). Voice mode always uses ElevenLabs. */
  useNaturalVoice: boolean;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  voiceId: DEFAULT_VOICE_ID,
  voiceLabel: DEFAULT_VOICE_LABEL,
  speed: 1.0,
  useNaturalVoice: true,
};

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
  return {
    voiceId,
    voiceLabel: typeof o.voiceLabel === 'string' && o.voiceLabel ? o.voiceLabel : voiceLabelFor(voiceId),
    speed: clampSpeed(o.speed),
    useNaturalVoice: typeof o.useNaturalVoice === 'boolean' ? o.useNaturalVoice : true,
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
