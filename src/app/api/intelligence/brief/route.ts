/** GET /api/intelligence/brief?refresh=1 — the inbox brief (cached 10 min). */
import type { NextRequest } from 'next/server';
import { errorResponse, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { briefToSpoken, buildInboxBrief } from '@/lib/intelligence/brief';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const accessToken = await getAccessTokenForUser(user.uid);
    const refresh = req.nextUrl.searchParams.get('refresh') === '1';
    const brief = await buildInboxBrief({ uid: user.uid, accessToken, userEmail: user.email, force: refresh });
    return Response.json({ brief, spoken: briefToSpoken(brief) });
  } catch (e) {
    return errorResponse(e);
  }
}
