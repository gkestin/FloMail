/**
 * Request authentication for v2 API routes. Every route that spends money or
 * touches a user's mail must call one of these. (v1 AI routes were open.)
 */
import 'server-only';
import { timingSafeEqual } from 'crypto';
import type { NextRequest } from 'next/server';
import { adminAuth } from './firebase-admin';

export interface AuthedUser {
  uid: string;
  email: string;
  name?: string;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Verifies a raw Firebase ID token string (header or body). */
export async function verifyIdToken(token: string): Promise<AuthedUser> {
  if (!token) throw new HttpError(401, 'Missing ID token');
  try {
    const decoded = await adminAuth().verifyIdToken(token);
    return { uid: decoded.uid, email: decoded.email || '', name: decoded.name as string | undefined };
  } catch {
    throw new HttpError(401, 'Invalid or expired ID token');
  }
}

/** Verifies `Authorization: Bearer <Firebase ID token>`. */
export async function requireUser(req: NextRequest): Promise<AuthedUser> {
  const header = req.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw new HttpError(401, 'Missing bearer token');
  return verifyIdToken(token);
}

/**
 * Like requireUser, but also accepts `idToken` inside an already-parsed JSON
 * body. Only for routes that must be reachable from `navigator.sendBeacon`
 * (which cannot set headers), e.g. /api/gmail/send on page unload.
 */
export async function requireUserFromHeaderOrBody(req: NextRequest, body: unknown): Promise<AuthedUser> {
  const header = req.headers.get('authorization') || '';
  if (header.startsWith('Bearer ')) return requireUser(req);
  const bodyToken = body && typeof body === 'object' ? (body as { idToken?: unknown }).idToken : undefined;
  if (typeof bodyToken !== 'string' || !bodyToken) throw new HttpError(401, 'Missing bearer token');
  return verifyIdToken(bodyToken);
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Cloud Scheduler → /api/cron/*: header `x-cron-secret` must equal CRON_SECRET. */
export function requireCronSecret(req: NextRequest): void {
  const expected = process.env.CRON_SECRET;
  const got = req.headers.get('x-cron-secret') || '';
  if (!expected || !got || !safeEqual(expected, got)) throw new HttpError(401, 'Bad cron secret');
}

/** ElevenLabs Custom LLM → /api/agent/llm: header `x-flomail-llm-secret` must equal ELEVENLABS_CUSTOM_LLM_SECRET. */
export function requireCustomLlmSecret(req: NextRequest): void {
  const expected = process.env.ELEVENLABS_CUSTOM_LLM_SECRET;
  const got = req.headers.get('x-flomail-llm-secret') || '';
  if (!expected || !got || !safeEqual(expected, got)) throw new HttpError(401, 'Bad custom LLM secret');
}

/** Pub/Sub push → /api/gmail/push: query `token` must equal PUBSUB_VERIFICATION_TOKEN. */
export function requirePubSubToken(req: NextRequest): void {
  const expected = process.env.PUBSUB_VERIFICATION_TOKEN;
  const got = req.nextUrl.searchParams.get('token') || '';
  if (!expected || !got || !safeEqual(expected, got)) throw new HttpError(401, 'Bad Pub/Sub token');
}

export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
  const name = (e as { name?: string })?.name;
  if (name === 'ReauthRequiredError') return Response.json({ error: 'reauth_required' }, { status: 401 });
  console.error('[api] unhandled', e);
  return Response.json({ error: 'Internal error' }, { status: 500 });
}
