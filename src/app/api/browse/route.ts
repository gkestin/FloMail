import { NextRequest, NextResponse } from 'next/server';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';
import { browseUrl, BrowseError } from '@/lib/server/browse';

/**
 * POST /api/browse  (auth: Firebase ID token)
 * Body: { url }
 * Returns: { url, title?, content?, error?, success }
 *
 * Only public http(s) URLs are fetched (see src/lib/server/ssrf-guard.ts);
 * the basic fetch path is capped at 1 MB / 10 s.
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const body = (await request.json().catch(() => ({}))) as { url?: unknown };
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    if (!url) throw new HttpError(400, 'URL is required');

    const result = await browseUrl(url);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof BrowseError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(error);
  }
}
