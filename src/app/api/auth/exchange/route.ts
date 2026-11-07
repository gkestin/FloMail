import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/server/firebase-admin';

/**
 * POST /api/auth/exchange { code }
 *
 * Second half of the native OAuth handoff. The callback parked the Google
 * tokens in `authHandoffs/{code}` and sent the system browser to
 * `flomail://auth?code=…`; the iOS shell posts the code here and receives the
 * same `authData` object the web flow gets in the `flomail_auth` cookie.
 *
 * Single use: the document is deleted inside the read transaction. Codes older
 * than HANDOFF_TTL_MS are deleted and rejected. Unauthenticated by design
 * (the user is not signed in yet); the 256-bit code is the credential.
 */

const HANDOFF_TTL_MS = 2 * 60 * 1000;
const CODE_RE = /^[0-9a-f]{64}$/;

// Light in-memory rate limit per client IP (per server instance).
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 10;
const hits = new Map<string, { count: number; windowStart: number }>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    hits.set(ip, { count: 1, windowStart: now });
    if (hits.size > 10_000) hits.clear(); // bounded memory
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_MAX;
}

function clientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return req.headers.get('x-real-ip') || 'unknown';
}

interface HandoffDoc {
  authData: unknown;
  createdAt: number;
}

export async function POST(request: NextRequest) {
  if (rateLimited(clientIp(request))) {
    return NextResponse.json({ error: 'Too many attempts' }, { status: 429 });
  }

  let code: unknown;
  try {
    ({ code } = (await request.json()) as { code?: unknown });
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (typeof code !== 'string' || !CODE_RE.test(code)) {
    return NextResponse.json({ error: 'Invalid code' }, { status: 400 });
  }

  try {
    const db = adminDb();
    const ref = db.doc(`authHandoffs/${code}`);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      tx.delete(ref); // single use, even when expired
      return snap.data() as HandoffDoc;
    });

    if (!result) {
      return NextResponse.json({ error: 'Unknown or already used code' }, { status: 404 });
    }
    if (typeof result.createdAt !== 'number' || Date.now() - result.createdAt > HANDOFF_TTL_MS) {
      return NextResponse.json({ error: 'Code expired' }, { status: 410 });
    }

    return NextResponse.json({ authData: result.authData }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    console.error('[auth/exchange] error', e);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
