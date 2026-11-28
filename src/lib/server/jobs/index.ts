/**
 * Background job registry + runner (docs/ARCHITECTURE-V2.md → "Background work").
 *
 * Cloud Scheduler calls POST /api/cron/process every minute with
 * `x-cron-secret`; the route calls runAllJobs(). Jobs are independent and run
 * concurrently; one job failing never prevents the others from running.
 *
 * Adding a job: create src/lib/server/jobs/<name>.ts exporting
 * `run<Name>Job(ctx: JobContext): Promise<Record<string, unknown>>`, then add
 * it to JOBS below. Keep each job well inside the route's 60 s budget
 * (page through work with a limit and let the next minute pick up the rest).
 */
import 'server-only';
import { runExpiredSnoozesJob } from './expired-snoozes';
import { runPendingSendsJob } from './pending-sends';
import { runPeopleIndexJob } from './people-index';
import { runPendingUnsubscribesJob } from './pending-unsubscribes';
import { runFollowUpsJob } from './follow-ups';
import { runWatchRenewalJob } from './watch-renewal';

export interface JobContext {
  /** The instant the run started; jobs compare against this, not Date.now(). */
  now: Date;
  /** Prefixed console logger ("[cron:<job>] ..."). */
  log: (m: string) => void;
}

export interface Job {
  name: string;
  run(ctx: JobContext): Promise<Record<string, unknown>>;
}

export const JOBS: Job[] = [
  { name: 'expired-snoozes', run: runExpiredSnoozesJob },
  // overdue pendingSend → commit (drafts.send). Takes epoch ms, returns a typed interface.
  { name: 'pending-sends', run: async (ctx) => ({ ...(await runPendingSendsJob(ctx.now.getTime())) }) },
  // Gmail users.watch renewal (watches expiring within 2 days). Safe every tick.
  { name: 'watch-renewal', run: async (ctx) => ({ ...(await runWatchRenewalJob(ctx.now.getTime())) }) },
  // overdue pendingUnsubscribe → the guarded one-click POST (same code as the client's commit).
  { name: 'pending-unsubscribes', run: async (ctx) => ({ ...(await runPendingUnsubscribesJob(ctx.now.getTime())) }) },
  // "Remind me if no reply": due reminders → back to the inbox with FloMail/No reply, or gone when they replied.
  { name: 'follow-ups', run: async (ctx) => ({ ...(await runFollowUpsJob(ctx.now.getTime())) }) },
  // The voice agent's person index (who "Maya" is): refreshed daily per user, two users per tick.
  { name: 'people-index', run: async (ctx) => ({ ...(await runPeopleIndexJob(ctx)) }) },
];

export type JobOutcome = Record<string, unknown> | { error: string };
export type JobSummary = Record<string, JobOutcome>;

/**
 * Run every registered job with per-job error isolation.
 * Returns `{ [job.name]: result | { error } }`.
 */
export async function runAllJobs(now: Date = new Date(), jobs: Job[] = JOBS): Promise<JobSummary> {
  const summary: JobSummary = {};
  await Promise.all(
    jobs.map(async (job) => {
      const log = (m: string) => console.log(`[cron:${job.name}] ${m}`);
      const started = Date.now();
      try {
        const result = await job.run({ now, log });
        summary[job.name] = result;
        log(`done in ${Date.now() - started} ms: ${JSON.stringify(result)}`);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        summary[job.name] = { error: message };
        console.error(`[cron:${job.name}] failed after ${Date.now() - started} ms:`, e);
      }
    }),
  );
  return summary;
}
