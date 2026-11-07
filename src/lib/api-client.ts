/**
 * Client-side helpers for calling FloMail's own /api routes.
 *
 * Every route that spends money or touches a user's mail now requires a
 * Firebase ID token (`Authorization: Bearer <idToken>`, verified server-side by
 * `requireUser` in src/lib/server/auth.ts). Use `authedFetch` instead of a bare
 * `fetch('/api/…')` from any client component or client-only lib.
 *
 * `navigator.sendBeacon` cannot set headers, so `authedBeacon` puts the token
 * inside the JSON body as `idToken`; routes that must survive page unload
 * (/api/gmail/send) accept that as an alternative to the header.
 *
 * This module deliberately imports only from 'firebase/auth' (no module-scope
 * side effects) so that libs shared with server code (e.g. src/lib/gmail.ts)
 * can import it without initialising the client Firebase app on the server.
 */
import { getAuth, onIdTokenChanged } from 'firebase/auth';

export class NotSignedInError extends Error {
  constructor(message = 'Not signed in: cannot call an authenticated FloMail API route') {
    super(message);
    this.name = 'NotSignedInError';
  }
}

// Last known-good ID token, kept warm by onIdTokenChanged so the synchronous
// sendBeacon path has something to use during `beforeunload`.
let cachedIdToken: string | null = null;
let listenerAttached = false;

function ensureTokenListener(): void {
  if (listenerAttached || typeof window === 'undefined') return;
  listenerAttached = true;
  try {
    onIdTokenChanged(getAuth(), (user) => {
      if (!user) {
        cachedIdToken = null;
        return;
      }
      user.getIdToken().then((t) => { cachedIdToken = t; }).catch(() => { /* keep previous */ });
    });
  } catch {
    // No default Firebase app yet (should not happen on the client). Tokens
    // will still be fetched on demand by getIdToken().
    listenerAttached = false;
  }
}

/** Returns the current user's Firebase ID token, or throws NotSignedInError. */
export async function getIdToken(forceRefresh = false): Promise<string> {
  ensureTokenListener();
  const user = getAuth().currentUser;
  if (!user) throw new NotSignedInError();
  const token = await user.getIdToken(forceRefresh);
  cachedIdToken = token;
  return token;
}

/** Warms the token cache used by `authedBeacon`. Safe to call repeatedly. */
export function primeIdToken(): void {
  getIdToken().catch(() => { /* not signed in yet */ });
}

function isReplayableBody(body: BodyInit | null | undefined): boolean {
  if (body == null) return true;
  if (typeof body === 'string') return true;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  return false; // ReadableStream: cannot be re-sent
}

/**
 * `fetch` with `Authorization: Bearer <Firebase ID token>`.
 * Throws NotSignedInError (before any network call) when nobody is signed in.
 * On a 401 it retries once with a force-refreshed token (clock skew / token
 * expired between cache and server), unless the body cannot be replayed.
 */
export async function authedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const token = await getIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(input, { ...init, headers });

  if (response.status === 401 && !init.signal?.aborted && isReplayableBody(init.body)) {
    const fresh = await getIdToken(true);
    if (fresh !== token) {
      headers.set('Authorization', `Bearer ${fresh}`);
      return fetch(input, { ...init, headers });
    }
  }
  return response;
}

/**
 * `navigator.sendBeacon` with the ID token embedded in the JSON body as
 * `idToken`. Synchronous by necessity (used in `beforeunload`); returns false
 * when no token is cached yet (call `primeIdToken()` ahead of time) or when the
 * browser refuses the beacon.
 */
export function authedBeacon(url: string, body: Record<string, unknown>): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return false;
  const idToken = cachedIdToken;
  if (!idToken) return false;
  try {
    const blob = new Blob([JSON.stringify({ ...body, idToken })], { type: 'application/json' });
    return navigator.sendBeacon(url, blob);
  } catch {
    return false;
  }
}

/** authedFetch + JSON; throws with the server's `error` text on non-2xx. */
export async function authedJson<T>(input: RequestInfo | URL, init: RequestInit = {}): Promise<T> {
  const res = await authedFetch(input, init);
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error || `${res.status} ${res.statusText}`;
    throw new Error(msg);
  }
  return data as T;
}
