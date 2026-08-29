import { NextRequest, NextResponse } from 'next/server';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

/**
 * POST /api/gmail/send
 *
 * Reliable send endpoint that accepts the access token IN THE REQUEST BODY,
 * so it can be invoked from navigator.sendBeacon() during `beforeunload`
 * (sendBeacon cannot set an Authorization header, and normal fetch() is
 * aborted by the browser on unload).
 *
 * Body (one of):
 *   { accessToken, draftId }        -> drafts.send (atomically sends + deletes the draft)
 *   { accessToken, raw, threadId? } -> messages.send with a prebuilt RFC822 (base64url)
 *
 * drafts.send is idempotent-friendly here: a 404 (draft already sent/deleted)
 * is treated as success so a duplicate unload beacon can't surface an error.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const { accessToken, draftId, raw, threadId } = body || {};

    if (!accessToken) {
      return NextResponse.json({ error: 'Missing accessToken' }, { status: 401 });
    }

    if (draftId) {
      const resp = await fetch(`${GMAIL_API_BASE}/drafts/${draftId}/send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (resp.ok) return NextResponse.json({ success: true, via: 'draft' });
      // Draft already gone (already sent) -> stay idempotent for duplicate beacons.
      if (resp.status === 404) return NextResponse.json({ success: true, via: 'draft-already-gone' });
      if (!raw) {
        const t = await resp.text();
        return NextResponse.json(
          { error: `Gmail error (${resp.status}): ${t.substring(0, 200)}` },
          { status: resp.status }
        );
      }
      // else: fall through to raw send
    }

    if (raw) {
      const resp = await fetch(`${GMAIL_API_BASE}/messages/send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw, threadId }),
      });
      if (!resp.ok) {
        const t = await resp.text();
        return NextResponse.json(
          { error: `Gmail error (${resp.status}): ${t.substring(0, 200)}` },
          { status: resp.status }
        );
      }
      return NextResponse.json({ success: true, via: 'raw' });
    }

    return NextResponse.json({ error: 'Missing draftId or raw' }, { status: 400 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
