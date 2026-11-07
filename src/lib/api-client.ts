'use client';

/**
 * Tiny authed fetch for v2 API routes (requireUser expects a Firebase ID token).
 * NOTE for merge: another workstream adds `authedFetch` to src/lib/agent-client.ts;
 * keep one and re-export from the other.
 */
import { getAuth } from 'firebase/auth';
import app from './firebase';

export async function authedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const user = getAuth(app).currentUser;
  const token = user ? await user.getIdToken() : null;
  const headers = new Headers(init.headers || {});
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type') && typeof init.body === 'string') headers.set('Content-Type', 'application/json');
  return fetch(input, { ...init, headers });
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
