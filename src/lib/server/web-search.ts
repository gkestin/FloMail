/**
 * Web search (Tavily) as a plain server function, shared by /api/search and the
 * chat agent loop (/api/ai/chat/stream) so the agent never has to call its own
 * HTTP routes (and therefore needs no internal auth).
 */
import 'server-only';

const TAVILY_API_URL = 'https://api.tavily.com/search';

interface TavilyResult {
  title: string;
  url: string;
  content: string;
  score: number;
}

interface TavilyResponse {
  query: string;
  results?: TavilyResult[];
  answer?: string;
}

export interface WebSearchResultItem {
  rank: number;
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResult {
  query: string;
  answer: string | null;
  results: WebSearchResultItem[];
}

export class WebSearchError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'WebSearchError';
  }
}

export async function webSearch(query: string): Promise<WebSearchResult> {
  const tavilyApiKey = process.env.TAVILY_API_KEY;
  if (!tavilyApiKey) {
    console.warn('[WebSearch] TAVILY_API_KEY not configured');
    return {
      query,
      answer: 'Web search is not configured. Please add TAVILY_API_KEY to environment variables.',
      results: [],
    };
  }

  console.log('[WebSearch] Searching for:', query);

  const response = await fetch(TAVILY_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: tavilyApiKey,
      query,
      search_depth: 'basic',
      include_answer: true,
      include_raw_content: false,
      max_results: 5,
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error('[WebSearch] Tavily API error:', response.status, errorText);
    throw new WebSearchError(response.status, `Search failed: ${response.status}`);
  }

  const data = (await response.json()) as TavilyResponse;
  console.log('[WebSearch] Got', data.results?.length || 0, 'results');

  return {
    query: data.query ?? query,
    answer: data.answer || null,
    results: (data.results || []).map((r, i) => ({
      rank: i + 1,
      title: r.title,
      url: r.url,
      snippet: r.content?.slice(0, 500) || '',
    })),
  };
}

/** Formats a search result as the text block handed back to the LLM tool loop. */
export function formatWebSearchForLlm(query: string, data: WebSearchResult): string {
  let resultText = `Web search results for "${query}":\n\n`;
  if (data.answer) resultText += `Summary: ${data.answer}\n\n`;
  if (data.results.length > 0) {
    resultText += 'Sources:\n';
    for (const result of data.results) {
      resultText += `\n${result.rank}. ${result.title}\n   URL: ${result.url}\n   ${result.snippet}\n`;
    }
  } else {
    resultText += 'No results found.';
  }
  return resultText;
}

// ---------------------------------------------------------------------------
// The voice agent's web provider layer (docs/VOICE-TOOLS.md §4.1, §13.1, §13.24).
// ONE implementation the agent's web tools use: Tavily `fast` (the key that exists);
// Exa `fast` first when EXA_API_KEY is set (the seam — no hedging in v1); no provider
// "answer" (include_answer off: the voice model phrases it and the untrusted wrapper
// stays); ≤ 5 results × 600 characters; an in-memory LRU cache per instance.
// ---------------------------------------------------------------------------

export interface WebHit {
  title: string;
  url: string;
  /** Display host ("weather.com"). */
  host: string;
  /** ISO date (YYYY-MM-DD) when the provider gives one. */
  date?: string;
  /** ≤ WEB_SNIPPET_CHARS of the page as the provider extracted it. */
  content: string;
}

export interface WebSearchOutcome {
  provider: 'tavily' | 'exa' | 'cache';
  hits: WebHit[];
}

export const WEB_MAX_RESULTS = 5;
export const WEB_SNIPPET_CHARS = 600;
const PROVIDER_TIMEOUT_MS = 8_000;
const CACHE_MAX_BYTES = 20 * 1024 * 1024;

/** How long a query's answer stays good (§4.1): live data 3 min, news 15 min, the rest a day. */
export function cacheTtlFor(query: string): number {
  if (/\b(weather|forecast|temperature|rain|snow|score|scores|game|stock|price|prices|exchange rate|traffic|delay|delayed|open now|right now)\b/i.test(query)) return 3 * 60_000;
  if (/\b(news|today|tonight|latest|breaking|this week|yesterday)\b/i.test(query)) return 15 * 60_000;
  return 24 * 3_600_000;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function isoDay(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : undefined;
}

const cache = new Map<string, { at: number; ttl: number; bytes: number; hits: WebHit[] }>();
let cacheBytes = 0;

/** Tests: an empty cache. */
export function clearWebCache(): void {
  cache.clear();
  cacheBytes = 0;
}

function cacheKey(scope: string, query: string): string {
  return `${scope}|${query.toLowerCase().replace(/\s+/g, ' ').trim()}`;
}

function remember(key: string, hits: WebHit[], ttl: number, now: number): void {
  const bytes = JSON.stringify(hits).length * 2;
  const old = cache.get(key);
  if (old) cacheBytes -= old.bytes;
  cache.delete(key);
  cache.set(key, { at: now, ttl, bytes, hits });
  cacheBytes += bytes;
  for (const [k, v] of cache) {
    if (cacheBytes <= CACHE_MAX_BYTES) break;
    cache.delete(k);
    cacheBytes -= v.bytes;
  }
}

async function tavilyFast(query: string, key: string, signal?: AbortSignal): Promise<WebHit[]> {
  const res = await fetch(TAVILY_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: key, query, search_depth: 'fast', include_answer: false, include_raw_content: false, max_results: WEB_MAX_RESULTS }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]) : AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!res.ok) throw new WebSearchError(res.status, `Search failed: ${res.status}`);
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }> };
  return (data.results || []).filter((r) => r.url).slice(0, WEB_MAX_RESULTS).map((r) => ({ title: (r.title || hostOf(r.url!)).trim(), url: r.url!, host: hostOf(r.url!), ...(isoDay(r.published_date) ? { date: isoDay(r.published_date) } : {}), content: (r.content || '').replace(/\s+/g, ' ').trim().slice(0, WEB_SNIPPET_CHARS) }));
}

async function exaFast(query: string, key: string, signal?: AbortSignal): Promise<WebHit[]> {
  const res = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ query, type: 'fast', numResults: WEB_MAX_RESULTS, contents: { text: { maxCharacters: WEB_SNIPPET_CHARS } } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]) : AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!res.ok) throw new WebSearchError(res.status, `Search failed: ${res.status}`);
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; text?: string; publishedDate?: string }> };
  return (data.results || []).filter((r) => r.url).slice(0, WEB_MAX_RESULTS).map((r) => ({ title: (r.title || hostOf(r.url!)).trim(), url: r.url!, host: hostOf(r.url!), ...(isoDay(r.publishedDate) ? { date: isoDay(r.publishedDate) } : {}), content: (r.text || '').replace(/\s+/g, ' ').trim().slice(0, WEB_SNIPPET_CHARS) }));
}

/** The agent's web search: cached, then the configured provider (Exa when keyed, else Tavily fast; Tavily on Exa errors). */
export async function searchWeb(query: string, options: { scope?: string; signal?: AbortSignal; now?: number } = {}): Promise<WebSearchOutcome> {
  const now = options.now ?? Date.now();
  const key = cacheKey(options.scope || '', query);
  const hit = cache.get(key);
  if (hit && now - hit.at < hit.ttl) {
    cache.delete(key);
    cache.set(key, hit); // most recently used last
    return { provider: 'cache', hits: hit.hits };
  }
  const exa = process.env.EXA_API_KEY;
  const tavily = process.env.TAVILY_API_KEY;
  if (!exa && !tavily) throw new WebSearchError(503, 'Web search is not configured on this server.');
  let provider: WebSearchOutcome['provider'] = 'tavily';
  let hits: WebHit[];
  if (exa) {
    try {
      hits = await exaFast(query, exa, options.signal);
      provider = 'exa';
    } catch (e) {
      if (options.signal?.aborted || !tavily) throw e;
      hits = await tavilyFast(query, tavily, options.signal);
    }
  } else hits = await tavilyFast(query, tavily!, options.signal);
  remember(key, hits, cacheTtlFor(query), now);
  return { provider, hits };
}
