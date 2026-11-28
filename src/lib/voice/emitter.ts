/** Tiny typed event emitter shared by the voice engine modules (no DOM, no React). */

export type Listener<T> = (payload: T) => void;

type EmitArgs<T> = [T] extends [void] ? [] : [payload: T];

export class Emitter<Events extends object> {
  private listeners = new Map<keyof Events, Set<Listener<never>>>();

  on<K extends keyof Events>(type: K, fn: Listener<Events[K]>): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn as Listener<never>);
    return () => {
      set.delete(fn as Listener<never>);
    };
  }

  emit<K extends keyof Events>(type: K, ...args: EmitArgs<Events[K]>): void {
    const set = this.listeners.get(type);
    if (!set) return;
    // Copy: a listener may unsubscribe (or subscribe) while we iterate.
    for (const fn of [...set]) (fn as Listener<Events[K] | undefined>)(args[0] as Events[K] | undefined);
  }

  clear(): void {
    this.listeners.clear();
  }
}

/** Error raised by STT/TTS adapters; `unavailable` means "try the next provider". */
export class VoiceProviderError extends Error {
  constructor(
    public readonly kind: 'unavailable' | 'transient',
    message: string,
  ) {
    super(message);
    this.name = 'VoiceProviderError';
  }
}

export interface AdapterError {
  kind: 'unavailable' | 'transient';
  message: string;
}

/** The subset of WebSocket the adapters use (lets tests inject a scripted socket). */
export interface SocketLike {
  readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string, protocols?: string[]) => SocketLike;

export const browserSocket: SocketFactory = (url, protocols) =>
  (protocols ? new WebSocket(url, protocols) : new WebSocket(url)) as unknown as SocketLike;

export const SOCKET_OPEN = 1;
