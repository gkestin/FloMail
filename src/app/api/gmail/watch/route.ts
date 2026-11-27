/**
 * POST /api/gmail/watch — (re)register the Gmail push watch for the signed-in user.
 * Called by the client after sign-in and by the renewal job on the server.
 */
import type { NextRequest } from 'next/server';
import { errorResponse, requireUser } from '@/lib/server/auth';
import { registerWatch } from '@/lib/server/gmail-watch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const watch = await registerWatch(user.uid);
    return Response.json({ ok: true, expiration: watch.expiration, historyId: watch.historyId });
  } catch (e) {
    // Push is optional: a missing/forbidden Pub/Sub topic is "not set up", not a server fault.
    const msg = e instanceof Error ? e.message : String(e);
    if (/topic|not configured|permission|forbidden|403|404/i.test(msg)) {
      console.warn('[gmail-watch] push not set up:', msg.slice(0, 200));
      return Response.json({ ok: false, error: 'push_not_configured' }, { status: 503 });
    }
    return errorResponse(e);
  }
}
