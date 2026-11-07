/**
 * Mint Gmail access tokens on the server from the refresh token stored at
 * users/{uid}.refreshToken (written by AuthContext after Google sign-in).
 *
 * Used by: the agent brain (voice turns arrive from ElevenLabs, not the browser),
 * background jobs (snooze wake, pending sends, watch renewal).
 */
import 'server-only';
import { adminDb } from './firebase-admin';

interface CachedToken {
  accessToken: string;
  expiresAt: number; // epoch ms
}

const cache = new Map<string, CachedToken>();
const SAFETY_MS = 60_000;

export class ReauthRequiredError extends Error {
  constructor(public uid: string) {
    super('Gmail session expired; user must sign in again');
    this.name = 'ReauthRequiredError';
  }
}

export async function refreshAccessToken(refreshToken: string): Promise<{ accessToken: string; expiresIn: number }> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    let err: { error?: string } = {};
    try {
      err = await res.json();
    } catch {
      /* ignore */
    }
    const e = new Error(`Token refresh failed: ${err.error || res.status}`) as Error & { code?: string };
    e.code = err.error;
    throw e;
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  return { accessToken: data.access_token, expiresIn: data.expires_in };
}

/**
 * Returns a valid access token for the user, refreshing when needed.
 * Throws ReauthRequiredError when the refresh token is gone or revoked
 * (Testing-status OAuth apps issue 7-day refresh tokens).
 */
export async function getAccessTokenForUser(uid: string): Promise<string> {
  const hit = cache.get(uid);
  if (hit && hit.expiresAt - SAFETY_MS > Date.now()) return hit.accessToken;

  const snap = await adminDb().doc(`users/${uid}`).get();
  const refreshToken = snap.get('refreshToken') as string | undefined;
  if (!refreshToken) throw new ReauthRequiredError(uid);

  try {
    const { accessToken, expiresIn } = await refreshAccessToken(refreshToken);
    cache.set(uid, { accessToken, expiresAt: Date.now() + expiresIn * 1000 });
    if (snap.get('gmailAuthStatus') === 'reauth_required') {
      await snap.ref.set({ gmailAuthStatus: 'ok' }, { merge: true });
    }
    return accessToken;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'invalid_grant') {
      cache.delete(uid);
      await snap.ref.set({ gmailAuthStatus: 'reauth_required', gmailAuthStatusAt: Date.now() }, { merge: true });
      throw new ReauthRequiredError(uid);
    }
    throw e;
  }
}

export function invalidateTokenCache(uid: string): void {
  cache.delete(uid);
}
