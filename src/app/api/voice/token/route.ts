/**
 * POST /api/voice/token (auth: Firebase ID token) — VoiceTokenRequest → VoiceGrants
 * (src/lib/voice/contract.ts, docs/VOICE-V3.md §5).
 *
 * Mints the short-lived credentials the browser needs to talk to the speech
 * vendors directly: a 2-minute Deepgram JWT (Flux STT / Aura TTS) or ElevenLabs
 * single-use tokens (Scribe STT / TTS websocket). Long-lived keys never leave
 * the server. Tokens are single-use / short-lived: the client asks again on
 * every (re)connect and names the providers that just failed in `exclude`.
 * `available` always says what this deployment can offer.
 *
 * Limits: 20 mints per minute and 300 per hour per user → 429 `rate_limited`
 * with `Retry-After`. `VOICE_ALLOWED_EMAILS` (comma-separated, optional)
 * restricts minting to those accounts → 403 for everyone else.
 */
import type { NextRequest } from 'next/server';
import { readJson, requireSessionId } from '@/lib/agent/http';
import { getSession } from '@/lib/agent/session';
import { nextQueued } from '@/lib/agent/tools/focus';
import { fetchThreadMeta } from '@/lib/intelligence/gmail-lite';
import { HttpError, errorResponse, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { MintLimiter, buildKeyterms, emailMayUseVoice, keytermNames, mintGrants, parseTokenRequest } from '@/lib/server/voice-grants';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 20 mints a minute, 300 an hour per user (a session reconnects a few times; this is far above honest use). */
const limiter = new MintLimiter();

/** Keyterms are a nicety: never hold the microphone up for Gmail. */
const KEYTERM_BUDGET_MS = 1500;
const QUEUED_SENDERS = 5;

/** Names on the open thread (the request's threadId, else the session focus) and of the next queued senders. Cheap metadata only. */
async function gatherKeyterms(uid: string, sessionId: string, threadId: string | undefined): Promise<string[]> {
  const [session, accessToken] = await Promise.all([getSession(uid, sessionId).catch(() => null), getAccessTokenForUser(uid)]);
  const focusId = threadId || session?.focus.threadId;
  const queuedIds = session ? nextQueued({ ...session.focus, threadId: focusId }, QUEUED_SENDERS) : [];
  const meta = (id: string) => fetchThreadMeta(accessToken, id).catch(() => null);
  const [focus, queued] = await Promise.all([focusId ? meta(focusId) : Promise.resolve(null), Promise.all(queuedIds.map(meta))]);
  return buildKeyterms(keytermNames(focus, queued));
}

function withinBudget(work: Promise<string[]>): Promise<string[]> {
  const fallback = new Promise<string[]>((resolve) => setTimeout(() => resolve(buildKeyterms([])), KEYTERM_BUDGET_MS));
  return Promise.race([work.catch(() => buildKeyterms([])), fallback]);
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    // Optional allowlist: VOICE_ALLOWED_EMAILS="a@x.com,b@y.com" restricts who can spend vendor credit.
    if (!emailMayUseVoice(user.email, process.env.VOICE_ALLOWED_EMAILS)) throw new HttpError(403, 'voice_not_enabled_for_this_account');
    const allowed = limiter.take(user.uid);
    if (!allowed.ok) {
      return Response.json({ error: 'rate_limited', retryAfterSec: allowed.retryAfterSec }, { status: 429, headers: { 'Retry-After': String(allowed.retryAfterSec), 'Cache-Control': 'no-store' } });
    }
    const body = await readJson(req);
    const request = parseTokenRequest(body, requireSessionId(body.sessionId));
    const grants = await mintGrants({
      request,
      env: { deepgramKey: process.env.DEEPGRAM_API_KEY || undefined, elevenLabsKey: process.env.ELEVENLABS_API_KEY || undefined },
      keyterms: () => withinBudget(gatherKeyterms(user.uid, request.sessionId, request.threadId)),
    });
    return Response.json(grants, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return errorResponse(e);
  }
}
