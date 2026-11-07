/**
 * GET  /api/intelligence/contacts            — list remembered contacts (newest first)
 * GET  /api/intelligence/contacts?email=…    — recall one (+ ?history=1 for recent Gmail exchanges)
 * POST /api/intelligence/contacts { email, note, name?, relationship? } — remember
 */
import type { NextRequest } from 'next/server';
import { errorResponse, HttpError, requireUser } from '@/lib/server/auth';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { getContactHistory, listContacts, recallContact, rememberContact } from '@/lib/intelligence/contacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const email = req.nextUrl.searchParams.get('email');
    if (!email) {
      const contacts = await listContacts(user.uid);
      return Response.json({ contacts });
    }
    const contact = await recallContact(user.uid, email);
    if (req.nextUrl.searchParams.get('history') === '1') {
      const accessToken = await getAccessTokenForUser(user.uid);
      const history = await getContactHistory({ accessToken, email });
      return Response.json({ contact, history });
    }
    return Response.json({ contact });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const user = await requireUser(req);
    const body = (await req.json().catch(() => ({}))) as { email?: unknown; note?: unknown; name?: unknown; relationship?: unknown };
    if (typeof body.email !== 'string' || !body.email.includes('@')) throw new HttpError(400, 'email is required');
    if (typeof body.note !== 'string' || !body.note.trim()) throw new HttpError(400, 'note is required');
    const contact = await rememberContact(user.uid, body.email, body.note, {
      name: typeof body.name === 'string' ? body.name : undefined,
      relationship: typeof body.relationship === 'string' ? body.relationship : undefined,
    });
    return Response.json({ contact });
  } catch (e) {
    return errorResponse(e);
  }
}
