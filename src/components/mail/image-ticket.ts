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

export function fetchImageTicket(): Promise<string | null> {
  if (current && current.expiresAt - MARGIN_MS > Date.now()) return Promise.resolve(current.ticket);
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

export function useImageTicket(enabled = true): string | null {
  const [ticket, setTicket] = useState<string | null>(() => (current && current.expiresAt - MARGIN_MS > Date.now() ? current.ticket : null));
  useEffect(() => {
    if (!enabled || ticket) return;
    let alive = true;
    void fetchImageTicket().then((t) => {
      if (alive && t) setTicket(t);
    });
    return () => {
      alive = false;
    };
  }, [enabled, ticket]);
  return ticket;
}

export function imageProxyUrl(url: string, ticket: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/api/mail/image?u=${encodeURIComponent(url)}&t=${encodeURIComponent(ticket)}`;
}
