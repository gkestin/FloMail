/**
 * Event fan-out from the brain to the screen.
 *
 * - SseSink: every turn, text and voice (`POST /api/agent/turn`), streams
 *   `data: <json>\n\n` in emission order.
 * - CollectSink: button actions (`POST /api/agent/action`) return their events as JSON.
 * Voice v3 does not relay turn events through Firestore (docs/VOICE-V3.md).
 */
import 'server-only';
import type { UIEvent } from './types';

export interface EventSink {
  emit(event: UIEvent): void;
  /** Waits for buffered writes to land. */
  flush(): Promise<void>;
  /** Releases the transport (closes the SSE stream). */
  close(): Promise<void>;
}

/** An SSE comment: keeps the connection visibly alive without being an event (parsers skip lines that start with ":"). */
export const SSE_KEEP_ALIVE = ': keep-alive\n\n';
export const SSE_KEEP_ALIVE_MS = 10_000;

export class SseSink implements EventSink {
  private readonly encoder = new TextEncoder();
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private heartbeat: ReturnType<typeof setTimeout> | null = null;
  private heartbeatMs = 0;

  constructor(private readonly writer: WritableStreamDefaultWriter<Uint8Array>) {}

  private write(text: string): void {
    this.chain = this.chain.then(() => this.writer.write(this.encoder.encode(text))).catch(() => undefined);
    this.armHeartbeat();
  }

  emit(event: UIEvent): void {
    if (this.closed) return;
    this.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  /**
   * While the stream is open and nothing was written for `everyMs`, write a
   * keep-alive comment (the model is thinking, Gmail is slow, the turn waits
   * for the previous one). Every write — event or comment — restarts the clock.
   */
  startHeartbeat(everyMs: number = SSE_KEEP_ALIVE_MS): void {
    this.heartbeatMs = everyMs;
    this.armHeartbeat();
  }

  private armHeartbeat(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.heartbeat = null;
    if (this.closed || this.heartbeatMs <= 0) return;
    this.heartbeat = setTimeout(() => {
      if (!this.closed) this.write(SSE_KEEP_ALIVE);
    }, this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  flush(): Promise<void> {
    return this.chain;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.heartbeat = null;
    await this.chain;
    try {
      await this.writer.close();
    } catch {
      /* already closed */
    }
  }
}

/** Builds a Response whose body is an SSE stream fed by the returned sink. */
export function createSseResponse(): { response: Response; sink: SseSink } {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const sink = new SseSink(stream.writable.getWriter());
  sink.startHeartbeat();
  const response = new Response(stream.readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
  return { response, sink };
}

/** Collects events in memory (used by /api/agent/action to return them as JSON). */
export class CollectSink implements EventSink {
  readonly events: UIEvent[] = [];

  emit(event: UIEvent): void {
    this.events.push(event);
  }

  async flush(): Promise<void> {
    /* nothing buffered */
  }

  async close(): Promise<void> {
    /* nothing to release */
  }
}
