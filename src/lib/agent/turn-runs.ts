/**
 * One execution per turn id.
 *
 * The client re-sends a turn unchanged (same `turnId`) when no event reached
 * it — but the first request may well have run ("archive it" → archived, the
 * focus moved on) with only its events lost on the way. Running the retry
 * would archive the NEXT email. So a turn id is executed once:
 *
 *  - this process keeps the events each recent turn emitted (text deltas
 *    dropped, at most 200 events / 64 KB, for 3 minutes): a duplicate of a
 *    finished turn is answered by replaying them, a duplicate of a running
 *    turn joins it and receives the same events;
 *  - the session document keeps the last five turn ids (`recentTurns`,
 *    claimed in a transaction at turn start) for duplicates that land on
 *    another instance or after the buffer is gone: those get a RESYNC of the
 *    current state instead (loop.ts answerDuplicate).
 *
 * Abort: a client that hangs up and re-sends is not a barge-in. When a
 * request with a turn id is aborted the run keeps going for a short grace; a
 * duplicate that joins in that time takes it over, a different turn of the
 * same session (the user moved on) or the end of the grace aborts it.
 */
import type { EventSink } from './events';
import type { UIEvent } from './types';

export const MAX_REPLAY_EVENTS = 200;
export const MAX_REPLAY_BYTES = 64 * 1024;
export const REPLAY_TTL_MS = 3 * 60 * 1000;
/** How long an aborted run waits for its own retry before it counts as interrupted. */
export const RETRY_GRACE_MS = 2_500;
let graceMs = RETRY_GRACE_MS;

/** Tests shorten the grace. */
export function setRetryGrace(ms: number = RETRY_GRACE_MS): void {
  graceMs = ms;
}

export interface TurnRun {
  readonly key: string;
  readonly sessionKey: string;
  readonly startedAt: number;
  events: UIEvent[];
  bytes: number;
  /** The buffer overflowed: it cannot be replayed verbatim any more. */
  overflow: boolean;
  done: boolean;
  /** Streams currently receiving this run's events. */
  listeners: Set<EventSink>;
  /** Aborts the work itself (model stream, tools not yet started). */
  readonly controller: AbortController;
  /** A request for this run hung up and no retry has joined since. */
  orphanedAt?: number;
  finished: Promise<void>;
  finish: () => void;
}

const runs = new Map<string, TurnRun>();

function prune(now: number): void {
  for (const [key, run] of runs) if (run.done && now - run.startedAt > REPLAY_TTL_MS) runs.delete(key);
}

export function runKey(uid: string, sessionId: string, turnId: string): string {
  return `${uid}/${sessionId}#${turnId}`;
}

/** The run of this turn id in this process, if it is still known. */
export function findRun(key: string, now: number = Date.now()): TurnRun | undefined {
  prune(now);
  return runs.get(key);
}

export function startRun(key: string, sessionKey: string, now: number = Date.now()): TurnRun {
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const run: TurnRun = { key, sessionKey, startedAt: now, events: [], bytes: 0, overflow: false, done: false, listeners: new Set(), controller: new AbortController(), finished, finish };
  runs.set(key, run);
  return run;
}

/** Tests: a "fresh instance" that never saw the turn. */
export function forgetRuns(): void {
  runs.clear();
}

function record(run: TurnRun, event: UIEvent): void {
  if (run.overflow) return;
  const size = JSON.stringify(event).length;
  if (run.events.length >= MAX_REPLAY_EVENTS || run.bytes + size > MAX_REPLAY_BYTES) {
    run.overflow = true;
    run.events = [];
    return;
  }
  run.events.push(event);
  run.bytes += size;
}

/** The sink a run emits into: every joined stream gets the event, the buffer keeps it (text deltas excepted). */
export function runSink(run: TurnRun): EventSink {
  return {
    emit(event) {
      const delta = event.type === 'assistant_text' && !event.final;
      if (!delta) record(run, event);
      for (const sink of run.listeners) sink.emit(event);
    },
    flush: async () => {
      await Promise.all([...run.listeners].map((s) => s.flush().catch(() => undefined)));
    },
    close: async () => {
      await Promise.all([...run.listeners].map((s) => s.close().catch(() => undefined)));
    },
  };
}

function orphan(run: TurnRun): void {
  if (run.done) return;
  const at = Date.now();
  run.orphanedAt = at;
  const timer = setTimeout(() => {
    if (!run.done && run.orphanedAt === at) run.controller.abort(); // nobody came back for it: it was an interruption
  }, graceMs);
  timer.unref?.();
}

/** Connects a request's stream and its abort signal to the run. */
export function joinRun(run: TurnRun, sink: EventSink, signal?: AbortSignal): void {
  run.listeners.add(sink);
  run.orphanedAt = undefined; // a retry took the run over
  const leave = (): void => {
    run.listeners.delete(sink);
    if (!run.listeners.size) orphan(run);
  };
  if (signal?.aborted) leave();
  else signal?.addEventListener('abort', leave, { once: true });
}

/**
 * A different turn of the same session has arrived: whatever was orphaned was
 * a barge-in, not a lost connection — stop it now instead of after the grace.
 */
export function supersedeOrphans(sessionKey: string, exceptKey?: string): void {
  for (const run of runs.values()) {
    if (run.sessionKey === sessionKey && run.key !== exceptKey && !run.done && run.orphanedAt !== undefined) run.controller.abort();
  }
}

/**
 * Has the user really hung up on this run? False while a stream is attached;
 * while orphaned it waits for the retry or the end of the grace.
 */
export async function runInterrupted(run: TurnRun): Promise<boolean> {
  while (run.orphanedAt !== undefined && !run.controller.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 40));
  return run.controller.signal.aborted;
}

/** Answers a duplicate from the buffer: everything so far, then (if the turn is still running) the rest as it happens. */
export async function replayRun(run: TurnRun, sink: EventSink, signal?: AbortSignal): Promise<void> {
  for (const event of run.events) sink.emit(event);
  if (!run.done) {
    joinRun(run, sink, signal);
    await run.finished;
  }
  await sink.close().catch(() => undefined);
}
