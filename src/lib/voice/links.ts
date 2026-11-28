/**
 * The live STT and TTS connections of a session: connect with grants, fall back
 * to the next provider when one is unavailable (with a notice, once), reconnect
 * a dropped STT socket with backoff, and reopen the TTS socket on demand with a
 * pre-minted grant. No React, no audio graph — the engine wires the events.
 */
import type { SttGrant, SttProviderId, TtsGrant, TtsProviderId } from './contract';
import type { VoiceProviderError } from './emitter';
import { GrantBroker, fallbackNotice } from './providers';
import { createSttAdapter, type SttAdapter, type SttEndOfTurn, type SttInterim } from './stt';
import type { TraceFn } from './trace';
import { createTtsAdapter, type TtsAdapter, type TtsAudio, type TtsMark } from './tts';

export interface LinkHandlers {
  sttInterim(e: SttInterim): void;
  sttEndOfTurn(e: SttEndOfTurn): void;
  /** A new STT connection is replacing a dropped one (keep what was heard). */
  sttReplaced(): void;
  /** STT is connected (again): the provider may have changed. */
  sttReady(provider: SttProviderId): void;
  /** No speech recognition is possible on this device right now. */
  sttFailed(message: string): void;
  ttsAudio(e: TtsAudio): void;
  ttsMark(e: TtsMark): void;
  ttsUtteranceDone(id: string): void;
  /** The TTS connection died or was replaced: unfinished speech must be re-fed. */
  ttsLost(): void;
  ttsReady(provider: TtsProviderId, grant: TtsGrant): void;
  /** No voice at all: captions only. */
  ttsSilent(): void;
  /** Shown once per `key` in the transcript. */
  notice(key: string, text: string): void;
}

export interface LinkDeps {
  broker: GrantBroker;
  handlers: LinkHandlers;
  trace: TraceFn;
  createStt?: (grant: SttGrant) => SttAdapter;
  createTts?: (grant: TtsGrant) => TtsAdapter;
}

const STT_BACKOFF_MS = [0, 300, 800, 2000, 4000];
/** A socket that opens and drops again this fast, twice in a row, is treated as unavailable. */
const QUICK_DROP_MS = 3000;

/** A short, human reason for a notice ("payment required"), from whatever the provider said. */
export function reasonOf(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (/payment|paid.?plan|subscription/i.test(message)) return 'payment required';
  if (/quota|rate.?limit|resource_exhausted/i.test(message)) return 'quota used up';
  if (/unauthor|forbidden|invalid.?(api|token)|expired/i.test(message)) return 'not authorised';
  if (/did not answer|could not connect|closed the connection|keeps dropping|could not open/i.test(message)) return 'connection failed';
  const trimmed = message.replace(/^[^:]{0,40}:\s*/, '');
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}…` : trimmed;
}

export class ProviderLinks {
  stt: SttAdapter | null = null;
  tts: TtsAdapter | null = null;
  private sttUnsub: Array<() => void> = [];
  private ttsUnsub: Array<() => void> = [];
  private generation = 0;
  private sttAttempts = 0;
  private sttProvider: SttProviderId | null = null;
  private sttOpenedAt = 0;
  private sttQuickDrops = 0;
  private sttTimer: ReturnType<typeof setTimeout> | null = null;
  private ttsConnecting: Promise<void> | null = null;
  private ttsGaveUp = false;

  constructor(private readonly deps: LinkDeps) {}

  /** Grants for both layers, then both sockets in parallel. */
  async open(): Promise<void> {
    this.generation += 1;
    const gen = this.generation;
    this.sttAttempts = 0;
    this.ttsGaveUp = false;
    const grants = await this.deps.broker.request(['stt', 'tts']);
    if (gen !== this.generation) return;
    this.report(grants.notes, grants.routeError);
    await Promise.all([this.connectStt(grants.stt, gen), this.trackTts(this.connectTts(grants.tts, gen))]);
  }

  close(): void {
    this.generation += 1;
    if (this.sttTimer) clearTimeout(this.sttTimer);
    this.sttTimer = null;
    this.dropStt();
    this.dropTts();
    this.ttsConnecting = null;
  }

  /** Text went in, no audio came out: treat the voice as unavailable and move to the next one. */
  ttsStalled(): void {
    const provider = this.tts?.provider;
    if (provider) void this.trackTts(this.failoverTts(provider, 'no audio'));
  }

  /** Only the voice settings changed: replace the TTS connection. */
  async reopenTts(): Promise<void> {
    this.dropTts();
    this.deps.handlers.ttsLost();
    this.ttsGaveUp = false;
    await this.ensureTts();
  }

  /** Only the recognition settings changed: replace the STT connection. */
  async reopenStt(): Promise<void> {
    const gen = this.generation;
    this.dropStt();
    this.deps.handlers.sttReplaced();
    const grants = await this.deps.broker.request(['stt']);
    if (gen === this.generation) await this.connectStt(grants.stt, gen);
  }

  /** Make sure a TTS socket is open (pre-minted grant when we hold one). Safe to call often. */
  ensureTts(): Promise<void> {
    if (this.tts?.ready || this.ttsGaveUp) return Promise.resolve();
    if (this.ttsConnecting) return this.ttsConnecting;
    const gen = this.generation;
    const run = async (): Promise<void> => {
      const spare = this.deps.broker.takeSpareTts();
      const grant = spare ?? (await this.deps.broker.request(['tts'])).tts;
      if (gen !== this.generation) return;
      this.dropTts();
      await this.connectTts(grant, gen);
    };
    return this.trackTts(run());
  }

  /** One TTS (re)connect at a time: `ensureTts` joins whatever is already in flight. */
  private trackTts(operation: Promise<void>): Promise<void> {
    const tracked = operation.finally(() => {
      if (this.ttsConnecting === tracked) this.ttsConnecting = null;
    });
    this.ttsConnecting = tracked;
    return tracked;
  }

  // ── STT ────────────────────────────────────────────────────────────────────

  private async connectStt(grant: SttGrant | undefined, gen: number): Promise<void> {
    const { handlers, trace } = this.deps;
    if (gen !== this.generation) return;
    if (!grant) {
      handlers.sttFailed("Speech recognition isn't available right now. You can still type.");
      return;
    }
    const adapter = (this.deps.createStt ?? createSttAdapter)(grant);
    this.sttUnsub = [
      adapter.on('interim', (e) => {
        if (this.stt !== adapter) return;
        this.sttAttempts = 0;
        handlers.sttInterim(e);
      }),
      adapter.on('endOfTurn', (e) => {
        if (this.stt === adapter) handlers.sttEndOfTurn(e);
      }),
      adapter.on('error', (e) => {
        trace('stt_error', { provider: grant.provider, kind: e.kind, message: e.message });
        if (this.stt === adapter && e.kind === 'unavailable') void this.failoverStt(grant.provider, reasonOf(e.message));
      }),
      adapter.on('close', (e) => {
        if (this.stt === adapter && !e.expected) this.scheduleSttReconnect();
      }),
    ];
    try {
      await adapter.connect(grant);
    } catch (e) {
      this.sttUnsub.forEach((off) => off());
      this.sttUnsub = [];
      adapter.close();
      if (gen !== this.generation) return;
      const kind = (e as VoiceProviderError).kind ?? 'unavailable';
      trace('stt_connect_failed', { provider: grant.provider, kind, message: reasonOf(e) });
      await this.failoverStt(grant.provider, reasonOf(e), gen);
      return;
    }
    if (gen !== this.generation || this.stt) {
      adapter.close(); // the session moved on, or another (re)connect won the race
      return;
    }
    this.stt = adapter;
    this.sttProvider = grant.provider;
    this.sttOpenedAt = Date.now();
    trace('provider', { kind: 'stt', provider: grant.provider });
    handlers.sttReady(grant.provider);
  }

  /** The provider cannot be used on this device now: exclude it and take the next one. */
  private async failoverStt(from: SttProviderId, reason: string, gen = this.generation): Promise<void> {
    const { broker, handlers, trace } = this.deps;
    if (gen !== this.generation || broker.excludedStt.has(from)) return;
    broker.exclude('stt', from);
    this.dropStt();
    handlers.sttReplaced();
    const grants = await broker.request(['stt']);
    if (gen !== this.generation) return;
    const to = grants.stt?.provider ?? null;
    trace('provider_switch', { kind: 'stt', from, to, reason });
    handlers.notice(`stt:${from}`, fallbackNotice('stt', from, to, reason));
    await this.connectStt(grants.stt, gen);
  }

  /** The socket dropped mid-session: fresh grant, same provider if it still works, with backoff. */
  private scheduleSttReconnect(): void {
    const { handlers, broker, trace } = this.deps;
    const gen = this.generation;
    const provider = this.sttProvider;
    this.sttQuickDrops = Date.now() - this.sttOpenedAt < QUICK_DROP_MS ? this.sttQuickDrops + 1 : 0;
    if (provider && this.sttQuickDrops >= 2) {
      this.sttQuickDrops = 0;
      void this.failoverStt(provider, 'connection failed');
      return;
    }
    this.dropStt();
    handlers.sttReplaced();
    if (this.sttAttempts >= STT_BACKOFF_MS.length) {
      handlers.sttFailed('Lost the connection to speech recognition.');
      return;
    }
    const delay = STT_BACKOFF_MS[this.sttAttempts];
    this.sttAttempts += 1;
    trace('stt_reconnect', { attempt: this.sttAttempts, delay });
    this.sttTimer = setTimeout(() => {
      this.sttTimer = null;
      void broker.request(['stt']).then((grants) => this.connectStt(grants.stt, gen));
    }, delay);
  }

  private dropStt(): void {
    this.sttUnsub.forEach((off) => off());
    this.sttUnsub = [];
    const adapter = this.stt;
    this.stt = null;
    adapter?.close();
  }

  // ── TTS ────────────────────────────────────────────────────────────────────

  private async connectTts(grant: TtsGrant | undefined, gen: number): Promise<void> {
    const { handlers, broker, trace } = this.deps;
    if (gen !== this.generation) return;
    if (!grant) {
      this.ttsGaveUp = true;
      handlers.ttsSilent();
      return;
    }
    const adapter = (this.deps.createTts ?? createTtsAdapter)(grant);
    this.ttsUnsub = [
      adapter.on('audio', (e) => {
        if (this.tts === adapter) handlers.ttsAudio(e);
      }),
      adapter.on('mark', (e) => {
        if (this.tts === adapter) handlers.ttsMark(e);
      }),
      adapter.on('utteranceDone', (id) => {
        if (this.tts === adapter) handlers.ttsUtteranceDone(id);
      }),
      adapter.on('error', (e) => {
        trace('tts_error', { provider: grant.provider, kind: e.kind, message: e.message });
        if (this.tts === adapter && e.kind === 'unavailable') void this.trackTts(this.failoverTts(grant.provider, reasonOf(e.message)));
      }),
      adapter.on('close', (e) => {
        if (this.tts !== adapter || e.expected) return;
        // Idle timeout or network drop: reopen lazily (ensureTts) — unfinished speech is re-fed then.
        this.dropTts();
        handlers.ttsLost();
      }),
    ];
    // The adapter must be reachable before `connect` resolves: providers answer "payment required" on the open socket.
    const previous = this.tts;
    this.tts = adapter;
    previous?.close();
    try {
      await adapter.connect(grant);
    } catch (e) {
      if (this.tts === adapter) this.dropTts();
      if (gen !== this.generation) return;
      trace('tts_connect_failed', { provider: grant.provider, message: reasonOf(e) });
      await this.failoverTts(grant.provider, reasonOf(e), gen);
      return;
    }
    if (gen !== this.generation || this.tts !== adapter) {
      if (this.tts !== adapter) adapter.close();
      return;
    }
    trace('provider', { kind: 'tts', provider: grant.provider });
    handlers.ttsReady(grant.provider, grant);
    broker.premintTts(grant);
  }

  private async failoverTts(from: TtsProviderId, reason: string, gen = this.generation): Promise<void> {
    const { broker, handlers, trace } = this.deps;
    if (gen !== this.generation || broker.excludedTts.has(from)) return;
    broker.exclude('tts', from);
    this.dropTts();
    handlers.ttsLost();
    const grants = await broker.request(['tts']);
    if (gen !== this.generation) return;
    const to = grants.tts?.provider ?? null;
    trace('provider_switch', { kind: 'tts', from, to, reason });
    handlers.notice(`tts:${from}`, fallbackNotice('tts', from, to, reason));
    await this.connectTts(grants.tts, gen);
  }

  private dropTts(): void {
    this.ttsUnsub.forEach((off) => off());
    this.ttsUnsub = [];
    const adapter = this.tts;
    this.tts = null;
    adapter?.close();
  }

  private report(notes: string[], routeError: string | undefined): void {
    for (const note of notes) this.deps.handlers.notice(`note:${note}`, note);
    if (routeError) this.deps.handlers.notice('route', `Voice services couldn't be reached (${reasonOf(routeError)}) — using this browser's own speech.`);
  }
}
