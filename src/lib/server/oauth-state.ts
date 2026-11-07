/**
 * OAuth `state` parameter for /api/auth/google → /callback.
 *
 * Carries which surface started the flow (web page vs. native iOS shell) and
 * where to go afterwards, plus a nonce that is mirrored in a short-lived
 * cookie so the callback can reject a state it did not issue (login CSRF).
 */
import 'server-only';
import { randomBytes } from 'crypto';
import type { NextRequest } from 'next/server';

export type OAuthPlatform = 'web' | 'native';

export interface OAuthState {
  platform: OAuthPlatform;
  /** Same-origin path (`/...`) to return to after sign-in. */
  return?: string;
  nonce: string;
}

export const OAUTH_NONCE_COOKIE = 'flomail_oauth_nonce';
export const OAUTH_NONCE_MAX_AGE_S = 10 * 60;

/** Native app custom scheme target for the one-time handoff code. */
export const NATIVE_AUTH_SCHEME_URL = 'flomail://auth';

/** Accepts only a same-origin path: starts with a single `/`, no scheme, no `\`. */
export function sanitizeReturnPath(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw.length > 2048) return undefined;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return undefined;
  if (/[\r\n]/.test(raw)) return undefined;
  if (raw.startsWith('/api/')) return undefined;
  return raw;
}

export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

export function encodeState(state: OAuthState): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
}

export function decodeState(raw: string | null): OAuthState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<OAuthState>;
    const platform: OAuthPlatform = parsed.platform === 'native' ? 'native' : 'web';
    if (typeof parsed.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.nonce)) return null;
    return { platform, nonce: parsed.nonce, return: sanitizeReturnPath(parsed.return) };
  } catch {
    return null;
  }
}

/**
 * Get the actual origin, handling proxies and Cloud Run. Shared by the two
 * OAuth routes so the redirect_uri they compute always matches.
 */
export function getRequestOrigin(request: NextRequest): string {
  const forwardedHost = request.headers.get('x-forwarded-host');
  const forwardedProto = request.headers.get('x-forwarded-proto') || 'https';
  if (forwardedHost) return `${forwardedProto}://${forwardedHost}`;

  const host = request.headers.get('host');
  if (host && !host.includes('0.0.0.0')) {
    const proto = host.includes('localhost') ? 'http' : 'https';
    return `${proto}://${host}`;
  }
  return request.nextUrl.origin;
}
