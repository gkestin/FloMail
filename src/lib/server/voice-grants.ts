/**
 * Short-lived speech credentials for the browser (POST /api/voice/token,
 * docs/VOICE-V3.md §5). The long-lived DEEPGRAM_API_KEY / ELEVENLABS_API_KEY
 * never leave the server: the client gets a Deepgram JWT that lives two
 * minutes, or an ElevenLabs single-use token, plus everything it needs to open
 * the vendor socket (url, model, end-of-turn settings, keyterms).
 *
 * Provider choice: the user's preference first, then the contract's auto
 * order, skipping providers without a key and the ones the client says just
 * failed. A failed mint is skipped with a note; the browser's Web Speech API
 * is the last resort and needs no token.
 */
import 'server-only';
import type { ThreadMeta } from '@/lib/intelligence/gmail-lite';
import { DEFAULT_VOICE_ID, ELEVENLABS_TTS_MODEL } from '@/lib/voices';
import {
  NATIVE_SPEED_RANGE,
  SPEED_RANGE,
  STT_PROVIDER_ORDER,
  TTS_PROVIDER_ORDER,
  TTS_SAMPLE_RATE,
  type SttGrant,
  type SttProviderId,
  type TtsGrant,
  type TtsProviderId,
  type VoiceGrants,
  type VoiceTokenRequest,
} from '@/lib/voice/contract';

const DEEPGRAM_GRANT_URL = 'https://api.deepgram.com/v1/auth/grant';
const DEEPGRAM_TTL_SECONDS = 120;
const ELEVENLABS_TOKEN_URL = 'https://api.elevenlabs.io/v1/single-use-token';
/** ElevenLabs single-use tokens expire after 15 minutes; advertise less so the client never opens a socket with a dying one. */
const ELEVENLABS_TOKEN_TTL_MS = 10 * 60_000;
const MINT_TIMEOUT_MS = 6_000;

/** eotThreshold 0.7 = Deepgram's default (0.6 ended turns at mid-sentence pauses: half sentences sent). */
export const FLUX = { url: 'wss://api.deepgram.com/v2/listen', model: 'flux-general-en', eotThreshold: 0.7, eotTimeoutMs: 3000 } as const;
export const SCRIBE = { url: 'wss://api.elevenlabs.io/v1/speech-to-text/realtime', model: 'scribe_v3_live', vadSilenceSecs: 0.6 } as const;
export const AURA = { url: 'wss://api.deepgram.com/v1/speak', defaultModel: 'aura-2-thalia-en' } as const;
const WEBSPEECH_LANG = 'en-US';

export const MAX_KEYTERMS = 50;
export const MAX_KEYTERM_CHARS = 20;

// ---------------------------------------------------------------------------
// Pure: request parsing, provider order, keyterms
// ---------------------------------------------------------------------------

function isStt(value: unknown): value is SttProviderId {
  return (STT_PROVIDER_ORDER as readonly unknown[]).includes(value);
}

function isTts(value: unknown): value is TtsProviderId {
  return (TTS_PROVIDER_ORDER as readonly unknown[]).includes(value);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function list<T>(value: unknown, guard: (v: unknown) => v is T): T[] {
  return Array.isArray(value) ? value.filter(guard) : [];
}

/** Narrows an untrusted body to a VoiceTokenRequest (sessionId is validated by the route). */
export function parseTokenRequest(body: Record<string, unknown>, sessionId: string): VoiceTokenRequest {
  const want = list(body.want, (v): v is 'stt' | 'tts' => v === 'stt' || v === 'tts');
  const prefer = record(body.prefer);
  const exclude = record(body.exclude);
  return {
    sessionId,
    want: want.length ? [...new Set(want)] : ['stt', 'tts'],
    prefer: {
      stt: isStt(prefer.stt) ? prefer.stt : 'auto',
      tts: isTts(prefer.tts) ? prefer.tts : 'auto',
      ttsVoice: typeof prefer.ttsVoice === 'string' ? prefer.ttsVoice : undefined,
      ttsSpeed: typeof prefer.ttsSpeed === 'number' && Number.isFinite(prefer.ttsSpeed) ? clamp(prefer.ttsSpeed, SPEED_RANGE.min, SPEED_RANGE.max) : undefined,
    },
    threadId: typeof body.threadId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.threadId) ? body.threadId : undefined,
    exclude: { stt: list(exclude.stt, isStt), tts: list(exclude.tts, isTts) },
  };
}

export interface ConfiguredKeys {
  deepgram: boolean;
  elevenlabs: boolean;
}

const NEEDS_KEY: Record<SttProviderId | TtsProviderId, keyof ConfiguredKeys | null> = {
  'deepgram-flux': 'deepgram',
  'deepgram-aura': 'deepgram',
  'elevenlabs-scribe': 'elevenlabs',
  elevenlabs: 'elevenlabs',
  webspeech: null,
};

/** Providers the server can offer right now, in auto order. */
export function availableProviders<T extends SttProviderId | TtsProviderId>(order: readonly T[], keys: ConfiguredKeys): T[] {
  return order.filter((id) => {
    const key = NEEDS_KEY[id];
    return key === null || keys[key];
  });
}

/** The order in which to try: the preferred one first, then auto order; excluded ones never. */
export function planProviders<T extends SttProviderId | TtsProviderId>(order: readonly T[], keys: ConfiguredKeys, prefer: T | 'auto' | undefined, exclude: readonly T[] = []): T[] {
  const offered = availableProviders(order, keys).filter((id) => !exclude.includes(id));
  if (!prefer || prefer === 'auto' || !offered.includes(prefer)) return offered;
  return [prefer, ...offered.filter((id) => id !== prefer)];
}

/** Always taught: the app's name and the command words whose mishearing does the most harm. */
export const BASE_KEYTERMS = ['FloMail', 'archive', 'snooze', 'unsubscribe'] as const;

const NOT_NAMES = new Set(['the', 'and', 'via', 'from', 'team', 'support', 'noreply', 'reply', 'info', 'mail', 'email', 'notifications', 'notification', 'news', 'newsletter', 'hello', 'inc', 'llc', 'ltd']);

/**
 * STT keyterms (names the recogniser should get right): the words of each
 * display name, at most 50 terms of at most 20 characters, no duplicates,
 * "FloMail" and the command words (BASE_KEYTERMS) always first.
 */
export function buildKeyterms(names: readonly string[]): string[] {
  const terms: string[] = [...BASE_KEYTERMS];
  const seen = new Set(BASE_KEYTERMS.map((t) => t.toLowerCase()));
  for (const name of names) {
    for (const word of name.split(/[^\p{L}\p{N}'-]+/u)) {
      const clean = word.replace(/^['-]+|['-]+$/g, '');
      const key = clean.toLowerCase();
      if (clean.length < 3 || clean.length > MAX_KEYTERM_CHARS || /^\d+$/.test(clean) || NOT_NAMES.has(key) || seen.has(key)) continue;
      seen.add(key);
      terms.push(clean);
      if (terms.length >= MAX_KEYTERMS) return terms;
    }
  }
  return terms;
}

/** Display names worth teaching the recogniser: everyone on the open thread, and the latest sender of each queued one. */
export function keytermNames(focus: ThreadMeta | null, queued: readonly (ThreadMeta | null)[]): string[] {
  const onThread = (focus?.messages || []).flatMap((m) => [m.from, ...m.to, ...m.cc]).map((a) => a.name || '');
  const senders = queued.map((t) => t?.messages[t.messages.length - 1]?.from.name || '');
  return [...onThread, ...senders].filter(Boolean);
}

/** An ElevenLabs voice id is 20 letters/digits; anything else falls back to the default voice. */
export function elevenLabsVoiceId(preferred: string | undefined): string {
  return preferred && /^[A-Za-z0-9]{20}$/.test(preferred) ? preferred : DEFAULT_VOICE_ID;
}

export function auraModel(preferred: string | undefined): string {
  return preferred && /^aura-2-[a-z]+-en$/.test(preferred) ? preferred : AURA.defaultModel;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * The speed a TTS grant carries (docs/VOICE-V3.md §9.8, VOICE-UX §8.5): the
 * vendor's NATIVE, pitch-preserving speed — Aura's `speed` query parameter
 * (0.7–1.5), ElevenLabs' voice_settings.speed (0.7–1.2). Always present (1 when
 * nothing was asked), so the client never has to make up speed with
 * playbackRate, which changes pitch. `clamped` = the request was outside the vendor's range.
 */
export function nativeSpeed(provider: 'deepgram-aura' | 'elevenlabs', requested: number | undefined): { speed: number; clamped: boolean } {
  const { min, max } = NATIVE_SPEED_RANGE[provider];
  const asked = typeof requested === 'number' && Number.isFinite(requested) ? requested : 1;
  const speed = Math.round(clamp(asked, min, max) * 100) / 100;
  return { speed, clamped: Math.abs(speed - asked) > 1e-9 };
}

// ---------------------------------------------------------------------------
// Minting
// ---------------------------------------------------------------------------

interface Minted {
  token: string;
  expiresAt: number;
}

async function postJson(url: string, headers: Record<string, string>, body?: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return record(await res.json());
}

async function mintDeepgram(apiKey: string): Promise<Minted> {
  const data = await postJson(DEEPGRAM_GRANT_URL, { Authorization: `Token ${apiKey}` }, { ttl_seconds: DEEPGRAM_TTL_SECONDS });
  if (typeof data.access_token !== 'string') throw new Error('no access_token in the response');
  const ttl = typeof data.expires_in === 'number' ? data.expires_in : DEEPGRAM_TTL_SECONDS;
  return { token: data.access_token, expiresAt: Date.now() + ttl * 1000 };
}

async function mintElevenLabs(apiKey: string, kind: 'realtime_scribe' | 'tts_websocket'): Promise<Minted> {
  const data = await postJson(`${ELEVENLABS_TOKEN_URL}/${kind}`, { 'xi-api-key': apiKey });
  if (typeof data.token !== 'string') throw new Error('no token in the response');
  return { token: data.token, expiresAt: Date.now() + ELEVENLABS_TOKEN_TTL_MS };
}

export interface GrantEnv {
  deepgramKey?: string;
  elevenLabsKey?: string;
}

/** One Deepgram JWT serves both sockets of a request: mint it once. */
function deepgramMinter(env: GrantEnv): () => Promise<Minted> {
  let minted: Promise<Minted> | undefined;
  return () => {
    if (!env.deepgramKey) return Promise.reject(new Error('DEEPGRAM_API_KEY is not configured'));
    minted = minted || mintDeepgram(env.deepgramKey);
    return minted;
  };
}

async function sttGrant(id: SttProviderId, env: GrantEnv, deepgram: () => Promise<Minted>, keyterms: string[]): Promise<SttGrant> {
  if (id === 'webspeech') return { provider: 'webspeech', lang: WEBSPEECH_LANG };
  if (id === 'deepgram-flux') return { provider: 'deepgram-flux', ...(await deepgram()), ...FLUX, keyterms };
  if (!env.elevenLabsKey) throw new Error('ELEVENLABS_API_KEY is not configured');
  return { provider: 'elevenlabs-scribe', ...(await mintElevenLabs(env.elevenLabsKey, 'realtime_scribe')), ...SCRIBE, keyterms };
}

async function ttsGrant(id: TtsProviderId, env: GrantEnv, deepgram: () => Promise<Minted>, prefer: VoiceTokenRequest['prefer'], notes: string[]): Promise<TtsGrant> {
  const requested = prefer?.ttsSpeed;
  if (id === 'webspeech') return requested ? { provider: 'webspeech', lang: WEBSPEECH_LANG, rate: clamp(requested, 0.5, 2) } : { provider: 'webspeech', lang: WEBSPEECH_LANG };
  const native = nativeSpeed(id, requested);
  if (native.clamped && requested !== undefined) notes.push(`${PROVIDER_NAMES[id]} speaks at ${native.speed}× at most here (asked for ${requested}×).`);
  // Aura: the client opens the socket with &speed=<speed> (the vendor's own, pitch-safe rate).
  if (id === 'deepgram-aura') return { provider: 'deepgram-aura', ...(await deepgram()), url: AURA.url, model: auraModel(prefer?.ttsVoice), sampleRate: TTS_SAMPLE_RATE, speed: native.speed };
  if (!env.elevenLabsKey) throw new Error('ELEVENLABS_API_KEY is not configured');
  const voiceId = elevenLabsVoiceId(prefer?.ttsVoice);
  return {
    provider: 'elevenlabs',
    ...(await mintElevenLabs(env.elevenLabsKey, 'tts_websocket')),
    url: `wss://api.elevenlabs.io/v1/text-to-speech/${voiceId}/multi-stream-input`,
    model: ELEVENLABS_TTS_MODEL,
    voiceId,
    sampleRate: TTS_SAMPLE_RATE,
    // ElevenLabs: voice_settings.speed of every context the client opens.
    speed: native.speed,
  };
}

const PROVIDER_NAMES: Record<SttProviderId | TtsProviderId, string> = {
  'deepgram-flux': 'Deepgram Flux',
  'deepgram-aura': 'Deepgram Aura',
  'elevenlabs-scribe': 'ElevenLabs Scribe',
  elevenlabs: 'ElevenLabs',
  webspeech: 'the browser voice',
};

/** Tries the planned providers in order; the first grant wins, every failure leaves a note. */
async function firstGrant<Id extends SttProviderId | TtsProviderId, G>(plan: Id[], mint: (id: Id) => Promise<G>, notes: string[]): Promise<G | undefined> {
  for (const id of plan) {
    try {
      return await mint(id);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.warn('[voice/token] mint failed', id, reason);
      notes.push(`${PROVIDER_NAMES[id]} is unavailable right now (${reason}).`);
    }
  }
  return undefined;
}

export interface MintOptions {
  request: VoiceTokenRequest;
  env: GrantEnv;
  /** Resolved only when an STT grant with keyterms is needed (Gmail lookups). */
  keyterms: () => Promise<string[]>;
}

export async function mintGrants({ request, env, keyterms }: MintOptions): Promise<VoiceGrants> {
  const keys: ConfiguredKeys = { deepgram: !!env.deepgramKey, elevenlabs: !!env.elevenLabsKey };
  const notes: string[] = [];
  const deepgram = deepgramMinter(env);
  const sttPlan = request.want.includes('stt') ? planProviders(STT_PROVIDER_ORDER, keys, request.prefer?.stt, request.exclude?.stt) : [];
  const ttsPlan = request.want.includes('tts') ? planProviders(TTS_PROVIDER_ORDER, keys, request.prefer?.tts, request.exclude?.tts) : [];
  const termsP = sttPlan.some((id) => id !== 'webspeech') ? keyterms().catch(() => buildKeyterms([])) : Promise.resolve(buildKeyterms([]));
  const [stt, tts] = await Promise.all([
    firstGrant(sttPlan, async (id) => sttGrant(id, env, deepgram, await termsP), notes),
    firstGrant(ttsPlan, (id) => ttsGrant(id, env, deepgram, request.prefer, notes), notes),
  ]);
  return {
    ...(stt ? { stt } : {}),
    ...(tts ? { tts } : {}),
    available: { stt: availableProviders(STT_PROVIDER_ORDER, keys), tts: availableProviders(TTS_PROVIDER_ORDER, keys) },
    ...(notes.length ? { notes } : {}),
  };
}

// ---------------------------------------------------------------------------
// Who may mint, and how often (each grant is billable vendor time)
// ---------------------------------------------------------------------------

export const MINTS_PER_MINUTE = 20;
export const MINTS_PER_HOUR = 300;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * Per-user sliding-window limit, in memory (per server process: with several
 * instances the effective limit is a small multiple — still a ceiling on what
 * one account can burn).
 */
export class MintLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly perMinute: number = MINTS_PER_MINUTE,
    private readonly perHour: number = MINTS_PER_HOUR,
  ) {}

  /** Records a mint if allowed. Otherwise returns how many seconds until the next one is. */
  take(uid: string, now: number = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
    const recent = (this.hits.get(uid) || []).filter((t) => now - t < HOUR_MS);
    const lastMinute = recent.filter((t) => now - t < MINUTE_MS);
    let waitMs = 0;
    if (lastMinute.length >= this.perMinute) waitMs = lastMinute[lastMinute.length - this.perMinute] + MINUTE_MS - now;
    if (recent.length >= this.perHour) waitMs = Math.max(waitMs, recent[recent.length - this.perHour] + HOUR_MS - now);
    if (waitMs > 0) {
      this.hits.set(uid, recent);
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    recent.push(now);
    this.hits.set(uid, recent);
    return { ok: true };
  }
}

/**
 * `VOICE_ALLOWED_EMAILS`: addresses separated by commas (semicolons and spaces
 * work too — deploy.sh turns commas into semicolons, because gcloud splits its
 * own lists on commas). Unset or empty = any signed-in user.
 */
export function emailMayUseVoice(email: string, allowlist: string | undefined): boolean {
  const allowed = (allowlist || '').split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  return !allowed.length || allowed.includes(email.trim().toLowerCase());
}
