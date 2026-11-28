/**
 * Provider choice and fallback (docs/VOICE-V3.md §2). The server picks from the
 * configured keys; the client remembers what failed on THIS device, asks again
 * with `exclude`, and falls back to the browser's own speech APIs when the
 * server has nothing (or cannot be reached). Pure: transport and clock injected.
 */
import {
  STT_PROVIDER_ORDER,
  TTS_PROVIDER_ORDER,
  type SttGrant,
  type SttProviderId,
  type TtsGrant,
  type TtsProviderId,
  type VoiceGrants,
  type VoiceTokenRequest,
} from './contract';

export interface VoicePrefs {
  stt: SttProviderId | 'auto';
  tts: TtsProviderId | 'auto';
  /** ElevenLabs voice id (src/lib/voices.ts). */
  elevenLabsVoice: string;
  /** Deepgram model id, e.g. aura-2-thalia-en. */
  deepgramVoice: string;
  /** Speaking speed multiplier (1 = normal). */
  speed: number;
  /** "Interrupt by voice". */
  voiceInterrupt: boolean;
  /** "Instant commands" → `voice.reflex`. */
  reflex: boolean;
  /** "Auto-pause when idle" in ms; 0 = never. */
  idlePauseMs: number;
}

export const STT_LABELS: Record<SttProviderId, string> = {
  'deepgram-flux': 'Deepgram Flux',
  'elevenlabs-scribe': 'ElevenLabs Scribe',
  webspeech: "the browser's speech recognition",
};

export const TTS_LABELS: Record<TtsProviderId, string> = {
  elevenlabs: 'ElevenLabs',
  'deepgram-aura': 'Deepgram',
  webspeech: 'the system voice',
};

/** First provider in `order` that has not failed and is on offer. */
export function nextProvider<T extends string>(order: readonly T[], excluded: ReadonlySet<T>, available?: readonly T[]): T | null {
  for (const id of order) {
    if (excluded.has(id)) continue;
    if (available && !available.includes(id)) continue;
    return id;
  }
  return null;
}

/** The single `ttsVoice` preference: the Deepgram voice once ElevenLabs is out of the picture. */
export function ttsVoiceFor(prefs: VoicePrefs, excludedTts: ReadonlySet<TtsProviderId>): string | undefined {
  if (prefs.tts === 'webspeech') return undefined;
  if (prefs.tts === 'deepgram-aura' || excludedTts.has('elevenlabs')) return prefs.deepgramVoice;
  return prefs.elevenLabsVoice;
}

export function fallbackNotice(kind: 'stt' | 'tts', from: SttProviderId | TtsProviderId | null, to: SttProviderId | TtsProviderId | null, reason?: string): string {
  const why = reason ? ` (${reason})` : '';
  if (kind === 'stt') {
    const fromLabel = from ? STT_LABELS[from as SttProviderId] : 'Speech recognition';
    if (!to) return `${fromLabel} isn't available${why}. You can still type.`;
    return `${fromLabel} isn't available${why} — listening with ${STT_LABELS[to as SttProviderId]} instead.`;
  }
  const fromLabel = from ? `${TTS_LABELS[from as TtsProviderId]} voice` : 'The voice';
  if (!to) return `${fromLabel} isn't available${why} — replies are shown as text.`;
  return `${fromLabel} isn't available${why} — speaking with ${TTS_LABELS[to as TtsProviderId]} instead.`;
}

export interface BrokerDeps {
  /** `attempt` > 0 is a retry: the transport refreshes the ID token before asking again. */
  fetchGrants(request: VoiceTokenRequest, attempt: number): Promise<VoiceGrants>;
  sessionId: string;
  prefs(): VoicePrefs;
  threadId(): string | undefined;
  /** What this browser can do without any vendor. */
  local(): { stt: boolean; tts: boolean; lang: string };
  now(): number;
  /** Backoff between token-route tries (tests inject an instant one). */
  sleep?(ms: number): Promise<void>;
}

/** The token route is tried this many times before the browser's own speech takes over… */
export const ROUTE_TRIES = 3;
/** …with these pauses in between. */
export const ROUTE_BACKOFF_MS = [300, 900];

export interface BrokerResult {
  stt?: SttGrant;
  tts?: TtsGrant;
  /** Server notes + local fallbacks, to show once. */
  notes: string[];
  /** The token route itself failed. */
  routeError?: string;
}

/** A spare grant is only worth holding if it outlives the next few minutes (ElevenLabs: 15 min; Deepgram JWT: 60 s). */
const SPARE_MIN_LIFETIME_MS = 5 * 60_000;
const SPARE_SAFETY_MS = 30_000;

export class GrantBroker {
  private excluded = { stt: new Set<SttProviderId>(), tts: new Set<TtsProviderId>() };
  private spare: { grant: TtsGrant; key: string } | null = null;
  private minting = false;

  constructor(private readonly deps: BrokerDeps) {}

  get excludedStt(): ReadonlySet<SttProviderId> {
    return this.excluded.stt;
  }

  get excludedTts(): ReadonlySet<TtsProviderId> {
    return this.excluded.tts;
  }

  exclude(kind: 'stt', provider: SttProviderId): void;
  exclude(kind: 'tts', provider: TtsProviderId): void;
  exclude(kind: 'stt' | 'tts', provider: SttProviderId | TtsProviderId): void {
    if (kind === 'stt') this.excluded.stt.add(provider as SttProviderId);
    else {
      this.excluded.tts.add(provider as TtsProviderId);
      if (this.spare?.grant.provider === provider) this.spare = null;
    }
  }

  /** A new session start (Reconnect, changed settings): give every provider another chance. */
  reset(): void {
    this.excluded.stt.clear();
    this.excluded.tts.clear();
    this.spare = null;
  }

  buildRequest(want: Array<'stt' | 'tts'>): VoiceTokenRequest {
    const prefs = this.deps.prefs();
    const request: VoiceTokenRequest = {
      sessionId: this.deps.sessionId,
      want,
      prefer: { stt: prefs.stt, tts: prefs.tts, ttsVoice: ttsVoiceFor(prefs, this.excluded.tts), ttsSpeed: prefs.speed },
    };
    const threadId = this.deps.threadId();
    if (threadId) request.threadId = threadId;
    if (this.excluded.stt.size || this.excluded.tts.size) {
      request.exclude = { stt: [...this.excluded.stt], tts: [...this.excluded.tts] };
    }
    return request;
  }

  /**
   * Grants for `want`. A failing token route is retried (ROUTE_TRIES, backoff,
   * fresh ID token) before the local fallback is handed out — with `routeError`
   * set, so the caller can say so and keep trying in the background.
   */
  async request(want: Array<'stt' | 'tts'>, tries: number = ROUTE_TRIES): Promise<BrokerResult> {
    let grants: VoiceGrants | null = null;
    let routeError: string | undefined;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 0; attempt < tries; attempt++) {
      try {
        grants = await this.deps.fetchGrants(this.buildRequest(want), attempt);
        routeError = undefined;
        break;
      } catch (e) {
        routeError = e instanceof Error ? e.message : String(e);
        if (attempt < tries - 1) await sleep(ROUTE_BACKOFF_MS[Math.min(attempt, ROUTE_BACKOFF_MS.length - 1)]);
      }
    }
    const result: BrokerResult = { notes: [...(grants?.notes ?? [])], routeError };
    if (want.includes('stt')) result.stt = this.pickStt(grants);
    if (want.includes('tts')) result.tts = this.pickTts(grants);
    return result;
  }

  /** A valid pre-minted TTS grant for the current voice settings, if we hold one. */
  takeSpareTts(): TtsGrant | null {
    const spare = this.spare;
    this.spare = null;
    if (!spare || spare.key !== this.spareKey() || this.excluded.tts.has(spare.grant.provider)) return null;
    if (spare.grant.provider !== 'webspeech' && spare.grant.expiresAt - this.deps.now() < SPARE_SAFETY_MS) return null;
    return spare.grant;
  }

  /** After a TTS grant was used: mint the next one in the background so a reconnect is instant. */
  premintTts(used: TtsGrant): void {
    if (used.provider === 'webspeech' || this.minting || this.spare) return;
    if (used.expiresAt - this.deps.now() < SPARE_MIN_LIFETIME_MS) return;
    this.minting = true;
    const key = this.spareKey();
    void this.request(['tts'])
      .then((r) => {
        if (r.tts && r.tts.provider === used.provider) this.spare = { grant: r.tts, key };
      })
      .finally(() => {
        this.minting = false;
      });
  }

  private spareKey(): string {
    const p = this.deps.prefs();
    return [p.tts, p.elevenLabsVoice, p.deepgramVoice, p.speed].join('|');
  }

  private pickStt(grants: VoiceGrants | null): SttGrant | undefined {
    const local = this.deps.local();
    const g = grants?.stt;
    if (g && !this.excluded.stt.has(g.provider) && (g.provider !== 'webspeech' || local.stt)) return g;
    if (local.stt && !this.excluded.stt.has('webspeech')) return { provider: 'webspeech', lang: local.lang };
    return undefined;
  }

  private pickTts(grants: VoiceGrants | null): TtsGrant | undefined {
    const local = this.deps.local();
    const g = grants?.tts;
    if (g && !this.excluded.tts.has(g.provider) && (g.provider !== 'webspeech' || local.tts)) return g;
    if (local.tts && !this.excluded.tts.has('webspeech')) return { provider: 'webspeech', lang: local.lang, rate: this.deps.prefs().speed };
    return undefined;
  }
}

export const PROVIDER_ORDER = { stt: STT_PROVIDER_ORDER, tts: TTS_PROVIDER_ORDER } as const;
