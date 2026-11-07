/**
 * POST /api/agent/llm/chat/completions — same handler as /api/agent/llm, for
 * the case where ElevenLabs appends the OpenAI path to the configured base URL.
 */
import type { NextRequest } from 'next/server';
import { handleCustomLlm } from '@/lib/agent/llm-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest): Promise<Response> {
  return handleCustomLlm(req);
}
