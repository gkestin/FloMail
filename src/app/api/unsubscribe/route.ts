import { NextRequest, NextResponse } from 'next/server';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';
import { checkPublicHttpUrl } from '@/lib/server/ssrf-guard';

/**
 * RFC 8058 One-Click Unsubscribe API  (auth: Firebase ID token)
 *
 * This endpoint proxies the one-click unsubscribe POST request
 * to avoid CORS issues when unsubscribing from mailing lists.
 * Body: { url, body? }
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const body = (await request.json().catch(() => ({}))) as { url?: unknown; body?: unknown };
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    const postBody = typeof body.body === 'string' && body.body ? body.body : 'List-Unsubscribe=One-Click';

    if (!url) throw new HttpError(400, 'URL is required');

    // Validate: public HTTPS only (the URL comes from an email header)
    const check = checkPublicHttpUrl(url);
    if (!check.ok) throw new HttpError(400, check.reason);
    if (check.url.protocol !== 'https:') throw new HttpError(400, 'Only HTTPS URLs are allowed');

    // Make the unsubscribe request
    const response = await fetch(check.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'FloMail/1.0 (One-Click Unsubscribe)',
      },
      body: postBody,
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      console.error('Unsubscribe failed:', response.status, (await response.text()).slice(0, 300));
      return NextResponse.json(
        { error: `Unsubscribe failed: ${response.status}` },
        { status: response.status }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Unsubscribe error:', error);
    return errorResponse(error);
  }
}
