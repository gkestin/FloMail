/**
 * GET /api/agent/diagnostics — what the agent did and where it failed:
 * the last 50 structured errors (users/{uid}/diagnostics/errors) and the 5 most
 * recent sessions (focus, pendingSend, last 10 ledger lines). Backs the
 * "Agent activity" panel in Settings and the UX-INTENT "what did you do?" view.
 */
import type { NextRequest } from 'next/server';
import { listAgentErrors, listRecentSessions } from '@/lib/agent/diagnostics';
import { errorResponse, requireUser } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const [errors, sessions] = await Promise.all([listAgentErrors(user.uid), listRecentSessions(user.uid, 5)]);
    return Response.json({ generatedAt: Date.now(), errors, sessions });
  } catch (e) {
    return errorResponse(e);
  }
}
