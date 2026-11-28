/**
 * POST /api/agent/commit-pending — commits a session's pending action now (the client
 * calls it at commitAt; docs/VOICE-TOOLS.md §13.2). Body: { sessionId, kind: 'unsubscribe',
 * idToken? } (the ID token may come in the body for navigator.sendBeacon). Same code path
 * as the cron backstop (lib/agent/unsubscribe-commit.ts). Idempotent.
 * Responds { status, events: UIEvent[], spoken? } — `events` go through the same reducer as
 * a turn's (pending_committed; on a final failure pending_cancelled + a tool_finished with
 * Retry); `spoken` is said only on failure (the commit itself is silent, §14.9).
 */
import type { NextRequest } from 'next/server';
import { readJson, requireSessionId } from '@/lib/agent/http';
import { commitPendingUnsubscribe } from '@/lib/agent/unsubscribe-commit';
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
    if (body.kind !== 'unsubscribe') throw new HttpError(400, "kind must be 'unsubscribe'");
    return Response.json(await commitPendingUnsubscribe(user.uid, sessionId, { force: true }));
  } catch (e) {
    return errorResponse(e);
  }
}
