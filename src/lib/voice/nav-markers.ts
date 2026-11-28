/**
 * Which thread changes the BRAIN asked for (docs/VOICE-V3.md §3.8). When such
 * a thread arrives on screen the brain already knows and is introducing it;
 * only navigation by hand sends `event:'focus_changed'`.
 *
 * A navigation can be a no-op (the thread was already open, there was no next
 * one): its marker must not swallow a later navigation by hand. So a marker
 * lives until the turn that set it ends, plus a short grace for a thread that
 * is still loading — never longer. Pure: the clock is passed in.
 */
export const NAV_MARKER_GRACE_MS = 4000;

/** Relative navigation ("next"): the list decides which thread arrives. */
export const ANY_THREAD = '*';
/** The inbox (no thread open). */
export const NO_THREAD = '';

export class NavMarkers {
  /** key → expiry (ms), or null while the turn that asked is still running. */
  private marks = new Map<string, number | null>();

  mark(key: string): void {
    this.marks.set(key, null);
  }

  /** The turn that may have navigated is over: what it asked for arrives within the grace, or it was a no-op. */
  turnEnded(now: number): void {
    for (const [key, expiry] of this.marks) if (expiry === null) this.marks.set(key, now + NAV_MARKER_GRACE_MS);
  }

  /** The thread on screen changed to `key`. True = the brain asked for it (and the markers are used up). */
  consume(key: string, now: number): boolean {
    for (const [k, expiry] of this.marks) if (expiry !== null && now > expiry) this.marks.delete(k);
    if (!this.marks.has(key) && !this.marks.has(ANY_THREAD)) return false;
    this.marks.delete(key);
    this.marks.delete(ANY_THREAD);
    return true;
  }

  get size(): number {
    return this.marks.size;
  }
}
