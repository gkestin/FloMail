import { NextRequest, NextResponse } from 'next/server';
import {
  OAUTH_NONCE_COOKIE,
  OAUTH_NONCE_MAX_AGE_S,
  encodeState,
  getRequestOrigin,
  newNonce,
  sanitizeReturnPath,
  type OAuthState,
} from '@/lib/server/oauth-state';

/**
 * Redirects the user to Google's OAuth consent page
 * This initiates the OAuth 2.0 authorization code flow
 *
 * Query:
 *   platform=native  — started from the iOS shell's system browser; the callback
 *                      hands tokens back through flomail://auth?code=… instead of
 *                      a cookie (see callback/route.ts).
 *   return=/path     — same-origin path to land on after sign-in (web) /
 *                      echoed to the app (native). Used by "reconnect Gmail".
 */
export async function GET(request: NextRequest) {
  const clientId = process.env.GOOGLE_CLIENT_ID;

  if (!clientId) {
    return NextResponse.json({ error: 'Google Client ID not configured' }, { status: 500 });
  }

  // Get the origin for the callback URL
  const origin = getRequestOrigin(request);
  const redirectUri = `${origin}/api/auth/google/callback`;

  console.log('[OAuth] Redirect URI:', redirectUri);

  const platform = request.nextUrl.searchParams.get('platform') === 'native' ? 'native' : 'web';
  const state: OAuthState = {
    platform,
    return: sanitizeReturnPath(request.nextUrl.searchParams.get('return')),
    nonce: newNonce(),
  };

  // Build the Google OAuth URL
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: [
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/gmail.compose',
    ].join(' '),
    access_type: 'offline', // This is key - gets us a refresh token
    prompt: 'consent', // Force consent to ensure we get refresh token
    include_granted_scopes: 'true',
    state: encodeState(state),
  });

  const googleAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

  const response = NextResponse.redirect(googleAuthUrl);
  // Mirror the nonce in a cookie so the callback can verify the state it gets
  // back was issued here (same browsing session). Lax is sent on the top-level
  // GET navigation back from accounts.google.com.
  response.cookies.set(OAUTH_NONCE_COOKIE, state.nonce, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: OAUTH_NONCE_MAX_AGE_S,
    path: '/api/auth/google',
  });
  return response;
}
