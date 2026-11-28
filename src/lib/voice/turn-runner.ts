/**
 * Runs brain turns over the SSE stream and applies their events strictly in
 * arrival order (docs/VOICE-V3.md §3.4, §3.6). One turn at a time.
 *
 * Interruption: the turn is muted at once (nothing more is spoken). If a tool
 * is running, the stream stays open until that tool reports — its receipt must
 * reach the screen — and is aborted right after; otherwise it is aborted now.
 * Pure: the transport and timers are injected.
 */
import type { TurnRequest } from '@/lib/agent-client';
import type { UIEvent } from '@/lib/agent/types';

export type TurnOutcome = 'done' | 'aborted' | 'error';

export interface TurnRunnerDeps {
  /** `onActivity` (optional) is called whenever bytes arrive, even ones that are not events (keep-alives). */
  streamTurn(request: TurnRequest, signal: AbortSignal, onActivity?: () => void): AsyncIterable<UIEvent>;
  /** One event of the turn, in arrival order. `muted`: the turn was interrupted — do not speak it. */
  apply(event: UIEvent, info: { turn: number; muted: boolean }): void;
  onStart(turn: number, request: TurnRequest): void;
  onEnd(turn: number, outcome: TurnOutcome, error?: string): void;
  /** Nothing came back at all: the same request is being sent once more. */
  onRetry?(turn: number): void;
  /** No event for this long = the stream is dead (default EVENT_TIMEOUT_MS; 0 = never). */
  eventTimeoutMs?: number;
  /** The same, while a tool is running (default TOOL_TIMEOUT_MS). */
  toolTimeoutMs?: number;
}

/** A tool that has not reported this long after the interruption is given up on. */
export const DRAIN_MAX_MS = 5000;
/** A turn that produces no event for this long is given up on (retried once if it never produced any). */
export const EVENT_TIMEOUT_MS = 20_000;
/** Tools report nothing while they work (a search, a long thread): they get longer. */
export const TOOL_TIMEOUT_MS = 60_000;
/** `onEnd` error text of a turn that timed out (the engine speaks its own line for it). */
export const TURN_TIMEOUT_ERROR = 'The assistant stopped answering.';

interface ActiveTurn {
  id: number;
  /** Replaced when the turn is retried. */
  controller: AbortController;
  /** Tool runs in flight (the watchdog gives them longer). */
  tools: number;
  /**
   * Of those, the ones that change something: an interrupted turn drains only for them.
   * A read-only run (tool_started.readOnly) is not waited for — it reports nothing after the abort (§14.11).
   */
  changes: number;
  /** callId → readOnly, for runs that named themselves. */
  calls: Map<string, boolean>;
  muted: boolean;
  ended: boolean;
  sawDone: boolean;
  drainTimer: ReturnType<typeof setTimeout> | null;
  /** Events received on the current attempt. */
  events: number;
  retried: boolean;
  /** The watchdog fired: the abort that follows is a timeout, not an interruption. */
  timedOut: boolean;
  watchdog: ReturnType<typeof setTimeout> | null;
}

export class TurnRunner {
  private active: ActiveTurn | null = null;
  private seq = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly deps: TurnRunnerDeps) {}

  get busy(): boolean {
    return this.active !== null;
  }

  get currentTurn(): number | null {
    return this.active?.id ?? null;
  }

  /** The turn in flight was interrupted and is only waiting for a tool to report. */
  get draining(): boolean {
    return !!this.active?.muted;
  }

  /** Starts a turn (aborting one that is still in flight). Events flow through `deps.apply`. */
  start(request: TurnRequest): number {
    this.abort();
    this.seq += 1;
    const turn: ActiveTurn = { id: this.seq, controller: new AbortController(), tools: 0, changes: 0, calls: new Map(), muted: false, ended: false, sawDone: false, drainTimer: null, events: 0, retried: false, timedOut: false, watchdog: null };
    this.active = turn;
    this.deps.onStart(turn.id, request);
    void this.run(turn, request);
    return turn.id;
  }

  /** Barge-in. Returns true when a turn was in flight. */
  interrupt(): boolean {
    const turn = this.active;
    if (!turn) return false;
    if (turn.muted) return true;
    turn.muted = true;
    if (turn.watchdog) clearTimeout(turn.watchdog);
    turn.watchdog = null;
    if (turn.changes > 0) {
      turn.drainTimer = setTimeout(() => this.end(turn, 'aborted'), DRAIN_MAX_MS);
    } else {
      this.end(turn, 'aborted');
    }
    return true;
  }

  /**
   * Keeps the count of runs in flight by callId. Returns false for an event that must not be
   * applied: a second tool_started for a known run, a tool_finished for a run this turn never started.
   */
  private countTool(turn: ActiveTurn, event: Extract<UIEvent, { type: 'tool_started' | 'tool_finished' }>): boolean {
    const id = event.callId;
    if (event.type === 'tool_started') {
      if (id && turn.calls.has(id)) return true; // a refreshed start (same run): applied, not counted
      if (id) turn.calls.set(id, !!event.readOnly);
      turn.tools += 1;
      if (!event.readOnly) turn.changes += 1;
      return true;
    }
    if (id) {
      if (!turn.calls.has(id)) return false;
      const readOnly = turn.calls.get(id);
      turn.calls.delete(id);
      turn.tools = Math.max(0, turn.tools - 1);
      if (!readOnly) turn.changes = Math.max(0, turn.changes - 1);
      return true;
    }
    turn.tools = Math.max(0, turn.tools - 1);
    turn.changes = Math.max(0, turn.changes - 1);
    return true;
  }

  /** Hard stop (a new turn is starting, pause, end of session). */
  abort(): void {
    if (this.active) this.end(this.active, 'aborted');
  }

  /** Resolves when no turn is in flight, or after `maxMs` (a draining tool gets that long to report). */
  whenIdle(maxMs: number): Promise<void> {
    if (!this.active) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, maxMs);
      this.idleWaiters.push(done);
    });
  }

  private async run(turn: ActiveTurn, request: TurnRequest): Promise<void> {
    let outcome: TurnOutcome = 'done';
    let error: string | undefined;
    for (;;) {
      let failure: unknown;
      this.watch(turn);
      try {
        const alive = (): void => {
          if (!turn.ended && !turn.timedOut) this.watch(turn);
        };
        for await (const event of this.deps.streamTurn(request, turn.controller.signal, alive)) {
          if (turn.ended || turn.timedOut) break;
          turn.events += 1;
          if (turn.muted) {
            // Interrupted: receipts of work already started still land; words and new work do not.
            if (event.type === 'assistant_text' || event.type === 'speak' || event.type === 'status') continue;
            if (event.type === 'tool_started') break;
          }
          if (event.type === 'tool_started' || event.type === 'tool_finished') {
            if (!this.countTool(turn, event)) continue; // a repeated start, or the finish of a run never started here
          } else if (event.type === 'turn_done') turn.sawDone = true;
          this.watch(turn);
          this.deps.apply(event, { turn: turn.id, muted: turn.muted });
          if (turn.muted && turn.changes === 0) break;
        }
      } catch (e) {
        failure = e;
      }
      if (turn.ended) break;
      if (turn.timedOut) {
        // Nothing ever came back and nobody interrupted: one more try with the same request (same voice.turnId).
        if (turn.events === 0 && !turn.retried && !turn.muted) {
          turn.retried = true;
          turn.timedOut = false;
          turn.controller = new AbortController();
          this.deps.onRetry?.(turn.id);
          continue;
        }
        outcome = 'error';
        error = TURN_TIMEOUT_ERROR;
      } else if (failure !== undefined && !turn.controller.signal.aborted) {
        outcome = 'error';
        error = failure instanceof Error ? failure.message : String(failure);
      }
      break;
    }
    if (turn.muted) outcome = 'aborted';
    // The stream closed without `turn_done`: the screen must still leave "thinking".
    if (outcome === 'done' && !turn.sawDone && !turn.ended) this.deps.apply({ type: 'turn_done' }, { turn: turn.id, muted: false });
    this.end(turn, outcome, error);
  }

  /** (Re)arms the no-event watchdog of the turn. */
  private watch(turn: ActiveTurn): void {
    if (turn.watchdog) clearTimeout(turn.watchdog);
    turn.watchdog = null;
    const ms = turn.tools > 0 ? (this.deps.toolTimeoutMs ?? TOOL_TIMEOUT_MS) : (this.deps.eventTimeoutMs ?? EVENT_TIMEOUT_MS);
    // An interrupted turn is already on the drain timer.
    if (ms <= 0 || turn.ended || turn.muted) return;
    turn.watchdog = setTimeout(() => {
      turn.watchdog = null;
      if (turn.ended) return;
      turn.timedOut = true;
      turn.controller.abort(); // unblocks the pending read; `run` decides between retry and error
    }, ms);
  }

  private end(turn: ActiveTurn, outcome: TurnOutcome, error?: string): void {
    if (turn.ended) return;
    turn.ended = true;
    if (turn.drainTimer) clearTimeout(turn.drainTimer);
    if (turn.watchdog) clearTimeout(turn.watchdog);
    turn.watchdog = null;
    if (!turn.controller.signal.aborted) turn.controller.abort();
    if (this.active === turn) this.active = null;
    this.deps.onEnd(turn.id, outcome, error);
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}
