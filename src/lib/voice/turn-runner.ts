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
  streamTurn(request: TurnRequest, signal: AbortSignal): AsyncIterable<UIEvent>;
  /** One event of the turn, in arrival order. `muted`: the turn was interrupted — do not speak it. */
  apply(event: UIEvent, info: { turn: number; muted: boolean }): void;
  onStart(turn: number, request: TurnRequest): void;
  onEnd(turn: number, outcome: TurnOutcome, error?: string): void;
}

/** A tool that has not reported this long after the interruption is given up on. */
export const DRAIN_MAX_MS = 5000;

interface ActiveTurn {
  id: number;
  controller: AbortController;
  tools: number;
  muted: boolean;
  ended: boolean;
  sawDone: boolean;
  drainTimer: ReturnType<typeof setTimeout> | null;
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

  /** Starts a turn (aborting one that is still in flight). Events flow through `deps.apply`. */
  start(request: TurnRequest): number {
    this.abort();
    this.seq += 1;
    const turn: ActiveTurn = { id: this.seq, controller: new AbortController(), tools: 0, muted: false, ended: false, sawDone: false, drainTimer: null };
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
    if (turn.tools > 0) {
      turn.drainTimer = setTimeout(() => this.end(turn, 'aborted'), DRAIN_MAX_MS);
    } else {
      this.end(turn, 'aborted');
    }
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
    try {
      for await (const event of this.deps.streamTurn(request, turn.controller.signal)) {
        if (turn.ended) break;
        if (turn.muted) {
          // Interrupted: receipts of work already started still land; words and new work do not.
          if (event.type === 'assistant_text' || event.type === 'speak' || event.type === 'status') continue;
          if (event.type === 'tool_started') break;
        }
        if (event.type === 'tool_started') turn.tools += 1;
        else if (event.type === 'tool_finished') turn.tools = Math.max(0, turn.tools - 1);
        else if (event.type === 'turn_done') turn.sawDone = true;
        this.deps.apply(event, { turn: turn.id, muted: turn.muted });
        if (turn.muted && turn.tools === 0) break;
      }
    } catch (e) {
      if (!turn.controller.signal.aborted && !turn.ended) {
        outcome = 'error';
        error = e instanceof Error ? e.message : String(e);
      }
    }
    if (turn.muted) outcome = 'aborted';
    // The stream closed without `turn_done`: the screen must still leave "thinking".
    if (outcome === 'done' && !turn.sawDone && !turn.ended) this.deps.apply({ type: 'turn_done' }, { turn: turn.id, muted: false });
    this.end(turn, outcome, error);
  }

  private end(turn: ActiveTurn, outcome: TurnOutcome, error?: string): void {
    if (turn.ended) return;
    turn.ended = true;
    if (turn.drainTimer) clearTimeout(turn.drainTimer);
    if (!turn.controller.signal.aborted) turn.controller.abort();
    if (this.active === turn) this.active = null;
    this.deps.onEnd(turn.id, outcome, error);
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}
