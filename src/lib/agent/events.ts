/**
 * Event fan-out from the brain to the screen.
 *
 * - SseSink: text turns (`POST /api/agent/turn`) stream `data: <json>\n\n`.
 * - FirestoreSink: voice turns (ElevenLabs calls us, not the browser) write to
 *   users/{uid}/agentSessions/{id}/events; the client subscribes with onSnapshot.
 *   Partial `assistant_text` chunks are skipped there (ElevenLabs delivers the
 *   spoken text to the client itself); the final text is written.
 * - MultiSink: both at once.
 */
import 'server-only';
import { appendEvents } from './session';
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

export class FirestoreSink implements EventSink {
  private buffer: UIEvent[] = [];
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly uid: string,
    private readonly sessionId: string,
    private readonly debounceMs: number = 40,
  ) {}

  emit(event: UIEvent): void {
    if (event.type === 'assistant_text' && !event.final) return;
    this.buffer.push(event);
    if (!this.timer) this.timer = setTimeout(() => this.drain(), this.debounceMs);
  }

  private drain(): void {
    this.timer = null;
    const batch = this.buffer;
    this.buffer = [];
    if (!batch.length) return;
    this.chain = this.chain
      .then(() => appendEvents(this.uid, this.sessionId, batch))
      .catch((e) => console.error('[agent/events] firestore write failed', e));
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.drain();
    }
    await this.chain;
  }

  async close(): Promise<void> {
    await this.flush();
  }
}

export class MultiSink implements EventSink {
  constructor(private readonly sinks: EventSink[]) {}

  emit(event: UIEvent): void {
    for (const s of this.sinks) s.emit(event);
  }

  async flush(): Promise<void> {
    await Promise.all(this.sinks.map((s) => s.flush()));
  }

  async close(): Promise<void> {
    await Promise.all(this.sinks.map((s) => s.close()));
  }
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
