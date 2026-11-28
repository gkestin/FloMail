/**
 * GET ?u=<image URL>&t=<ticket> — a remote image of an email, fetched by FloMail (docs/RENDERING.md
 * §7.4): no cookies, no referrer, the user's IP hidden; every hop SSRF-checked (guardedFetch); only
 * image types; 10 MB cap; streamed (no buffering on a 512 MiB instance). An SVG is served under a
 * sandboxing CSP and is only ever used as an <img>.
 */
import type { NextRequest } from 'next/server';
import { guardedFetch } from '@/lib/server/guarded-fetch';
import { allowedImageType, allowRequest, MAX_IMAGE_BYTES, verifyTicket } from '@/lib/server/image-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UA = 'Mozilla/5.0 (compatible; FloMail-ImageProxy/1.0; +https://flomail.app)';

function fail(status: number, why: string): Response {
  return new Response(why, { status, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

export async function GET(req: NextRequest): Promise<Response> {
  const url = req.nextUrl.searchParams.get('u') || '';
  const uid = verifyTicket(req.nextUrl.searchParams.get('t'));
  if (!uid) return fail(401, 'bad ticket');
  if (!/^https?:\/\//i.test(url) || url.length > 4096) return fail(400, 'bad url');
  if (!allowRequest(uid)) return fail(429, 'slow down');
  const signal = AbortSignal.timeout(10_000);
  const got = await guardedFetch(url, { headers: { 'user-agent': UA, accept: 'image/avif,image/webp,image/apng,image/*;q=0.8' }, maxRedirects: 4, signal });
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
  const declared = parseInt(res.headers.get('content-length') || '0', 10);
  if (declared > MAX_IMAGE_BYTES) {
    await res.body.cancel().catch(() => undefined);
    return fail(413, 'too large');
  }
  let seen = 0;
  const capped = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > MAX_IMAGE_BYTES) controller.error(new Error('too large'));
        else controller.enqueue(chunk);
      },
    }),
  );
  return new Response(capped, {
    headers: {
      'content-type': type,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      ...(declared ? { 'content-length': String(declared) } : {}),
    },
  });
}
