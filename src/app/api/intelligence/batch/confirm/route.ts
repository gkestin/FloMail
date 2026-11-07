/**
 * POST /api/intelligence/batch/confirm { batchId, selectedThreadIds? }
 * → { count, threadIds, skipped, failed, label, undoData?, undoUntil? }
 */
import type { NextRequest } from 'next/server';
import { ACTION_UNDO_WINDOW_MS } from '@/lib/agent/types';
import { errorResponse, HttpError, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { BatchError, executeBatch } from '@/lib/intelligence/batch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = (await req.json().catch(() => ({}))) as { batchId?: unknown; selectedThreadIds?: unknown };
    if (typeof body.batchId !== 'string' || !body.batchId) throw new HttpError(400, 'batchId is required');
    const selectedThreadIds = Array.isArray(body.selectedThreadIds)
      ? (body.selectedThreadIds as unknown[]).filter((t): t is string => typeof t === 'string')
      : undefined;
    const accessToken = await getAccessTokenForUser(user.uid);
    try {
      const result = await executeBatch({ uid: user.uid, accessToken, batchId: body.batchId, selectedThreadIds });
      const undoUntil = result.undoData ? Date.now() + ACTION_UNDO_WINDOW_MS : undefined;
      return Response.json({ ...result, undoUntil });
    } catch (e) {
      if (e instanceof BatchError) throw new HttpError(e.code === 'not_found' ? 404 : 409, e.message);
      throw e;
    }
  } catch (e) {
    return errorResponse(e);
  }
}
