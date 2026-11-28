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

export class SseSink implements EventSink {
  private readonly encoder = new TextEncoder();
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly writer: WritableStreamDefaultWriter<Uint8Array>) {}

  emit(event: UIEvent): void {
    if (this.closed) return;
    const line = `data: ${JSON.stringify(event)}\n\n`;
    this.chain = this.chain.then(() => this.writer.write(this.encoder.encode(line))).catch(() => undefined);
  }

  flush(): Promise<void> {
    return this.chain;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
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
