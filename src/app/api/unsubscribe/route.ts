import { NextRequest, NextResponse } from 'next/server';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';
import { oneClickUnsubscribe } from '@/lib/server/guarded-fetch';

/**
 * RFC 8058 One-Click Unsubscribe API  (auth: Firebase ID token)
 *
 * This endpoint proxies the one-click unsubscribe POST request
 * to avoid CORS issues when unsubscribing from mailing lists.
 * Body: { url, body? }
 *
 * The URL comes from an email header: it goes through the ONE guarded door
 * (lib/server/guarded-fetch.ts) the voice and bulk unsubscribes use — https only,
 * every hop must resolve to public addresses, redirects followed by hand and
 * checked again, no credentials, a timeout.
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const body = (await request.json().catch(() => ({}))) as { url?: unknown; body?: unknown };
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    const postBody = typeof body.body === 'string' && body.body ? body.body : 'List-Unsubscribe=One-Click';

    if (!url) throw new HttpError(400, 'URL is required');

    const result = await oneClickUnsubscribe(url, postBody);
    if (!result.ok) {
      console.error('Unsubscribe failed:', result.status ?? '-', result.reason);
      // The list's own answer keeps its status; a refusal by the guard is the request's fault (400); a blip is 502.
      const status = result.status ?? (result.permanent ? 400 : 502);
      return NextResponse.json({ error: result.status ? `Unsubscribe failed: ${result.status}` : `Unsubscribe failed: ${result.reason}` }, { status });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Unsubscribe error:', error);
    return errorResponse(error);
  }
}
