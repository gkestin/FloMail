/**
 * POST /api/cron/process (GET accepted for manual checks)
 *
 * Cloud Scheduler hits this every minute with header `x-cron-secret`
 * (= CRON_SECRET env). Runs every registered background job
 * (src/lib/server/jobs) and returns their results.
 *
 * Response: { ok: true, ranAt: ISO, durationMs, jobs: { [name]: result | { error } } }
 * 401 on a missing/bad secret (also when CRON_SECRET is unset on the server).
 *
 * Runbook: docs/runbook/cron.md
 */
import type { NextRequest } from 'next/server';
import { requireCronSecret, errorResponse } from '@/lib/server/auth';
import { runAllJobs } from '@/lib/server/jobs';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function handle(req: NextRequest): Promise<Response> {
  try {
    requireCronSecret(req);
    const now = new Date();
    const jobs = await runAllJobs(now);
    return Response.json({
      ok: true,
      ranAt: now.toISOString(),
      durationMs: Date.now() - now.getTime(),
      jobs,
    });
  } catch (e) {
    return errorResponse(e);
  }
}

export const POST = handle;
export const GET = handle;
