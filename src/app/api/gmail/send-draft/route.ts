import { NextRequest, NextResponse } from 'next/server';
import { draftsSendRequest } from '@/lib/gmail';
import { requireUser, errorResponse, HttpError } from '@/lib/server/auth';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

/**
 * POST /api/gmail/send-draft
 * Proxies the Gmail drafts.send endpoint to avoid CORS issues
 *
 * Headers: Authorization: Bearer <Firebase ID token>
 * Body: { draftId: string, accessToken: string }   (accessToken = Gmail OAuth token)
 *
 * (Before v2 the Gmail token travelled in the Authorization header; it now
 * lives in the body so the header can carry the FloMail identity.)
 */
export async function POST(request: NextRequest) {
  try {
    await requireUser(request);

    const body = (await request.json().catch(() => ({}))) as { draftId?: unknown; accessToken?: unknown };
    const draftId = typeof body.draftId === 'string' ? body.draftId : '';
    const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';

    if (!draftId) throw new HttpError(400, 'Missing draftId');
    if (!accessToken) throw new HttpError(401, 'Missing accessToken');

    console.log('[send-draft] Sending draft:', draftId);

    // Call Gmail API server-side (no CORS issues). drafts.send = POST /drafts/send { id }.
    const req = draftsSendRequest(draftId);
    const response = await fetch(req.url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: req.body,
    });

    // Get response as text first to handle both JSON and HTML responses
    const responseText = await response.text();

    console.log('[send-draft] Response status:', response.status);
    console.log('[send-draft] Response text (first 500 chars):', responseText.substring(0, 500));

    if (!response.ok) {
      // Try to parse as JSON, fall back to raw text
      let errorMessage = 'Failed to send draft';
      try {
        const errorJson = JSON.parse(responseText);
        errorMessage = errorJson.error?.message || errorJson.error || errorMessage;
      } catch {
        // Not JSON - might be HTML error page
        if (responseText.includes('Not Found')) {
          errorMessage = 'Draft not found - it may have been deleted or already sent';
        } else if (responseText.includes('Invalid')) {
          errorMessage = 'Invalid draft ID';
        } else {
          errorMessage = `Gmail error (${response.status}): ${responseText.substring(0, 200)}`;
        }
      }

      console.error('[send-draft] Error:', errorMessage);
      return NextResponse.json({ error: errorMessage }, { status: response.status });
    }

    // Success - try to parse the response
    let data = {};
    if (responseText) {
      try {
        data = JSON.parse(responseText);
      } catch {
        // Response might be empty on success
        data = { success: true };
      }
    }

    console.log('[send-draft] Success!');
    return NextResponse.json(data);
  } catch (error) {
    console.error('[send-draft] Exception:', error);
    return errorResponse(error);
  }
}
