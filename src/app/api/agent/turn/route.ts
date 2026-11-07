/**
 * POST /api/agent/turn — one text (or typed-in-voice) turn, streamed as SSE
 * UIEvents (`data: <json>\n\n`). Body:
 *   { sessionId, mode: 'text' | 'voice', text, tz, modelId?, focus?, draft? }
 */
import type { NextRequest } from 'next/server';
import { createSseResponse } from '@/lib/agent/events';
import { parseDraftPatch, parseFocusPatch, parseMode, parseTz, readJson, requireSessionId, requireText } from '@/lib/agent/http';
import { runTurn } from '@/lib/agent/loop';
import { errorResponse, requireUser } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const sessionId = requireSessionId(body.sessionId);
    const text = requireText(body.text);
    const mode = parseMode(body.mode);
    const { response, sink } = createSseResponse();

    void runTurn({
      uid: user.uid,
      userEmail: user.email,
      userName: user.name,
      mode,
      sessionId,
      userText: text,
      tz: parseTz(body.tz),
      modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
      sink,
      signal: req.signal,
      focusPatch: parseFocusPatch(body.focus),
      draftPatch: parseDraftPatch(body.draft),
    })
      .catch((e) => {
        console.error('[api/agent/turn] fatal', e);
        sink.emit({ type: 'error', text: 'The agent could not run this turn.' });
        sink.emit({ type: 'turn_done' });
      })
      .finally(() => void sink.close());

    return response;
  } catch (e) {
    return errorResponse(e);
  }
}
