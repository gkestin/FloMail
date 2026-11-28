/**
 * When a live voice session should close itself (mic + sockets, like the Pause
 * button): nobody has spoken — user or agent — for the configured idle time,
 * or the tab has been hidden that long without any conversation going on.
 * Pure: the engine feeds activity and visibility, and asks on every tick.
 */
export type AutoPauseReason = 'idle' | 'hidden';

export interface IdleWatchOptions {
  /** Settings → "Auto-pause when idle" in ms; 0 = never. */
  idleMs(): number;
  /** Web only: pause after this long hidden; 0 = never (native shell keeps running in the background). */
  hiddenMs(): number;
}

export class IdleWatch {
  private lastActivity = 0;
  private hiddenSince: number | null = null;

  constructor(private readonly options: IdleWatchOptions) {}

  /** An admitted user utterance, agent speech, a turn in flight, a tap or typing. */
  touch(now: number): void {
    this.lastActivity = now;
  }

  setHidden(hidden: boolean, now: number): void {
    if (!hidden) this.hiddenSince = null;
    else if (this.hiddenSince === null) this.hiddenSince = now;
  }

  /** Why the session should pause now, or null. */
  due(now: number): AutoPauseReason | null {
    const hiddenMs = this.options.hiddenMs();
    // A conversation still going on in a background tab is not cut off: the clock starts at the last activity.
    if (hiddenMs > 0 && this.hiddenSince !== null && now - Math.max(this.hiddenSince, this.lastActivity) >= hiddenMs) return 'hidden';
    const idleMs = this.options.idleMs();
    if (idleMs > 0 && now - this.lastActivity >= idleMs) return 'idle';
    return null;
  }
}

export function autoPauseNotice(reason: AutoPauseReason, idleMs: number): string {
  if (reason === 'hidden') return 'Paused while FloMail was in the background — tap the mic to resume.';
  const minutes = Math.round(idleMs / 60_000);
  const quiet = minutes >= 1 ? `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : `${Math.round(idleMs / 1000)} seconds`;
  return `Paused after ${quiet} of quiet — tap the mic to resume.`;
}
