/**
 * GET ?u=<image URL>&t=<ticket> — a remote image of an email, fetched by FloMail (docs/RENDERING.md
 * §7.4): no cookies, no referrer, the user's IP hidden; every hop SSRF-checked (guardedFetch); only
 * image types; 10 MB cap; streamed (no buffering on a 512 MiB instance). An SVG is served under a
 * sandboxing CSP and is only ever used as an <img>.
 *
 * Bounded: 5 s for the sender to answer, 15 s for the whole body, at most MAX_INFLIGHT upstream fetches
 * per user at once and MAX_QUEUED more waiting their turn; beyond that 503 with Retry-After (nothing is
 * held: no slot was granted). Node's fetch decodes gzip / br / deflate transparently,
 * so the upstream Content-Length (the COMPRESSED size) and Content-Encoding are never passed on — the
 * length only when the sender sent the bytes as they are.
 */
import type { NextRequest } from 'next/server';
import { guardedFetch } from '@/lib/server/guarded-fetch';
import { acquireImageSlot, allowedImageType, allowRequest, MAX_IMAGE_BYTES, verifyTicket } from '@/lib/server/image-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UA = 'Mozilla/5.0 (compatible; FloMail-ImageProxy/1.0; +https://flomail.app)';
const HEADERS_TIMEOUT_MS = 5_000;
const BODY_TIMEOUT_MS = 15_000;
/** Content codings Node's fetch (undici) decodes; anything else would reach the browser still encoded. */
const DECODED = new Set(['gzip', 'x-gzip', 'deflate', 'br']);

/** Seconds a refused (busy) request is told to wait. */
const BUSY_RETRY_AFTER_S = 2;

function fail(status: number, why: string, extra?: Record<string, string>): Response {
  return new Response(why, { status, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra } });
}

export async function GET(req: NextRequest): Promise<Response> {
  const url = req.nextUrl.searchParams.get('u') || '';
  const uid = verifyTicket(req.nextUrl.searchParams.get('t'));
  if (!uid) return fail(401, 'bad ticket');
  if (!/^https?:\/\//i.test(url) || url.length > 4096) return fail(400, 'bad url');
  if (!allowRequest(uid)) return fail(429, 'slow down');
  const release = await acquireImageSlot(uid, req.signal);
  // the user's queue is full, the wait ran out, or the browser went away: no slot is held
  if (!release) return fail(503, 'busy', { 'retry-after': String(BUSY_RETRY_AFTER_S) });
  const upstream = new AbortController();
  let bodyTimer: ReturnType<typeof setTimeout> | undefined;
  // Released exactly once: on every early return, or when the streamed body ends, fails, is cancelled or times out.
  const finish = (): void => {
    clearTimeout(bodyTimer);
    release();
  };
  let streaming = false;
  const headersTimer = setTimeout(() => upstream.abort(), HEADERS_TIMEOUT_MS);
  try {
    const got = await guardedFetch(url, { headers: { 'user-agent': UA, accept: 'image/avif,image/webp,image/apng,image/*;q=0.8', 'accept-encoding': 'identity' }, maxRedirects: 4, signal: upstream.signal });
    clearTimeout(headersTimer);
    if (!got.ok) return fail(got.permanent ? 403 : 502, got.reason);
    const res = got.response;
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      return fail(502, `upstream ${res.status}`);
    }
    const type = allowedImageType(res.headers.get('content-type'));
    if (!type) {
      await res.body.cancel().catch(() => undefined);
      return fail(415, 'not an image');
    }
    const codings = (res.headers.get('content-encoding') || '')
      .toLowerCase()
      .split(',')
      .map((c) => c.trim())
      .filter((c) => c && c !== 'identity');
    if (codings.some((c) => !DECODED.has(c))) {
      await res.body.cancel().catch(() => undefined);
      return fail(502, 'unsupported content-encoding');
    }
    const declared = parseInt(res.headers.get('content-length') || '0', 10);
    if (declared > MAX_IMAGE_BYTES) {
      await res.body.cancel().catch(() => undefined);
      return fail(413, 'too large');
    }
    bodyTimer = setTimeout(() => {
      upstream.abort();
      finish();
    }, BODY_TIMEOUT_MS);
    const reader = res.body.getReader();
    let seen = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            finish();
            controller.close();
            return;
          }
          seen += value.byteLength;
          if (seen > MAX_IMAGE_BYTES) {
            finish();
            controller.error(new Error('too large'));
            await reader.cancel().catch(() => undefined);
            return;
          }
          controller.enqueue(value);
        } catch (e) {
          finish();
          controller.error(e);
        }
      },
      cancel(reason) {
        finish();
        upstream.abort();
        return reader.cancel(reason).catch(() => undefined);
      },
    });
    streaming = true;
    return new Response(body, {
      headers: {
        'content-type': type,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'cross-origin-resource-policy': 'same-origin',
        'referrer-policy': 'no-referrer',
        // the decoded bytes are what the browser gets: a length only when nothing was decoded
        ...(declared > 0 && !codings.length ? { 'content-length': String(declared) } : {}),
      },
    });
  } finally {
    clearTimeout(headersTimer);
    if (!streaming) finish();
  }
}
