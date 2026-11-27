/**
 * POST /api/agent/commit-send — commits a session's pendingSend now.
 * Body: { sessionId, idToken? }. The Firebase ID token may come in the JSON
 * body because navigator.sendBeacon (tab close) cannot set headers.
 * Same code path as the cron sweeper (lib/agent/send-commit.ts). Idempotent.
 */
import type { NextRequest } from 'next/server';
import { readJson, requireSessionId } from '@/lib/agent/http';
import { commitPendingSend } from '@/lib/agent/send-commit';
import { HttpError, errorResponse, requireUser, type AuthedUser } from '@/lib/server/auth';
import { adminAuth } from '@/lib/server/firebase-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function userFromHeaderOrBody(req: NextRequest, body: Record<string, unknown>): Promise<AuthedUser> {
  if (req.headers.get('authorization')) return requireUser(req);
  const idToken = typeof body.idToken === 'string' ? body.idToken : '';
  if (!idToken) throw new HttpError(401, 'Missing bearer token');
  try {
    const decoded = await adminAuth().verifyIdToken(idToken);
    return { uid: decoded.uid, email: decoded.email || '', name: decoded.name as string | undefined };
  } catch {
    throw new HttpError(401, 'Invalid or expired ID token');
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const body = await readJson(req);
    const user = await userFromHeaderOrBody(req, body);
    const sessionId = requireSessionId(body.sessionId);
    const outcome = await commitPendingSend(user.uid, sessionId, { force: true, userEmail: user.email });
    return Response.json(outcome);
  } catch (e) {
    return errorResponse(e);
  }
}
