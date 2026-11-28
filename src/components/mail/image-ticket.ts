'use client';

/**
 * The image-proxy ticket (src/lib/server/image-proxy.ts): fetched once per ~12 h for the signed-in
 * user and shared by every email frame; null until it arrives (frames hold remote images back).
 */
import { useEffect, useState } from 'react';
import { authedFetch } from '@/lib/api-client';

let current: { ticket: string; expiresAt: number } | null = null;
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
const MARGIN_MS = 10 * 60 * 1000;
/** After a failed fetch (offline, signed out) the next try. */
const RETRY_MS = 60 * 1000;
/** setTimeout's ceiling is ~24.8 days; a ticket lives 12 h — re-check at least daily. */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

function freshTicket(): string | null {
  return current && current.expiresAt - MARGIN_MS > Date.now() ? current.ticket : null;
}

export function fetchImageTicket(): Promise<string | null> {
  const fresh = freshTicket();
  if (fresh) return Promise.resolve(fresh);
  if (inflight) return inflight;
  inflight = authedFetch('/api/mail/image-ticket', { method: 'POST' })
    .then(async (res) => {
      if (!res.ok) return null;
      current = (await res.json()) as { ticket: string; expiresAt: number };
      return current.ticket;
    })
    .catch(() => null)
    .finally(() => {
      inflight = null;
    });
  return inflight;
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
