import { NextRequest, NextResponse } from 'next/server';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';
import {
  ELEVENLABS_TTS_MODEL,
  ELEVENLABS_SPEED_MAX,
  ELEVENLABS_SPEED_MIN,
  clampSpeed,
  normalizeVoiceId,
} from '@/lib/voices';

const ELEVENLABS_API_URL = 'https://api.elevenlabs.io/v1';
const OUTPUT_FORMAT = 'mp3_44100_128'; // plays natively in every browser <audio>
const DEEPGRAM_SPEAK_URL = 'https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=mp3';
const DEEPGRAM_MAX_CHARS = 1900;       // Aura accepts 2000 characters per request
const MAX_TEXT_CHARS = 5000;           // client caps at 4000; flash_v2_5 allows 40k
const HEADERS_TIMEOUT_MS = 20_000;     // time to first byte; the stream itself is not cut

type Upstream = { ok: true; body: ReadableStream<Uint8Array>; baseSpeed: number } | { ok: false; status: number };

/** POST with a time-to-first-byte limit: aborts only while waiting for headers. */
async function fetchWithHeaderTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEADERS_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ElevenLabs: POST /v1/text-to-speech/{voice_id}/stream?output_format=mp3_44100_128
 * https://elevenlabs.io/docs/api-reference/text-to-speech/convert-as-stream
 */
async function speakWithElevenLabs(apiKey: string, text: string, voice: unknown, speed: unknown): Promise<Upstream> {
  const voiceId = normalizeVoiceId(voice);
  const baseSpeed = clampSpeed(clampSpeed(speed), ELEVENLABS_SPEED_MIN, ELEVENLABS_SPEED_MAX);
  try {
    const res = await fetchWithHeaderTimeout(`${ELEVENLABS_API_URL}/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${OUTPUT_FORMAT}`, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: ELEVENLABS_TTS_MODEL, voice_settings: { stability: 0.5, similarity_boost: 0.8, speed: baseSpeed } }),
    });
    if (res.ok && res.body) return { ok: true, body: res.body, baseSpeed };
    const detail = await res.text().catch(() => '');
    console.error('[TTS] ElevenLabs error:', res.status, detail.slice(0, 300));
    return { ok: false, status: res.status };
  } catch (error) {
    console.error('[TTS] ElevenLabs request failed:', error);
    return { ok: false, status: 0 };
  }
}

/** Splits text at sentence ends into pieces Aura accepts in one request. */
function chunksForDeepgram(text: string): string[] {
  const sentences = text.match(/[^.!?\n]+[.!?]*\s*|\n+/g) || [text];
  const chunks: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    for (let piece = sentence; piece; piece = piece.slice(DEEPGRAM_MAX_CHARS)) {
      const part = piece.slice(0, DEEPGRAM_MAX_CHARS);
      if (current && current.length + part.length > DEEPGRAM_MAX_CHARS) {
        chunks.push(current);
        current = '';
      }
      current += part;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks.map((c) => c.trim()).filter(Boolean);
}

function deepgramRequest(apiKey: string, text: string): Promise<Response> {
  return fetchWithHeaderTimeout(DEEPGRAM_SPEAK_URL, {
    method: 'POST',
    headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
}

/** MP3 frames concatenate: the first chunk's stream goes out at once, the rest follow in order. */
function concatStreams(first: ReadableStream<Uint8Array>, rest: Array<() => Promise<ReadableStream<Uint8Array> | null>>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
          const reader = stream.getReader();
          for (let r = await reader.read(); !r.done; r = await reader.read()) controller.enqueue(r.value);
        };
        await pump(first);
        for (const next of rest) {
          const stream = await next();
          if (!stream) break; // a later chunk failed: end the audio where it is rather than erroring the player
          await pump(stream);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

/**
 * Deepgram Aura: POST /v1/speak?model=aura-2-thalia-en&encoding=mp3, body {"text"}.
 * Synthesis speed is not applied here; the client's playbackRate covers it.
 */
async function speakWithDeepgram(apiKey: string, text: string): Promise<Upstream> {
  const chunks = chunksForDeepgram(text);
  try {
    const first = await deepgramRequest(apiKey, chunks[0]);
    if (!first.ok || !first.body) {
      const detail = await first.text().catch(() => '');
      console.error('[TTS] Deepgram error:', first.status, detail.slice(0, 300));
      return { ok: false, status: first.status };
    }
    const rest = chunks.slice(1).map((chunk) => async () => {
      const res = await deepgramRequest(apiKey, chunk).catch(() => null);
      if (!res?.ok || !res.body) console.error('[TTS] Deepgram error on a later chunk:', res?.status);
      return res?.ok ? res.body : null;
    });
    return { ok: true, body: rest.length ? concatStreams(first.body, rest) : first.body, baseSpeed: 1 };
  } catch (error) {
    console.error('[TTS] Deepgram request failed:', error);
    return { ok: false, status: 0 };
  }
}

function audioResponse(body: ReadableStream<Uint8Array>, provider: 'elevenlabs' | 'deepgram', baseSpeed: number): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-store',
      'X-TTS-Provider': provider,
      'X-TTS-Base-Speed': baseSpeed.toFixed(2),
    },
  });
}

/**
 * POST /api/ai/tts  (auth: Firebase ID token) — text-mode "read aloud".
 * Body: { text, voice?, speed? }
 *   voice: ElevenLabs voice id (unknown/legacy values → default Rachel)
 *   speed: 0.5–2.0; the 0.7–1.2 part is synthesised by ElevenLabs
 *          (voice_settings.speed), the remainder is applied client-side as
 *          playbackRate. The applied synthesis speed is echoed in
 *          X-TTS-Base-Speed (1.00 when Deepgram spoke).
 * Returns: streaming audio/mpeg (X-TTS-Provider: elevenlabs | deepgram).
 *
 * Provider order: ElevenLabs → Deepgram Aura → 503 { error: 'tts_unavailable' }
 * (the client then falls back to the system voice). Deepgram takes over when
 * ElevenLabs has no key or fails — out of credits (401/402), rate-limited
 * (429), or down.
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const body = (await request.json().catch(() => ({}))) as { text?: unknown; voice?: unknown; speed?: unknown };
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw new HttpError(400, 'Text is required');
    if (text.length > MAX_TEXT_CHARS) throw new HttpError(400, `Text too long (max ${MAX_TEXT_CHARS} characters)`);

    const elevenKey = process.env.ELEVENLABS_API_KEY;
    const deepgramKey = process.env.DEEPGRAM_API_KEY;

    if (elevenKey) {
      const eleven = await speakWithElevenLabs(elevenKey, text, body.voice, body.speed);
      if (eleven.ok) return audioResponse(eleven.body, 'elevenlabs', eleven.baseSpeed);
      if (deepgramKey) console.warn(`[TTS] ElevenLabs failed (${eleven.status || 'network'}); falling back to Deepgram`);
    }
    if (deepgramKey) {
      const deepgram = await speakWithDeepgram(deepgramKey, text);
      if (deepgram.ok) return audioResponse(deepgram.body, 'deepgram', deepgram.baseSpeed);
    }
    return NextResponse.json({ error: 'tts_unavailable' }, { status: 503 });
  } catch (error) {
    return errorResponse(error);
  }
}
