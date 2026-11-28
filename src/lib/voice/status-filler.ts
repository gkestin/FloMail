/**
 * The silence budget, client half (docs/VOICE-TOOLS.md T6, §13.15): in Full
 * (audio only) a tool that keeps the user waiting is said once, in plain words —
 * the server's `spokenLabel` ("One sec — searching your mail.") at 3 s after the
 * end of the user's turn if nothing has started playing, and "Still looking." at
 * 7 s. Dropped when the result (or anything else to say) arrives first. Brief
 * says nothing: the status line is enough. Pure: timers and speech are injected.
 */

export const FILLER_FIRST_MS = 3000;
export const FILLER_SECOND_MS = 7000;
export const STILL_LOOKING = 'Still looking.';

export interface StatusFillerDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
  /** Full mode, live, nothing audible or queued, the user is not talking. */
  canSpeak(): boolean;
  /** Speaks a line as part of the turn in flight (its caption replaces the user's words). */
  say(text: string): void;
}

export class StatusFiller {
  /** Runs with a spoken label that have not reported yet, in start order. */
  private running = new Map<string, string>();
  private timers: Array<() => void> = [];
  private said = 0;
  private armed = false;

  constructor(private readonly deps: StatusFillerDeps) {}

  /** A tool run began; `since` = when the user's turn ended (the budget counts from there). */
  start(callId: string, spokenLabel: string | undefined, since: number): void {
    if (!spokenLabel) return;
    this.running.set(callId, spokenLabel);
    if (this.armed) return;
    this.armed = true;
    const elapsed = Math.max(0, this.deps.now() - since);
    this.timers.push(this.deps.setTimer(() => this.fire(0), Math.max(0, FILLER_FIRST_MS - elapsed)));
    this.timers.push(this.deps.setTimer(() => this.fire(1), Math.max(0, FILLER_SECOND_MS - elapsed)));
  }

  /** The run reported (or was skipped): a filler not said yet is dropped once nothing waits any more. */
  finish(callId: string | undefined): void {
    if (callId) this.running.delete(callId);
    if (!this.running.size) this.clearTimers();
  }

  /** The turn is over, was interrupted, or something else is being said: nothing more to fill. */
  reset(): void {
    this.running.clear();
    this.clearTimers();
    this.said = 0;
    this.armed = false;
  }

  /** Lines said in this turn (tests / trace). */
  get spoken(): number {
    return this.said;
  }

  private fire(step: 0 | 1): void {
    if (!this.running.size || !this.deps.canSpeak()) return;
    // "Still looking." only follows the first line; one that could not be said at 3 s is said at 7 s instead.
    if (step === 1 && this.said === 0) {
      const label = [...this.running.values()][0];
      this.said += 1;
      this.deps.say(label);
      return;
    }
    if (step === 0) {
      this.said += 1;
      this.deps.say([...this.running.values()][0]);
      return;
    }
    this.said += 1;
    this.deps.say(STILL_LOOKING);
  }

  private clearTimers(): void {
    for (const cancel of this.timers) cancel();
    this.timers = [];
  }
}
