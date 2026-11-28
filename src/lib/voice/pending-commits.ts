/**
 * The client half of delayed actions (docs/VOICE-TOOLS.md §13.2, §14.9): every pending
 * unsubscribe is committed by the client at its own `commitAt` (a cron job is the
 * backstop, same server code). One timer per pending id; the commit names its id; a
 * timer never outlives its item (cancelled when the row goes, re-armed when its time
 * moves), so one item's retry can never commit the next one early. Pure: timers, the
 * request and what is done with the answer are injected.
 */
import type { UIEvent } from '@/lib/agent/types';

export interface PendingCommitResult {
  /** done · retrying · busy · gone · not_due · failed (the server's commit outcome). */
  status: string;
  events: UIEvent[];
  /** Said only on a final failure. */
  spoken?: string;
  /** 'retrying' / 'not_due': when it is due now. */
  commitAt?: number;
}

export interface PendingCommitItem {
  id: string;
  kind: 'unsubscribe';
  commitAt: number;
}

export interface PendingCommitterDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
  commit(kind: 'unsubscribe', id: string): Promise<PendingCommitResult>;
  /** The answer for item `id` (apply its events; settle the row when the server sent none for it). */
  answer(id: string, result: PendingCommitResult): void;
}

/** The server retries a transient failure this much later (unsubscribe-commit RETRY_MS) when it does not say when. */
export const COMMIT_RETRY_MS = 15_000;
/** Another committer (the cron job) holds it: look again this much later. */
export const COMMIT_BUSY_MS = 5_000;
/** The request itself failed (offline): try again this much later. */
export const COMMIT_NETWORK_RETRY_MS = 5_000;

export class PendingCommitter {
  private timers = new Map<string, { at: number; cancel: () => void }>();
  private due = new Map<string, number>();
  private inFlight = new Set<string>();
  private items = new Map<string, PendingCommitItem>();

  constructor(private readonly deps: PendingCommitterDeps) {}

  /** The pending rows now: new ones are scheduled, moved ones re-armed, gone ones cancelled. */
  sync(pending: ReadonlyArray<PendingCommitItem>): void {
    this.items = new Map(pending.map((p) => [p.id, p]));
    for (const [id, timer] of [...this.timers]) {
      if (this.items.has(id)) continue;
      timer.cancel();
      this.timers.delete(id);
      this.due.delete(id);
    }
    for (const p of pending) {
      if (this.inFlight.has(p.id)) continue;
      const at = Math.max(p.commitAt, this.due.get(p.id) ?? 0);
      const timer = this.timers.get(p.id);
      if (timer?.at === at) continue;
      timer?.cancel();
      this.schedule(p.id, at);
    }
  }

  /** Every timer off (unmount); a later sync schedules again. */
  stop(): void {
    for (const timer of this.timers.values()) timer.cancel();
    this.timers.clear();
  }

  /** Ids with a timer (tests). */
  get scheduled(): string[] {
    return [...this.timers.keys()];
  }

  private schedule(id: string, at: number): void {
    const cancel = this.deps.setTimer(() => void this.run(id), Math.max(0, at - this.deps.now()));
    this.timers.set(id, { at, cancel });
  }

  private async run(id: string): Promise<void> {
    this.timers.delete(id);
    const item = this.items.get(id);
    if (!item || this.inFlight.has(id)) return;
    this.inFlight.add(id);
    let result: PendingCommitResult;
    try {
      result = await this.deps.commit(item.kind, id);
    } catch {
      this.inFlight.delete(id);
      if (this.items.has(id)) this.later(id, this.deps.now() + COMMIT_NETWORK_RETRY_MS);
      return;
    }
    this.inFlight.delete(id);
    this.deps.answer(id, result);
    if (!this.items.has(id)) return;
    // Still pending after the answer: when to look again.
    if (result.status === 'retrying') this.later(id, result.commitAt ?? this.deps.now() + COMMIT_RETRY_MS);
    else if (result.status === 'busy') this.later(id, result.commitAt ?? this.deps.now() + COMMIT_BUSY_MS);
    else if (result.status === 'not_due') this.later(id, result.commitAt ?? this.deps.now() + COMMIT_BUSY_MS);
  }

  private later(id: string, at: number): void {
    this.due.set(id, at);
    this.timers.get(id)?.cancel();
    this.schedule(id, at);
  }
}
