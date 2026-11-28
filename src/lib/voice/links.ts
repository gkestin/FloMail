/**
 * The live STT and TTS connections of a session: connect with grants, fall back
 * to the next provider when one is unavailable (with a notice, once), reconnect
 * a dropped STT socket with backoff, and reopen the TTS socket — at once while
 * speech is owed, otherwise on demand with a pre-minted grant. When the token
 * route itself is down the browser's own speech takes over WITH a notice, and
 * the route is asked again every 30 s; the session moves back to the server's
 * providers between turns. No React, no audio graph — the engine wires the events.
 */
import type { SttGrant, SttProviderId, TtsGrant, TtsProviderId } from './contract';
import type { VoiceProviderError } from './emitter';
import { GrantBroker, fallbackNotice, type BrokerResult } from './providers';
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
  /** Text is waiting to be spoken: a lost voice connection is replaced immediately. */
  speechOwed(): boolean;
  /** Nobody is talking and no turn is in flight: providers may be switched without anyone noticing. */
  idle(): boolean;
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
/** While the token route is down it is asked again this often. */
export const ROUTE_RECOVERY_MS = 30_000;
/** The route is back but a turn is in flight: look again this soon. */
const RECOVERY_BUSY_MS = 2000;

/** A short, human reason for a notice ("payment required"), from whatever the provider said. */
export function reasonOf(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (/payment|paid.?plan|subscription/i.test(message)) return 'payment required';
  if (/quota|rate.?limit|resource_exhausted/i.test(message)) return 'quota used up';
  if (/unauthor|forbidden|invalid.?(api|token)|expired/i.test(message)) return 'not authorised';
  // …including what browsers say when a fetch never reaches the server (Chrome / Safari / Firefox).
  if (/did not answer|could not connect|closed the connection|keeps dropping|could not open|failed to fetch|load failed|networkerror/i.test(message)) return 'connection failed';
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
  /** The token route failed: the session runs on whatever the browser has until it answers again. */
  private routeDown = false;
  private routeEpoch = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: LinkDeps) {}

  /** True while the session runs on local fallbacks because the token route cannot be reached. */
  get degraded(): boolean {
    return this.routeDown;
  }

  /** Grants for both layers, then both sockets in parallel. */
  open(): Promise<void> {
    this.generation += 1;
    const gen = this.generation;
    this.sttAttempts = 0;
    this.ttsGaveUp = false;
    this.routeDown = false;
    const run = async (): Promise<void> => {
      const grants = await this.grants(['stt', 'tts'], gen);
      if (gen !== this.generation) return;
      await Promise.all([this.connectStt(grants.stt, gen), this.connectTts(grants.tts, gen)]);
    };
    // Tracked as the TTS connect in flight: `ensureTts` joins it instead of opening a second socket.
    return this.trackTts(run());
  }

  close(): void {
    this.generation += 1;
    if (this.sttTimer) clearTimeout(this.sttTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.sttTimer = null;
    this.recoveryTimer = null;
    this.routeDown = false;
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
    const grants = await this.grants(['stt'], gen);
    if (gen === this.generation) await this.connectStt(grants.stt, gen);
  }

  /** Make sure a TTS socket is open (pre-minted grant when we hold one). Safe to call often. */
  ensureTts(): Promise<void> {
    if (this.tts?.ready || this.ttsGaveUp) return Promise.resolve();
    if (this.ttsConnecting) return this.ttsConnecting;
    const gen = this.generation;
    const run = async (): Promise<void> => {
      const spare = this.deps.broker.takeSpareTts();
      const grant = spare ?? (await this.grants(['tts'], gen)).tts;
      if (gen !== this.generation) return;
      this.dropTts();
      await this.connectTts(grant, gen);
    };
    return this.trackTts(run());
  }

  /**
   * The token route was down: ask it once more. When it answers, move to the
   * providers it offers — only while nobody is talking and no turn is in flight.
   */
  async recover(): Promise<void> {
    const { broker, handlers, trace } = this.deps;
    const gen = this.generation;
    if (!this.routeDown) return;
    if (!handlers.idle()) return this.scheduleRecovery(RECOVERY_BUSY_MS);
    const result = await broker.request(['stt', 'tts'], 1);
    if (gen !== this.generation || !this.routeDown) return;
    if (result.routeError) {
      trace('route_retry', { ok: false, reason: reasonOf(result.routeError) });
      return this.scheduleRecovery(ROUTE_RECOVERY_MS);
    }
    // A turn started while we were asking: these grants are short-lived, so ask again right after it.
    if (!handlers.idle()) return this.scheduleRecovery(RECOVERY_BUSY_MS);
    this.routeDown = false;
    this.routeEpoch += 1;
    const stt = result.stt && result.stt.provider !== this.sttProvider ? result.stt : undefined;
    const tts = result.tts && result.tts.provider !== this.tts?.provider ? result.tts : undefined;
    trace('route_retry', { ok: true, stt: stt?.provider ?? null, tts: tts?.provider ?? null });
    handlers.notice(`route-back:${this.routeEpoch}`, 'Voice services are back.');
    const work: Array<Promise<void>> = [];
    if (stt) {
      this.dropStt();
      handlers.sttReplaced();
      work.push(this.connectStt(stt, gen));
    }
    if (tts) {
      this.dropTts();
      handlers.ttsLost();
      this.ttsGaveUp = false;
      work.push(this.trackTts(this.connectTts(tts, gen)));
    }
    await Promise.all(work);
  }

  private scheduleRecovery(delay: number): void {
    if (this.recoveryTimer || !this.routeDown) return;
    const gen = this.generation;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (gen === this.generation) void this.recover();
    }, delay);
  }

  /** Every grant request of the session goes through here: a route failure is never silent. */
  private async grants(want: Array<'stt' | 'tts'>, gen: number): Promise<BrokerResult> {
    const result = await this.deps.broker.request(want);
    if (gen !== this.generation) return result;
    for (const note of result.notes) this.deps.handlers.notice(`note:${note}`, note);
    if (result.routeError) {
      this.deps.trace('route_error', { want, reason: reasonOf(result.routeError) });
      this.deps.handlers.notice(`route:${this.routeEpoch}`, `Voice services couldn't be reached (${reasonOf(result.routeError)}) — using this browser's own speech for now.`);
      this.routeDown = true;
      this.scheduleRecovery(ROUTE_RECOVERY_MS);
    }
    return result;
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
    const grants = await this.grants(['stt'], gen);
    if (gen !== this.generation) return;
    const to = grants.stt?.provider ?? null;
    trace('provider_switch', { kind: 'stt', from, to, reason });
    handlers.notice(`stt:${from}`, fallbackNotice('stt', from, to, reason));
    await this.connectStt(grants.stt, gen);
  }

  /** The socket dropped mid-session: fresh grant, same provider if it still works, with backoff. */
  private scheduleSttReconnect(): void {
    const { handlers, trace } = this.deps;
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
      void this.grants(['stt'], gen).then((grants) => this.connectStt(grants.stt, gen));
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
        // Idle timeout or network drop. Unfinished speech goes to the next connection: opened now
        // when text is waiting, otherwise lazily (ensureTts, when the user starts talking).
        this.dropTts();
        handlers.ttsLost();
        if (handlers.speechOwed()) void this.ensureTts();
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
    const grants = await this.grants(['tts'], gen);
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
}
