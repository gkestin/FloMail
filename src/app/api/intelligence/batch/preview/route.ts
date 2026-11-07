/**
 * POST /api/intelligence/batch/preview
 * { action: 'archive'|'star'|'unstar'|'snooze'|'unsubscribe',
 *   filter: { category?: 'noise'|'fyi', from?: string, olderThanDays?: number, query?: string },
 *   snoozeOption?, customDate? }
 * → { batchId, action, filterLabel, items, skipped, expiresAt }
 */
import type { NextRequest } from 'next/server';
import { errorResponse, HttpError, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { BatchError, planBatch, type BatchAction, type BatchFilter } from '@/lib/intelligence/batch';
import type { SnoozeOptionId as SnoozeOption } from '@/lib/snooze-options';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ACTIONS: BatchAction[] = ['archive', 'star', 'unstar', 'snooze', 'unsubscribe'];

function parseFilter(raw: unknown): BatchFilter {
  const f = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: BatchFilter = {};
  if (f.category === 'noise' || f.category === 'fyi') out.category = f.category;
  else if (typeof f.from === 'string' && f.from.trim()) out.from = f.from.trim();
  else if (typeof f.olderThanDays === 'number' && f.olderThanDays > 0) out.olderThanDays = Math.floor(f.olderThanDays);
  else if (typeof f.query === 'string' && f.query.trim()) out.query = f.query.trim();
  else throw new HttpError(400, 'filter must include category, from, olderThanDays or query');
  return out;
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = (await req.json().catch(() => ({}))) as { action?: unknown; filter?: unknown; snoozeOption?: unknown; customDate?: unknown };
    const action = ACTIONS.find((a) => a === body.action);
    if (!action) throw new HttpError(400, `action must be one of ${ACTIONS.join(', ')}`);
    const filter = parseFilter(body.filter);
    const accessToken = await getAccessTokenForUser(user.uid);
    try {
      const preview = await planBatch({
        uid: user.uid,
        accessToken,
        userEmail: user.email,
        filter,
        action,
        snoozeOption: typeof body.snoozeOption === 'string' ? (body.snoozeOption as SnoozeOption) : undefined,
        customDate: typeof body.customDate === 'string' ? body.customDate : undefined,
      });
      return Response.json(preview);
    } catch (e) {
      if (e instanceof BatchError) throw new HttpError(400, e.message);
      throw e;
    }
  } catch (e) {
    return errorResponse(e);
  }
}
