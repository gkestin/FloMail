/**
 * One guarded request to a URL taken from mail (docs/VOICE-TOOLS.md §13.2): the RFC 8058
 * one-click unsubscribe POST. https only; the host must RESOLVE to public addresses
 * only (a DNS check on top of ssrf-guard's string checks); redirects are never followed
 * (`redirect: 'manual'`); no cookies or credentials; a short timeout.
 *
 * Known gap: the address is checked, then fetch resolves the name again (a rebinding
 * window of milliseconds). Pinning the address needs a custom dispatcher; recorded in
 * docs as an open risk.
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

const TIMEOUT_MS = 8_000;

export type GuardedResult = { ok: true; status: number } | { ok: false; status?: number; reason: string };

/** Every address the host resolves to is public. */
export async function resolvesPublic(host: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await resolveHost(host);
  } catch (e) {
    return { ok: false, reason: `the host does not resolve (${e instanceof Error ? e.message : String(e)})` };
  }
  if (!addrs.length) return { ok: false, reason: 'the host does not resolve' };
  for (const a of addrs) {
    const privateAddr = a.family === 6 ? isPrivateIPv6(a.address) : isPrivateIPv4(a.address.split('.').map(Number));
    if (privateAddr) return { ok: false, reason: 'the host resolves to a private address' };
  }
  return { ok: true };
}

/** RFC 8058: POST "List-Unsubscribe=One-Click" to the https URL from the List-Unsubscribe header. */
export async function oneClickUnsubscribe(url: string): Promise<GuardedResult> {
  const check = checkPublicHttpUrl(url);
  if (!check.ok) return { ok: false, reason: check.reason };
  if (check.url.protocol !== 'https:') return { ok: false, reason: 'only https unsubscribe links are used' };
  const dns = await resolvesPublic(check.url.hostname.replace(/^\[|\]$/g, ''));
  if (!dns.ok) return { ok: false, reason: dns.reason };
  try {
    const res = await fetch(check.url.toString(), {
      method: 'POST',
      redirect: 'manual',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'FloMail one-click unsubscribe (RFC 8058)' },
      body: 'List-Unsubscribe=One-Click',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // 2xx = done; a redirect is not followed, and the POST itself was accepted.
    if (res.status >= 200 && res.status < 400) return { ok: true, status: res.status };
    return { ok: false, status: res.status, reason: `the list answered ${res.status}` };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
