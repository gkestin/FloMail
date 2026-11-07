/**
 * POST /api/agent/llm — ElevenLabs Custom LLM endpoint (OpenAI chat-completions
 * compatible). Auth: header `x-flomail-llm-secret`. See lib/agent/llm-route.ts.
 */
import type { NextRequest } from 'next/server';
import { handleCustomLlm } from '@/lib/agent/llm-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest): Promise<Response> {
  return handleCustomLlm(req);
}
