/**
 * Remote images in mail go through FloMail (docs/RENDERING.md §7.4), like Gmail's proxy: the sender
 * sees a FloMail server, not the user's IP, device or cookies; tracking pixels never get here (the
 * renderer strips them first). Not an open relay: every request carries a ticket — an HMAC of the
 * user id and an expiry — minted for a signed-in user by /api/mail/image-ticket.
 *
 * The key is derived from GOOGLE_CLIENT_SECRET (already in every environment; domain-separated), or
 * IMAGE_PROXY_SECRET when set.
 */
import 'server-only';
import { createHmac, timingSafeEqual } from 'crypto';

export const TICKET_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function key(): Buffer {
  const base = process.env.IMAGE_PROXY_SECRET || process.env.GOOGLE_CLIENT_SECRET || '';
  if (!base) throw new Error('No image proxy key (set IMAGE_PROXY_SECRET or GOOGLE_CLIENT_SECRET)');
  return createHmac('sha256', base).update('flomail-image-proxy-v1').digest();
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function mintTicket(uid: string, now = Date.now()): { ticket: string; expiresAt: number } {
  const expiresAt = now + TICKET_TTL_MS;
  const payload = `${b64url(Buffer.from(uid))}.${expiresAt.toString(36)}`;
  const sig = b64url(createHmac('sha256', key()).update(payload).digest()).slice(0, 32);
  return { ticket: `${payload}.${sig}`, expiresAt };
}

/** The uid of a valid, unexpired ticket; null otherwise. */
export function verifyTicket(ticket: string | null, now = Date.now()): string | null {
  if (!ticket) return null;
  const parts = ticket.split('.');
  if (parts.length !== 3) return null;
  const [uidPart, expPart, sig] = parts;
  const expected = b64url(createHmac('sha256', key()).update(`${uidPart}.${expPart}`).digest()).slice(0, 32);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const exp = parseInt(expPart, 36);
  if (!Number.isFinite(exp) || exp < now) return null;
  try {
    return Buffer.from(uidPart.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8') || null;
  } catch {
    return null;
  }
}

const ALLOWED_TYPES = /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml|apng)$/i;

/** Content types the proxy passes on (anything else is refused). */
export function allowedImageType(ct: string | null): string | null {
  const t = (ct || '').split(';')[0].trim().toLowerCase();
  return ALLOWED_TYPES.test(t) ? t : null;
}

/** Per-user budget (a burst of a long newsletter is fine; a crawler is not). */
const buckets = new Map<string, { tokens: number; at: number }>();
export function allowRequest(uid: string, now = Date.now()): boolean {
  const RATE = 20; // per second
  const BURST = 400;
  const b = buckets.get(uid) ?? { tokens: BURST, at: now };
  b.tokens = Math.min(BURST, b.tokens + ((now - b.at) / 1000) * RATE);
  b.at = now;
  if (b.tokens < 1) {
    buckets.set(uid, b);
    return false;
  }
  b.tokens -= 1;
  buckets.set(uid, b);
  if (buckets.size > 5000) buckets.clear();
  return true;
}

/**
 * Per-user upstream concurrency (per instance): at most MAX_INFLIGHT images fetched at once for one user;
 * a few more wait their turn (FIFO). A waiting image is an open request holding one of the instance's
 * request slots (Cloud Run concurrency, shared with the same user's voice-turn SSE), so the queue is short:
 * past MAX_QUEUED, or after MAX_WAIT_MS, the request is refused (the route answers 503 + Retry-After and
 * the frame asks again later).
 */
export const MAX_INFLIGHT = 6;
const MAX_QUEUED = 12;
const MAX_WAIT_MS = 15_000;
const slots = new Map<string, { active: number; queue: Array<() => void> }>();

/** A slot for one upstream fetch: resolves to its release function (idempotent), or null when refused / aborted. */
export function acquireImageSlot(uid: string, signal?: AbortSignal): Promise<(() => void) | null> {
  let s = slots.get(uid);
  if (!s) {
    s = { active: 0, queue: [] };
    slots.set(uid, s);
  }
  const entry = s;
  const release = (): void => {
    entry.active--;
    const next = entry.queue.shift();
    if (next) next();
    else if (entry.active <= 0 && slots.get(uid) === entry) slots.delete(uid);
  };
  const grant = (): (() => void) => {
    entry.active++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  };
  if (entry.active < MAX_INFLIGHT && !entry.queue.length) return Promise.resolve(grant());
  if (entry.queue.length >= MAX_QUEUED || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const turn = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', give);
      resolve(grant());
    };
    const give = (): void => {
      const i = entry.queue.indexOf(turn);
      if (i >= 0) entry.queue.splice(i, 1);
      clearTimeout(timer);
      signal?.removeEventListener('abort', give);
      resolve(null);
    };
    const timer = setTimeout(give, MAX_WAIT_MS);
    signal?.addEventListener('abort', give, { once: true });
    entry.queue.push(turn);
  });
}
