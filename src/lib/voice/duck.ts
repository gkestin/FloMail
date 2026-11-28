/**
 * Duck then commit (docs/VOICE-UX.md L17). Pure; the engine feeds it.
 *
 *   voice onset (worklet energy) while the agent is audible → duck to 25 % (no visual change)
 *   admitted words (≥ 2 non-filler words, or a control word) → the barge-in stops the audio
 *   nothing admitted for DUCK_RESTORE_MS (extended while interim text keeps arriving) → restore
 *
 * Off when "Interrupt by voice" is off.
 */
export const DUCK_RESTORE_MS = 1500;

export class DuckController {
  private ducked = false;
  private until = 0;

  get active(): boolean {
    return this.ducked;
  }

  /** When `tick` must run next (null: nothing pending). */
  get deadline(): number | null {
    return this.ducked ? this.until : null;
  }

  /** Energy onset from the worklet. Returns 'duck' when the voice should go down now. */
  onset(now: number, ctx: { audible: boolean; enabled: boolean }): 'duck' | null {
    if (!ctx.enabled || !ctx.audible || this.ducked) return null;
    this.ducked = true;
    this.until = now + DUCK_RESTORE_MS;
    return 'duck';
  }

  /** Interim text arrived (admitted or not): someone is still talking — keep waiting. */
  interim(now: number): void {
    if (this.ducked) this.until = Math.max(this.until, now + DUCK_RESTORE_MS);
  }

  /** The audio stopped (barge-in admitted, or it ended): nothing to restore later. */
  settled(): 'restore' | null {
    if (!this.ducked) return null;
    this.ducked = false;
    return 'restore';
  }

  tick(now: number): 'restore' | null {
    if (this.ducked && now >= this.until) {
      this.ducked = false;
      return 'restore';
    }
    return null;
  }
}
