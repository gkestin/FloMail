/**
 * GET  /api/agent/session?sessionId=…  → the AgentSession (history capped).
 * PATCH /api/agent/session              → { sessionId, mode?, focus?, draft?, incognito? }
 *   Creates the session when missing. `draft` carries the user's DraftCard
 *   edits (debounced client-side) so send_email sends what is on screen;
 *   `draft: null` clears it. Only the given fields are written (a turn in
 *   flight is never clobbered).
 */
import type { NextRequest } from 'next/server';
import { parseDraftPatch, parseFocusPatch, parseMode, readJson, requireSessionId } from '@/lib/agent/http';
import { defaultFocus, getSession, newSession, replaceSessionFields, saveSession } from '@/lib/agent/session';
import type { SessionFocus } from '@/lib/agent/types';
import { errorResponse, requireUser } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const sessionId = requireSessionId(req.nextUrl.searchParams.get('sessionId'));
    const session = await getSession(user.uid, sessionId);
    return Response.json({ session });
  } catch (e) {
    return errorResponse(e);
  }
}

function mergeFocus(current: SessionFocus, patch: Partial<SessionFocus>): SessionFocus {
  const next: SessionFocus = { ...current, ...patch };
  if (next.threadId && next.queue.length) next.index = next.queue.indexOf(next.threadId);
  if (!next.threadId) next.index = -1;
  return next;
}

export async function PATCH(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const sessionId = requireSessionId(body.sessionId);
    const mode = parseMode(body.mode, sessionId.startsWith('voice:') ? 'voice' : 'text');
    let session = await getSession(user.uid, sessionId);
    if (!session) {
      session = newSession(user.uid, sessionId, mode);
      await saveSession(session);
    }
    const focusPatch = parseFocusPatch(body.focus);
    const draft = parseDraftPatch(body.draft);
    const focus = focusPatch ? mergeFocus(session.focus || defaultFocus(sessionId), focusPatch) : undefined;
    await replaceSessionFields(user.uid, sessionId, {
      focus,
      draft,
      incognito: typeof body.incognito === 'boolean' ? body.incognito : undefined,
    });
    return Response.json({ ok: true, focus: focus || session.focus, hasDraft: draft === undefined ? !!session.draft : !!draft });
  } catch (e) {
    return errorResponse(e);
  }
}
