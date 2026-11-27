import { NextRequest, NextResponse } from 'next/server';
import { draftsSendRequest } from '@/lib/gmail';
import { requireUserFromHeaderOrBody, errorResponse, HttpError } from '@/lib/server/auth';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

/**
 * POST /api/gmail/send
 *
 * Reliable send endpoint that accepts the Gmail access token IN THE REQUEST
 * BODY, so it can be invoked from navigator.sendBeacon() during `beforeunload`
 * (sendBeacon cannot set an Authorization header, and normal fetch() is
 * aborted by the browser on unload).
 *
 * Auth: Firebase ID token, either `Authorization: Bearer <idToken>` or, for the
 * beacon path, `idToken` in the JSON body (see authedBeacon in src/lib/api-client.ts).
 *
 * Body (one of):
 *   { accessToken, draftId, idToken? }        -> drafts.send (atomically sends + deletes the draft)
 *   { accessToken, raw, threadId?, idToken? } -> messages.send with a prebuilt RFC822 (base64url)
 *
 * drafts.send is idempotent-friendly here: a 404 (draft already sent/deleted)
 * is treated as success so a duplicate unload beacon can't surface an error.
 */
export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      accessToken?: unknown;
      draftId?: unknown;
      raw?: unknown;
      threadId?: unknown;
      idToken?: unknown;
    };

    await requireUserFromHeaderOrBody(request, body);

    const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
    const draftId = typeof body.draftId === 'string' ? body.draftId : '';
    const raw = typeof body.raw === 'string' ? body.raw : '';
    const threadId = typeof body.threadId === 'string' ? body.threadId : undefined;

    if (!accessToken) throw new HttpError(401, 'Missing accessToken');

    if (draftId) {
      // drafts.send = POST /drafts/send { id } (the /drafts/{id}/send path does not exist).
      const req = draftsSendRequest(draftId);
      const resp = await fetch(req.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: req.body,
      });
      if (resp.ok) return NextResponse.json({ success: true, via: 'draft' });
      // Draft not found: already sent by an earlier commit (duplicate beacon) — or deleted.
      // Without `raw` there is nothing else to send; report it as not-found, not as sent.
      if (resp.status === 404 && !raw) return NextResponse.json({ success: false, via: 'draft-not-found', error: 'Draft not found' }, { status: 404 });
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

    throw new HttpError(400, 'Missing draftId or raw');
  } catch (error) {
    return errorResponse(error);
  }
}
