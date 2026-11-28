/**
 * GET  /api/agent/session?sessionId=…  → the AgentSession (history capped).
 * PATCH /api/agent/session              → { sessionId, mode?, focus?, draft?, incognito? }
 *   Creates the session when missing. `draft` carries the user's DraftCard
 *   edits (debounced client-side) so send_email sends what is on screen;
 *   `draft: null` clears it. Only the given fields are written (a turn in
 *   flight is never clobbered).
 */
import type { NextRequest } from 'next/server';
import { carryAdded } from '@/lib/agent/draft-builder';
import { parseDraftPatch, parseFocusPatch, parseMode, readJson, requireSessionId } from '@/lib/agent/http';
import { mergeFocus } from '@/lib/agent/loop';
import { createSessionDoc, defaultFocus, getSession, newSession, replaceSessionFields } from '@/lib/agent/session';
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

export async function PATCH(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const sessionId = requireSessionId(body.sessionId);
    const mode = parseMode(body.mode, sessionId.startsWith('voice:') ? 'voice' : 'text');
    let session = await getSession(user.uid, sessionId);
    if (!session) {
      session = newSession(user.uid, sessionId, mode);
      await createSessionDoc(session);
    }
    const focusPatch = parseFocusPatch(body.focus);
    // While a send is pending the client has no draft card and reports `null`; the stored draft is the
    // email about to go out and what Undo must restore, so it is not cleared here.
    const parsedDraft = parseDraftPatch(body.draft);
    const draft = parsedDraft === null && session.pendingSend ? undefined : parsedDraft ? carryAdded(session.draft, parsedDraft) : parsedDraft;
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
