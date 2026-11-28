/** Minimal observable stores the engine exposes to React (useSyncExternalStore). No React here. */
import type { Reveal } from './speech-queue';

export class Store<T extends object> {
  private listeners = new Set<() => void>();

  constructor(private value: T) {}

  readonly get = (): T => this.value;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  set(patch: Partial<T>): void {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof T>) {
      if (!Object.is(this.value[key], patch[key])) changed = true;
    }
    if (!changed) return;
    this.value = { ...this.value, ...patch };
    for (const fn of [...this.listeners]) fn();
  }
}

/**
 * Caption reveal state per caption key (transcript item id, or `id#part` for a
 * read-aloud paragraph). A key the store has never seen means "show everything".
 */
export class RevealStore {
  private values = new Map<string, Reveal>();
  private listeners = new Set<() => void>();

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  get(key: string): Reveal | undefined {
    return this.values.get(key);
  }

  apply(changes: ReadonlyArray<readonly [string, Reveal]>): void {
    if (!changes.length) return;
    for (const [key, reveal] of changes) this.values.set(key, reveal);
    for (const fn of [...this.listeners]) fn();
  }

  snapshot(): Record<string, Reveal> {
    return Object.fromEntries(this.values);
  }
}
