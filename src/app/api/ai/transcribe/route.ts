import { NextRequest, NextResponse } from 'next/server';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';
import { transcribeAudio } from '@/lib/server/transcribe';

const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // OpenAI's cap; Deepgram and Scribe allow far more

/**
 * POST /api/ai/transcribe  (auth: Firebase ID token)
 * multipart/form-data: audio=<File>
 * Returns: { text }   (header X-Transcribe-Provider: deepgram | elevenlabs | openai)
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const formData = await request.formData();
    const audioFile = formData.get('audio');
    if (!(audioFile instanceof File) || audioFile.size === 0) {
      throw new HttpError(400, 'Audio file is required');
    }
    if (audioFile.size > MAX_AUDIO_BYTES) {
      throw new HttpError(413, 'Audio file too large (max 25 MB)');
    }

    const { text, provider } = await transcribeAudio(audioFile);
    return NextResponse.json({ text }, { headers: { 'X-Transcribe-Provider': provider } });
  } catch (error) {
    return errorResponse(error);
  }
}
