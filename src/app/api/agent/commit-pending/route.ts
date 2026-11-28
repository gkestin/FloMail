/**
 * POST /api/agent/commit-pending — commits ONE pending item now (the client calls it at the
 * item's commitAt, or at once when the tab closes; docs/VOICE-TOOLS.md §13.2). Body:
 * PendingCommitRequest { sessionId, kind: 'unsubscribe', id, idToken? } (the ID token may
 * come in the body for navigator.sendBeacon). Same code path as the cron backstop
 * (lib/agent/unsubscribe-commit.ts). Idempotent: a repeat is told what became of the item.
 * A request without an id (a client older than C0.2) commits only the items already due.
 * Responds PendingCommitResponse { status, events: UIEvent[], spoken?, retryAfterMs? } —
 * `events` go through the same reducer as a turn's; `spoken` is said only on failure (the
 * commit itself is silent, §14.9).
 */
import type { NextRequest } from 'next/server';
import { readJson, requireSessionId } from '@/lib/agent/http';
import { commitDueAsOne, commitPendingUnsubscribe, type UnsubscribeCommit } from '@/lib/agent/unsubscribe-commit';
import { HttpError, errorResponse, requireUser, type AuthedUser } from '@/lib/server/auth';
import { adminAuth } from '@/lib/server/firebase-admin';
import type { PendingCommitResponse } from '@/lib/voice/contract';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PENDING_ID = /^unsub-[0-9a-z]{1,13}$/;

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

/** The wire form (the server's error text and internals stay here). */
function commitResponse(r: UnsubscribeCommit): PendingCommitResponse {
  return {
    status: r.status,
    events: r.events,
    ...('spoken' in r && r.spoken ? { spoken: r.spoken } : {}),
    ...('retryAfterMs' in r ? { retryAfterMs: r.retryAfterMs } : {}),
    ...('commitAt' in r ? { commitAt: r.commitAt } : {}),
  };
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const body = await readJson(req);
    const user = await userFromHeaderOrBody(req, body);
    const sessionId = requireSessionId(body.sessionId);
    if (body.kind !== 'unsubscribe') throw new HttpError(400, "kind must be 'unsubscribe'");
    if (body.id === undefined) return Response.json(commitResponse(await commitDueAsOne(user.uid, sessionId)));
    if (typeof body.id !== 'string' || !PENDING_ID.test(body.id)) throw new HttpError(400, 'id must be a pending item id');
    return Response.json(commitResponse(await commitPendingUnsubscribe(user.uid, sessionId, body.id, { force: true })));
  } catch (e) {
    return errorResponse(e);
  }
}
