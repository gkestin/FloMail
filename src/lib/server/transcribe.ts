/**
 * Speech-to-text for push-to-talk (/api/ai/transcribe). Provider order:
 *
 * 1. Deepgram prerecorded — POST https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true
 *    raw audio body with its own content type → results.channels[0].alternatives[0].transcript
 * 2. ElevenLabs Scribe — POST https://api.elevenlabs.io/v1/speech-to-text
 *    multipart: file, model_id (scribe_v2; scribe_v1 is deprecated)
 * 3. OpenAI /v1/audio/transcriptions with `gpt-transcribe` (whisper-1 and
 *    gpt-4o-transcribe shut down 2027-02-26; override with OPENAI_TRANSCRIBE_MODEL)
 *
 * Each provider is tried only when its key is configured; a failure falls
 * through to the next one.
 */
import 'server-only';
import OpenAI from 'openai';
import { HttpError } from './auth';

const DEEPGRAM_LISTEN_URL = 'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true';
const ELEVENLABS_STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const ELEVENLABS_STT_MODEL = process.env.ELEVENLABS_STT_MODEL || 'scribe_v2';
const OPENAI_TRANSCRIBE_MODEL = process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-transcribe';
const LANGUAGE = 'en'; // matches the previous whisper-1 behaviour (language: 'en')
const STT_TIMEOUT_MS = 60_000;

export type TranscribeProvider = 'deepgram' | 'elevenlabs' | 'openai';

export interface TranscribeResult {
  text: string;
  provider: TranscribeProvider;
}

/** Pure: the transcript inside a Deepgram prerecorded response (throws when it has none). */
export function deepgramTranscript(data: unknown): string {
  const channels = (data as { results?: { channels?: Array<{ alternatives?: Array<{ transcript?: unknown }> }> } } | null)?.results?.channels;
  const transcript = channels?.[0]?.alternatives?.[0]?.transcript;
  if (typeof transcript !== 'string') throw new Error('Deepgram returned no transcript');
  return transcript.trim();
}

async function transcribeWithDeepgram(file: File, apiKey: string): Promise<string> {
  const response = await fetch(DEEPGRAM_LISTEN_URL, {
    method: 'POST',
    headers: { Authorization: `Token ${apiKey}`, 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
    signal: AbortSignal.timeout(STT_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Deepgram ${response.status}: ${detail.slice(0, 300)}`);
  }
  const transcript = deepgramTranscript(await response.json());
  // A 200 with nothing in it is a miss (codec Deepgram could not read, clipped audio): let the next provider try.
  if (!transcript) throw new Error('Deepgram returned an empty transcript');
  return transcript;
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

interface Attempt {
  provider: TranscribeProvider;
  run: () => Promise<string>;
}

/**
 * Transcribes an audio file with the first configured provider that succeeds
 * (Deepgram → ElevenLabs Scribe → OpenAI).
 */
export async function transcribeAudio(file: File): Promise<TranscribeResult> {
  const deepgramKey = process.env.DEEPGRAM_API_KEY;
  const elevenKey = process.env.ELEVENLABS_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  const attempts: Attempt[] = [
    ...(deepgramKey ? [{ provider: 'deepgram' as const, run: () => transcribeWithDeepgram(file, deepgramKey) }] : []),
    ...(elevenKey ? [{ provider: 'elevenlabs' as const, run: () => transcribeWithScribe(file, elevenKey) }] : []),
    ...(openaiKey ? [{ provider: 'openai' as const, run: () => transcribeWithOpenAI(file, openaiKey) }] : []),
  ];
  if (!attempts.length) throw new HttpError(503, 'transcription_unavailable');

  for (let i = 0; i < attempts.length; i++) {
    const { provider, run } = attempts[i];
    try {
      return { text: await run(), provider };
    } catch (error) {
      const next = attempts[i + 1];
      console.error(`[Transcribe] ${provider} failed`, next ? `(falling back to ${next.provider}):` : ':', error);
    }
  }
  throw new HttpError(502, 'transcription_failed');
}
