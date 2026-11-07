/**
 * GET  /api/intelligence/style            — the stored style profile (or null).
 * POST /api/intelligence/style { promptText } — save a hand-edited prompt block.
 */
import type { NextRequest } from 'next/server';
import { errorResponse, HttpError, requireUser } from '@/lib/server/auth';
import { getStyleProfile, saveStylePromptText, STYLE_PROMPT_MAX_CHARS } from '@/lib/intelligence/style-profile';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const profile = await getStyleProfile(user.uid);
    return Response.json({ profile });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = (await req.json().catch(() => ({}))) as { promptText?: unknown };
    if (typeof body.promptText !== 'string') throw new HttpError(400, 'promptText (string) is required');
    if (body.promptText.length > STYLE_PROMPT_MAX_CHARS * 2) throw new HttpError(400, `promptText is too long (max ${STYLE_PROMPT_MAX_CHARS} chars)`);
    const profile = await saveStylePromptText(user.uid, body.promptText);
    return Response.json({ profile });
  } catch (e) {
    return errorResponse(e);
  }
}
