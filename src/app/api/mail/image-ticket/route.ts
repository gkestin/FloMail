/**
 * POST → { ticket, expiresAt }: the signed-in user's pass for the mail image proxy
 * (src/lib/server/image-proxy.ts, docs/RENDERING.md §7.4).
 */
import type { NextRequest } from 'next/server';
import { errorResponse, requireUser } from '@/lib/server/auth';
import { mintTicket } from '@/lib/server/image-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    return Response.json(mintTicket(user.uid), { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    return errorResponse(e);
  }
}
