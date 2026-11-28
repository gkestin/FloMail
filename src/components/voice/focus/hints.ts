/**
 * One-time hints in the status line (docs/VOICE-UX.md §13): each shown at most
 * 3 times, only when the dock has nothing more important to say. Counts are a
 * per-viewer convenience (localStorage, guarded: private windows throw).
 */
export type HintId = 'read' | 'undo' | 'snooze';

export const HINT_TEXT: Record<HintId, string> = {
  read: 'Talk anytime — I’ll keep your place',
  undo: 'Say “undo” to bring it back',
  snooze: 'You can say “snooze till Monday”',
};

export const HINT_MAX_SHOWS = 3;
/** How long a hint stays in the status line. */
export const HINT_MS = 6000;
const KEY = 'flomail_voice_hints';

export interface HintStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export class HintBook {
  private counts: Partial<Record<HintId, number>> = {};
  /** Shown in this session already (once per session at most). */
  private session = new Set<HintId>();

  constructor(private readonly storage: HintStorage | null) {
    try {
      this.counts = JSON.parse(storage?.getItem(KEY) ?? '{}') ?? {};
    } catch {
      this.counts = {};
    }
  }

  /** May this hint be shown now? Records it if so. */
  take(id: HintId): boolean {
    if (this.session.has(id) || (this.counts[id] ?? 0) >= HINT_MAX_SHOWS) return false;
    this.session.add(id);
    this.counts[id] = (this.counts[id] ?? 0) + 1;
    try {
      this.storage?.setItem(KEY, JSON.stringify(this.counts));
    } catch {
      /* storage blocked: the hint still shows once this session */
    }
    return true;
  }
}

export function browserHintStorage(): HintStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}
