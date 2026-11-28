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
  /**
   * The pending send carries a reminder (docs/VOICE-TOOLS.md §14.1): a plain "undo" takes the
   * reminder off first — that goes to the server as a turn; "stop" / "cancel" / "no" still stop the send.
   */
  reminder?(): boolean;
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
    if (this.deps.reminder?.() && /^\W*undo\b/i.test(text)) return false;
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

  /**
   * A final utterance the client may answer itself (the reader's control words):
   * only when no send is pending and this utterance has not called one off —
   * "stop" inside the undo window is always the send's. Consumed → the
   * utterance ends here (the guard is reset for the next one).
   */
  consumeLocal(text: string, local?: (text: string) => boolean): boolean {
    if (!local || this.fired || this.deps.pending()) return false;
    if (!local(text)) return false;
    this.drop();
    return true;
  }

  /** The utterance was dropped (nothing usable heard, or replaced by a typed turn). */
  drop(): void {
    this.fired = false;
  }
}

/** Spoken when the server sends no line of its own with the undo. */
export const UNDO_SEND_LINE = 'Okay — not sent. The draft is still here.';
export const UNDO_SEND_LATE_LINE = "I couldn't stop that one in time.";
