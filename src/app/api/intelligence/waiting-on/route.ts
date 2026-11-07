/** GET /api/intelligence/waiting-on?days=14 — threads awaiting a reply. */
import type { NextRequest } from 'next/server';
import { errorResponse, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { waitingOnToSpoken } from '@/lib/intelligence/brief';
import { computeWaitingOn } from '@/lib/intelligence/waiting-on';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const accessToken = await getAccessTokenForUser(user.uid);
    const daysParam = Number(req.nextUrl.searchParams.get('days'));
    const days = Number.isFinite(daysParam) && daysParam >= 3 && daysParam <= 60 ? daysParam : undefined;
    const items = await computeWaitingOn({ accessToken, userEmail: user.email, days });
    return Response.json({ items, spoken: waitingOnToSpoken(items) });
  } catch (e) {
    return errorResponse(e);
  }
}
