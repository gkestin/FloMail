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
const MAX_TEXT_CHARS = 5000;           // client caps at 4000; flash_v2_5 allows 40k
const HEADERS_TIMEOUT_MS = 20_000;     // time to first byte; the stream itself is not cut

/**
 * POST /api/ai/tts  (auth: Firebase ID token)
 * Body: { text, voice?, speed? }
 *   voice: ElevenLabs voice id (unknown/legacy values → default Rachel)
 *   speed: 0.5–2.0; the 0.7–1.2 part is synthesised by ElevenLabs
 *          (voice_settings.speed), the remainder is applied client-side as
 *          playbackRate. The applied synthesis speed is echoed in X-TTS-Base-Speed.
 * Returns: streaming audio/mpeg, or 503 { error: 'tts_unavailable' } when
 *          ElevenLabs is not configured / fails (client falls back to system voice).
 *
 * Endpoint: POST /v1/text-to-speech/{voice_id}/stream?output_format=mp3_44100_128
 * https://elevenlabs.io/docs/api-reference/text-to-speech/convert-as-stream
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const body = (await request.json().catch(() => ({}))) as { text?: unknown; voice?: unknown; speed?: unknown };
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw new HttpError(400, 'Text is required');
    if (text.length > MAX_TEXT_CHARS) throw new HttpError(400, `Text too long (max ${MAX_TEXT_CHARS} characters)`);

    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'tts_unavailable' }, { status: 503 });
    }

    const voiceId = normalizeVoiceId(body.voice);
    const requestedSpeed = clampSpeed(body.speed);
    const baseSpeed = clampSpeed(requestedSpeed, ELEVENLABS_SPEED_MIN, ELEVENLABS_SPEED_MAX);

    // Abort only if ElevenLabs is slow to start; once headers arrive the stream runs free.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEADERS_TIMEOUT_MS);

    let upstream: Response;
    try {
      upstream = await fetch(
        `${ELEVENLABS_API_URL}/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${OUTPUT_FORMAT}`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': apiKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: JSON.stringify({
            text,
            model_id: ELEVENLABS_TTS_MODEL,
            voice_settings: {
              stability: 0.5,
              similarity_boost: 0.8,
              speed: baseSpeed,
            },
          }),
          signal: controller.signal,
        }
      );
    } catch (error) {
      clearTimeout(timer);
      console.error('[TTS] ElevenLabs request failed:', error);
      return NextResponse.json({ error: 'tts_unavailable' }, { status: 503 });
    }
    clearTimeout(timer);

    if (!upstream.ok || !upstream.body) {
      const detail = await upstream.text().catch(() => '');
      console.error('[TTS] ElevenLabs error:', upstream.status, detail.slice(0, 300));
      return NextResponse.json({ error: 'tts_unavailable' }, { status: 503 });
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-store',
        'X-TTS-Provider': 'elevenlabs',
        'X-TTS-Base-Speed': baseSpeed.toFixed(2),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
