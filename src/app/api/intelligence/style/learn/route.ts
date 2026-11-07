/** POST /api/intelligence/style/learn { sampleSize? } — learn the writing style from sent mail. */
import type { NextRequest } from 'next/server';
import { errorResponse, HttpError, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { learnStyleProfile } from '@/lib/intelligence/style-profile';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const accessToken = await getAccessTokenForUser(user.uid);
    const body = (await req.json().catch(() => ({}))) as { sampleSize?: unknown };
    const sampleSize = typeof body.sampleSize === 'number' ? Math.max(10, Math.min(80, Math.floor(body.sampleSize))) : undefined;
    try {
      const profile = await learnStyleProfile({ uid: user.uid, accessToken, userEmail: user.email, sampleSize });
      return Response.json({ profile });
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Not enough sent mail')) throw new HttpError(422, e.message);
      throw e;
    }
  } catch (e) {
    return errorResponse(e);
  }
}
