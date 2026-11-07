/**
 * Speech-to-text for push-to-talk (/api/ai/transcribe).
 *
 * Primary: ElevenLabs Scribe — POST https://api.elevenlabs.io/v1/speech-to-text
 *   multipart: file, model_id (scribe_v2; scribe_v1 is deprecated)
 *   https://elevenlabs.io/docs/api-reference/speech-to-text/convert
 * Fallback: OpenAI /v1/audio/transcriptions with `gpt-transcribe` (whisper-1 and
 *   gpt-4o-transcribe shut down 2027-02-26; override with OPENAI_TRANSCRIBE_MODEL)
 *   https://developers.openai.com/api/docs/deprecations
 */
import 'server-only';
import OpenAI from 'openai';
import { HttpError } from './auth';

const ELEVENLABS_STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const ELEVENLABS_STT_MODEL = process.env.ELEVENLABS_STT_MODEL || 'scribe_v2';
const OPENAI_TRANSCRIBE_MODEL = process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-transcribe';
const LANGUAGE = 'en'; // matches the previous whisper-1 behaviour (language: 'en')
const STT_TIMEOUT_MS = 60_000;

export type TranscribeProvider = 'elevenlabs' | 'openai';

export interface TranscribeResult {
  text: string;
  provider: TranscribeProvider;
}

async function transcribeWithScribe(file: File, apiKey: string): Promise<string> {
  const form = new FormData();
  form.append('file', file, file.name || 'recording.webm');
  form.append('model_id', ELEVENLABS_STT_MODEL);
  form.append('language_code', LANGUAGE);
  form.append('tag_audio_events', 'false'); // no "(laughs)" markers in chat input
  form.append('diarize', 'false');

  const response = await fetch(ELEVENLABS_STT_URL, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey },
    body: form,
    signal: AbortSignal.timeout(STT_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Scribe ${response.status}: ${detail.slice(0, 300)}`);
  }

  const data = (await response.json()) as { text?: unknown };
  if (typeof data.text !== 'string') throw new Error('Scribe returned no text');
  return data.text.trim();
}

async function transcribeWithOpenAI(file: File, apiKey: string): Promise<string> {
  const openai = new OpenAI({ apiKey, timeout: STT_TIMEOUT_MS });
  const response = await openai.audio.transcriptions.create({
    file,
    model: OPENAI_TRANSCRIBE_MODEL,
    language: LANGUAGE,
  });
  return (response.text || '').trim();
}

/**
 * Transcribes an audio file. Uses Scribe when ELEVENLABS_API_KEY is set and
 * falls back to OpenAI when Scribe is unavailable or fails.
 */
export async function transcribeAudio(file: File): Promise<TranscribeResult> {
  const elevenKey = process.env.ELEVENLABS_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;

  if (!elevenKey && !openaiKey) {
    throw new HttpError(503, 'transcription_unavailable');
  }

  if (elevenKey) {
    try {
      const text = await transcribeWithScribe(file, elevenKey);
      return { text, provider: 'elevenlabs' };
    } catch (error) {
      console.error('[Transcribe] Scribe failed', openaiKey ? '(falling back to OpenAI):' : ':', error);
      if (!openaiKey) throw new HttpError(502, 'transcription_failed');
    }
  }

  try {
    const text = await transcribeWithOpenAI(file, openaiKey as string);
    return { text, provider: 'openai' };
  } catch (error) {
    console.error('[Transcribe] OpenAI failed:', error);
    throw new HttpError(502, 'transcription_failed');
  }
}
