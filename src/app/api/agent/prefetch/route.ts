/**
 * POST /api/agent/prefetch (auth: Firebase ID token) — { sessionId, threadIds? } → 202
 *
 * Warms what the NEXT voice turn needs (docs/VOICE-V3.md §5): one-line intros
 * for the next three queued threads (cached per thread + last message id, one
 * fast-model call for all that are missing) and their thread fetch (warm
 * thread cache). With the intro cached, "archive it" finishes in one model
 * call. The client calls this when a voice session opens and after every
 * navigation. 202 in spirit — nothing here is needed for correctness — but the
 * work is awaited inside the request, because a serverless instance may be
 * frozen the moment the response is sent.
 */
import type { NextRequest } from 'next/server';
import { readJson, requireSessionId } from '@/lib/agent/http';
import { ensureIntros } from '@/lib/agent/intros';
import { getSession } from '@/lib/agent/session';
import { nextQueued } from '@/lib/agent/tools/focus';
import { errorResponse, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;

function requestedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && THREAD_ID.test(v));
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const sessionId = requireSessionId(body.sessionId);
    let threadIds = requestedIds(body.threadIds);
    if (!threadIds.length) {
      const session = await getSession(user.uid, sessionId);
      threadIds = session ? nextQueued(session.focus) : [];
    }
    if (!threadIds.length) return Response.json({ ok: true, intros: 0 }, { status: 202 });
    const accessToken = await getAccessTokenForUser(user.uid);
    const intros = await ensureIntros({ uid: user.uid, accessToken, userEmail: user.email, threadIds, signal: req.signal });
    return Response.json({ ok: true, intros: intros.size }, { status: 202 });
  } catch (e) {
    return errorResponse(e);
  }
}
