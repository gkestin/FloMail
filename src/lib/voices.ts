/**
 * The ONE voice catalogue for FloMail (read-aloud TTS and voice mode).
 * ElevenLabs premade voices; ids are stable public voice ids.
 * Safe to import from both client and server code (no side effects).
 */

export interface VoiceOption {
  id: string;
  name: string;
  description: string;
}

export const ELEVENLABS_VOICES: readonly VoiceOption[] = [
  { id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel', description: 'Calm Female' },
  { id: 'EXAVITQu4vr4xnSDxMaL', name: 'Bella', description: 'Warm Female' },
  { id: 'ErXwobaYiN019PkySvjV', name: 'Antoni', description: 'Warm Male' },
  { id: 'VR6AewLTigWG4xSOukaG', name: 'Arnold', description: 'Deep Male' },
  { id: 'pNInz6obpgDQGcFmaJgB', name: 'Adam', description: 'Clear Male' },
  { id: 'yoZ06aMxZJJ28mfd3POQ', name: 'Sam', description: 'Raspy Male' },
  { id: 'jBpfuIE2acCO8z3wKNLl', name: 'Gigi', description: 'Animated Female' },
  { id: 'onwK4e9ZLuTAKqWW03F9', name: 'Daniel', description: 'Authoritative' },
] as const;

export const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // Rachel
export const DEFAULT_VOICE_LABEL = 'Rachel';

/** ElevenLabs TTS model for read-aloud (lowest latency; 40k char limit). */
export const ELEVENLABS_TTS_MODEL = 'eleven_flash_v2_5';

/** ElevenLabs voice_settings.speed accepts 0.7–1.2; the rest is client playbackRate. */
export const ELEVENLABS_SPEED_MIN = 0.7;
export const ELEVENLABS_SPEED_MAX = 1.2;

/** Read-aloud speed range exposed in Settings (client playbackRate covers beyond ElevenLabs' range). */
export const SPEED_MIN = 0.5;
export const SPEED_MAX = 2.0;

export function isKnownVoiceId(id: unknown): id is string {
  return typeof id === 'string' && ELEVENLABS_VOICES.some((v) => v.id === id);
}

/** Maps any stored value (incl. legacy OpenAI names like "nova") to a known ElevenLabs voice id. */
export function normalizeVoiceId(id: unknown): string {
  return isKnownVoiceId(id) ? id : DEFAULT_VOICE_ID;
}

export function voiceLabelFor(id: string): string {
  return ELEVENLABS_VOICES.find((v) => v.id === id)?.name ?? DEFAULT_VOICE_LABEL;
}

export function clampSpeed(speed: unknown, min = SPEED_MIN, max = SPEED_MAX): number {
  const n = typeof speed === 'number' && Number.isFinite(speed) ? speed : 1.0;
  return Math.min(max, Math.max(min, n));
}
