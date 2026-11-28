/**
 * A send inside its undo window is called off by voice at the first "stop" /
 * "wait" / "no" / "cancel" / "undo" — on INTERIM text, with no model round trip
 * (docs/VOICE-V3.md §3.7). The server's undo is idempotent, so firing early and
 * possibly twice is safe; not firing is not. Pure: the action is injected.
 */
import { isCancelOnly, startsWithCancel } from './barge';

export interface SendGuardDeps {
  /** A send is inside its undo window right now (the reducer's `pendingSend`). */
  pending(): boolean;
  /** Calls the undo; resolves when its result has been applied. Must not reject. */
  undo(): Promise<unknown>;
}

export class SendGuard {
  /** The utterance in progress already called the send off. */
  private fired = false;
  private flight: Promise<void> | null = null;

  constructor(private readonly deps: SendGuardDeps) {}

  /** The undo request still in flight (the next turn waits for it), or null. */
  get inFlight(): Promise<void> | null {
    return this.flight;
  }

  /** Interim or final text of the user's utterance. True = this utterance cancelled the send. */
  heard(text: string): boolean {
    if (this.fired) return true;
    if (!this.deps.pending() || !startsWithCancel(text)) return false;
    this.fired = true;
    const flight: Promise<void> = this.deps
      .undo()
      .catch(() => undefined)
      .then(() => {
        if (this.flight === flight) this.flight = null;
      });
    this.flight = flight;
    return true;
  }

  /**
   * The utterance is final. Returns whether it still goes to the brain: "No." /
   * "Cancel that." were answered by the undo itself; "No, change the subject
   * to…" is sent verbatim once the undo is through.
   */
  finish(text: string, send: boolean): boolean {
    const fired = this.heard(text);
    this.fired = false;
    return send && !(fired && isCancelOnly(text));
  }

  /** The utterance was dropped (nothing usable heard, or replaced by a typed turn). */
  drop(): void {
    this.fired = false;
  }
}

/** Spoken when the server sends no line of its own with the undo. */
export const UNDO_SEND_LINE = 'Okay — not sent. The draft is still here.';
export const UNDO_SEND_LATE_LINE = "I couldn't stop that one in time.";
