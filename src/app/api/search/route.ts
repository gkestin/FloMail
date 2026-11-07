import { NextRequest, NextResponse } from 'next/server';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';
import { webSearch, WebSearchError } from '@/lib/server/web-search';

/**
 * POST /api/search  (auth: Firebase ID token)
 * Body: { query }
 * Returns: { query, answer, results: [{ rank, title, url, snippet }] }
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const body = (await request.json().catch(() => ({}))) as { query?: unknown };
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!query) throw new HttpError(400, 'Query is required');

    const data = await webSearch(query);
    return NextResponse.json(data);
  } catch (error) {
    if (error instanceof WebSearchError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(error);
  }
}
