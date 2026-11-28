/**
 * GET /api/agent/diagnostics — what the agent did, how fast, and where it failed:
 *  - errors:   the last 50 structured errors (users/{uid}/diagnostics/errors)
 *  - turns:    the last 50 turn timings, newest first — server metrics of every
 *              turn (path reflex/model/canned/guard, load, first token, tool time,
 *              tokens) with the client's own voice timings alongside
 *  - cache:    prompt-cache hit ratio over those turns
 *  - sessions: the 5 most recent sessions (focus, pendingSend, last 10 ledger lines)
 * Backs the "Agent activity" panel in Settings.
 */
import type { NextRequest } from 'next/server';
import { listAgentErrors, listRecentSessions, listTurnMetrics, summarizeCache } from '@/lib/agent/diagnostics';
import { errorResponse, requireUser } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const [errors, sessions, turns] = await Promise.all([listAgentErrors(user.uid), listRecentSessions(user.uid, 5), listTurnMetrics(user.uid)]);
    return Response.json({ generatedAt: Date.now(), errors, sessions, turns, cache: summarizeCache(turns) });
  } catch (e) {
    return errorResponse(e);
  }
}
