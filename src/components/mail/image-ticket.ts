'use client';

/**
 * The image-proxy ticket (src/lib/server/image-proxy.ts): fetched once per ~12 h for the signed-in
 * user and shared by every email frame; null until it arrives (frames hold remote images back).
 * Forgotten when the signed-in user changes (sign-out, another account): a ticket is that user's bearer.
 */
import { useEffect, useState } from 'react';
import { getAuth, onAuthStateChanged } from 'firebase/auth';
import { authedFetch } from '@/lib/api-client';

let current: { ticket: string; expiresAt: number; uid: string | null } | null = null;
/** The render lab (dev only, no proxy ticket without sign-in) loads remote images straight from senders. */
let labDirect = false;
export function setLabDirectImages(on: boolean): void {
  labDirect = on;
}
export function labDirectImages(): boolean {
  return labDirect;
}
/** The lab's offline image cache: original URL → a local URL (identity when not cached). */
let labMap: (url: string) => string = (u) => u;
export function setLabImageMapper(fn: (url: string) => string): void {
  labMap = fn;
}
export function labImageUrl(url: string): string {
  return labMap(url);
}
let inflight: Promise<string | null> | null = null;
/** Bumped when the user changes: a fetch begun before then is not kept. */
let epoch = 0;
let watching = false;
const MARGIN_MS = 10 * 60 * 1000;
/** After a failed fetch (offline, signed out) the next try. */
const RETRY_MS = 60 * 1000;
/** setTimeout's ceiling is ~24.8 days; a ticket lives 12 h — re-check at least daily. */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

function signedInUid(): string | null {
  try {
    return getAuth().currentUser?.uid ?? null;
  } catch {
    return null; // no Firebase app (the lab, tests)
  }
}

/** Drops the ticket (and any fetch in flight) whenever the signed-in user changes. Attached once, lazily. */
function watchAuth(): void {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  try {
    onAuthStateChanged(getAuth(), (user) => {
      if (current && current.uid !== (user?.uid ?? null)) {
        current = null;
        inflight = null;
        epoch++;
      }
    });
  } catch {
    watching = false; // no Firebase app yet: tickets are still checked against the user on use
  }
}

function freshTicket(): string | null {
  return current && current.expiresAt - MARGIN_MS > Date.now() && current.uid === signedInUid() ? current.ticket : null;
}

export function fetchImageTicket(): Promise<string | null> {
  watchAuth();
  const fresh = freshTicket();
  if (fresh) return Promise.resolve(fresh);
  if (inflight) return inflight;
  const at = epoch;
  const uid = signedInUid();
  const pending: Promise<string | null> = authedFetch('/api/mail/image-ticket', { method: 'POST' })
    .then(async (res) => {
      if (!res.ok) return null;
      const got = (await res.json()) as { ticket: string; expiresAt: number };
      // signed out, or someone else signed in, while it was on its way: not this session's ticket
      if (at !== epoch || uid !== signedInUid()) return null;
      current = { ...got, uid };
      return current.ticket;
    })
    .catch(() => null)
    .finally(() => {
      if (inflight === pending) inflight = null;
    });
  inflight = pending;
  return pending;
}

/**
 * The current ticket for a mounted frame / reader, kept fresh: refreshed shortly before it expires
 * (and when the app comes back to the foreground — timers sleep with the device), so an email left
 * open past 12 h still loads its images ("Show images", a quote expanded later).
 */
export function useImageTicket(enabled = true): string | null {
  const [ticket, setTicket] = useState<string | null>(() => freshTicket());
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (): void => {
      clearTimeout(timer);
      void fetchImageTicket().then((t) => {
        if (!alive) return;
        if (t) setTicket((old) => (old === t ? old : t));
        const wait = t && current ? current.expiresAt - MARGIN_MS - Date.now() + 1000 : RETRY_MS;
        timer = setTimeout(refresh, Math.min(MAX_WAIT_MS, Math.max(RETRY_MS / 2, wait)));
      });
    };
    refresh();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible' && !freshTicket()) refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled]);
  return ticket;
}

export function imageProxyUrl(url: string, ticket: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/api/mail/image?u=${encodeURIComponent(url)}&t=${encodeURIComponent(ticket)}`;
}
