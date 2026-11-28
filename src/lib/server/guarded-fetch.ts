/**
 * The ONE door for server-side requests to URLs that came from mail or the web (docs/VOICE-TOOLS.md
 * §13.2, §13.5): page fetches (server/browse.ts) and RFC 8058 one-click unsubscribe POSTs, single
 * (unsubscribe-commit.ts) and bulk (intelligence/batch.ts). On EVERY hop: ssrf-guard's string
 * checks, and the host must RESOLVE to public addresses only; redirects are followed by hand
 * (`redirect: 'manual'`) and each new location is checked again; no cookies or credentials; a
 * hop cap and a timeout.
 *
 * Known gap: the address is checked, then fetch resolves the name again (a rebinding window of
 * milliseconds). Pinning the address needs a custom dispatcher; recorded in docs as an open risk.
 */
import 'server-only';
import { lookup } from 'node:dns/promises';
import { checkPublicHttpUrl, isPrivateIPv4, isPrivateIPv6 } from './ssrf-guard';

type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>;

let resolveHost: Lookup = (host) => lookup(host, { all: true, verbatim: true });

/** Tests: a fixed resolver (no DNS in CI). */
export function setHostResolver(fn: Lookup | null): void {
  resolveHost = fn ?? ((host) => lookup(host, { all: true, verbatim: true }));
}

const UNSUBSCRIBE_TIMEOUT_MS = 8_000;
const UNSUBSCRIBE_MAX_REDIRECTS = 3;

/** Every address the host resolves to is public. */
export async function resolvesPublic(host: string): Promise<{ ok: true } | { ok: false; reason: string; permanent: boolean }> {
  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await resolveHost(host);
  } catch (e) {
    return { ok: false, reason: `the host does not resolve (${e instanceof Error ? e.message : String(e)})`, permanent: false };
  }
  if (!addrs.length) return { ok: false, reason: 'the host does not resolve', permanent: false };
  for (const a of addrs) {
    const privateAddr = a.family === 6 ? isPrivateIPv6(a.address) : isPrivateIPv4(a.address.split('.').map(Number));
    if (privateAddr) return { ok: false, reason: 'the host resolves to a private address', permanent: true };
  }
  return { ok: true };
}

export interface GuardedFetchOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Every hop must be https (one-click unsubscribe). */
  httpsOnly?: boolean;
  /** Redirects followed (each hop checked); default 5. */
  maxRedirects?: number;
  /** Aborts the whole chain (callers add their own timeout). */
  signal?: AbortSignal;
}

export type GuardedResponse =
  | { ok: true; response: Response; url: string; hops: number }
  /** `permanent`: refused by the guard (the address, the scheme) — trying again cannot help. */
  | { ok: false; reason: string; permanent: boolean };

/**
 * fetch() with the guard on every hop. The response is the final one (a 3xx only when it has no
 * Location); its body is the caller's to read or cancel. 303 — and 301 / 302 after a POST —
 * continue as a GET without the body, as browsers do; 307 / 308 repeat the request.
 */
export async function guardedFetch(url: string, opts: GuardedFetchOptions = {}): Promise<GuardedResponse> {
  const max = opts.maxRedirects ?? 5;
  let current = url;
  let method = opts.method ?? 'GET';
  let body = opts.body;
  for (let hop = 0; hop <= max; hop++) {
    const check = checkPublicHttpUrl(current);
    if (!check.ok) return { ok: false, reason: hop ? `a redirect went to a blocked address (${check.reason})` : check.reason, permanent: true };
    if (opts.httpsOnly && check.url.protocol !== 'https:') return { ok: false, reason: hop ? 'a redirect left https' : 'only https links are used', permanent: true };
    const dns = await resolvesPublic(check.url.hostname.replace(/^\[|\]$/g, ''));
    if (!dns.ok) return { ok: false, reason: hop ? `a redirect went to a host that ${dns.reason.replace(/^the host /, '')}` : dns.reason, permanent: dns.permanent };
    let res: Response;
    try {
      res = await fetch(check.url.toString(), {
        method,
        redirect: 'manual',
        credentials: 'omit',
        ...(opts.headers ? { headers: opts.headers } : {}),
        ...(method === 'POST' && body !== undefined ? { body } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? (e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timed out' : e.message) : String(e), permanent: false };
    }
    const location = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get('location') : null;
    if (!location) return { ok: true, response: res, url: check.url.toString(), hops: hop };
    await res.body?.cancel().catch(() => undefined);
    try {
      current = new URL(location, check.url).toString();
    } catch {
      return { ok: false, reason: 'a redirect had a bad location', permanent: true };
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
    }
  }
  return { ok: false, reason: 'too many redirects', permanent: true };
}

export type GuardedResult = { ok: true; status: number } | { ok: false; status?: number; reason: string; permanent: boolean };

/**
 * RFC 8058: POST "List-Unsubscribe=One-Click" (or the header's own body) to the https URL from
 * the List-Unsubscribe header — single and bulk alike. A redirect is followed through the guard
 * (each hop https, public, checked again): the final answer decides. 2xx (or a 3xx without a
 * Location) = done; 4xx = refused for good (408 / 429 aside); 5xx / network = try again later.
 */
export async function oneClickUnsubscribe(url: string, body: string = 'List-Unsubscribe=One-Click'): Promise<GuardedResult> {
  const r = await guardedFetch(url, {
    method: 'POST',
    httpsOnly: true,
    maxRedirects: UNSUBSCRIBE_MAX_REDIRECTS,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'FloMail one-click unsubscribe (RFC 8058)' },
    body,
    signal: AbortSignal.timeout(UNSUBSCRIBE_TIMEOUT_MS),
  });
  if (!r.ok) return r;
  const status = r.response.status;
  await r.response.body?.cancel().catch(() => undefined);
  if (status >= 200 && status < 400) return { ok: true, status };
  return { ok: false, status, reason: `the list answered ${status}`, permanent: status >= 400 && status < 500 && status !== 408 && status !== 429 };
}
