/**
 * POST /api/intelligence/batch/undo { undoData } — reverse an executed batch.
 * `undoData` is what /batch/confirm returned (also stored on the batch doc, so
 * { batchId } alone works too).
 */
import type { NextRequest } from 'next/server';
import { errorResponse, HttpError, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { BatchError, getBatch, undoBatch } from '@/lib/intelligence/batch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = (await req.json().catch(() => ({}))) as { undoData?: unknown; batchId?: unknown };
    let undoData = body.undoData && typeof body.undoData === 'object' ? (body.undoData as Record<string, unknown>) : undefined;
    if (!undoData && typeof body.batchId === 'string') {
      const doc = await getBatch(user.uid, body.batchId);
      undoData = doc?.result?.undoData;
    }
    if (!undoData) throw new HttpError(400, 'undoData or batchId is required');
    const accessToken = await getAccessTokenForUser(user.uid);
    try {
      const result = await undoBatch({ uid: user.uid, accessToken, undoData });
      return Response.json(result);
    } catch (e) {
      if (e instanceof BatchError) throw new HttpError(400, e.message);
      throw e;
    }
  } catch (e) {
    return errorResponse(e);
  }
}
