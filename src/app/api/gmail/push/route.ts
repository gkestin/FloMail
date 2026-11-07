/**
 * POST /api/gmail/push?token=… — Pub/Sub push endpoint for Gmail watch.
 * Always answers 204 quickly (a non-2xx makes Pub/Sub retry forever); errors
 * are logged. The verification token is checked before anything else.
 */
import type { NextRequest } from 'next/server';
import { errorResponse, requirePubSubToken } from '@/lib/server/auth';
import { handlePushNotification } from '@/lib/server/gmail-watch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface PubSubEnvelope {
  message?: { data?: string; messageId?: string; publishTime?: string };
  subscription?: string;
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    requirePubSubToken(req);
  } catch (e) {
    return errorResponse(e);
  }

  try {
    const envelope = (await req.json()) as PubSubEnvelope;
    const data = envelope.message?.data;
    if (!data) return new Response(null, { status: 204 });
    const decoded = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as { emailAddress?: string; historyId?: string | number };
    if (!decoded.emailAddress || decoded.historyId === undefined) return new Response(null, { status: 204 });
    const result = await handlePushNotification({ emailAddress: decoded.emailAddress, historyId: decoded.historyId });
    if (result.newEvents > 0) console.log('[gmail/push]', decoded.emailAddress, 'new events:', result.newEvents);
  } catch (e) {
    console.error('[gmail/push] failed', e);
  }
  return new Response(null, { status: 204 });
}
