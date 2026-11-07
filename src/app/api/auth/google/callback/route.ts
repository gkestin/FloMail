import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'crypto';
import {
  NATIVE_AUTH_SCHEME_URL,
  OAUTH_NONCE_COOKIE,
  decodeState,
  getRequestOrigin,
} from '@/lib/server/oauth-state';

/** Shape consumed by AuthContext.consumeAuthData (web cookie and native handoff). */
interface AuthData {
  accessToken: string;
  refreshToken?: string;
  idToken: string;
  expiresAt: number;
  user: { email: string; name?: string; picture?: string; id: string };
}

/**
 * Handles the OAuth callback from Google
 * Exchanges the authorization code for access and refresh tokens
 *
 * Web (default): sets the short-lived `flomail_auth` cookie and redirects to
 * `/` (or the `return` path carried in `state`); AuthContext consumes it.
 *
 * Native (`state.platform === 'native'`, started from the iOS shell's system
 * browser): the WebView never sees this response, so instead the auth data is
 * parked in `authHandoffs/{code}` (admin-only, 2 min TTL) and the browser is
 * sent to `flomail://auth?code=…`; the app redeems it at /api/auth/exchange.
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get('code');
  const error = searchParams.get('error');

  const origin = getRequestOrigin(request);
  console.log('[OAuth Callback] Origin:', origin);

  // state is absent only for flows started before state was introduced.
  const rawState = searchParams.get('state');
  const state = decodeState(rawState);
  if (rawState && !state) {
    console.error('[OAuth Callback] Unreadable state');
    return NextResponse.redirect(new URL('/?auth_error=bad_state', origin));
  }
  if (state) {
    const nonceCookie = request.cookies.get(OAUTH_NONCE_COOKIE)?.value;
    if (nonceCookie && nonceCookie !== state.nonce) {
      console.error('[OAuth Callback] State nonce mismatch');
      return NextResponse.redirect(new URL('/?auth_error=state_mismatch', origin));
    }
    if (!nonceCookie) {
      // Cookie dropped (private mode / cookie blocking). Still allow the flow,
      // but say so in the logs — the nonce is defence in depth, not the only
      // protection (Google's code is single-use and bound to our client).
      console.warn('[OAuth Callback] No nonce cookie present; continuing');
    }
  }
  const isNative = state?.platform === 'native';
  const returnPath = state?.return;

  const fail = (reason: string) => {
    if (isNative) return nativeHandoffPage(`${NATIVE_AUTH_SCHEME_URL}?error=${encodeURIComponent(reason)}`, reason);
    return NextResponse.redirect(new URL('/?auth_error=' + reason, origin));
  };

  if (error) {
    console.error('[OAuth Callback] Error from Google:', error);
    return fail(error);
  }

  if (!code) {
    return fail('no_code');
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error('[OAuth Callback] Missing client credentials');
    return fail('config_error');
  }

  const redirectUri = `${origin}/api/auth/google/callback`;

  try {
    // Exchange the authorization code for tokens
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenResponse.ok) {
      const errorData = await tokenResponse.json();
      console.error('[OAuth Callback] Token exchange failed:', errorData);
      return fail('token_exchange_failed');
    }

    const tokens = await tokenResponse.json();

    console.log('[OAuth Callback] Token exchange successful');
    console.log('[OAuth Callback] Has refresh_token:', !!tokens.refresh_token);

    // Get user info from Google
    const userInfoResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });

    if (!userInfoResponse.ok) {
      console.error('[OAuth Callback] Failed to get user info');
      return fail('userinfo_failed');
    }

    const userInfo = await userInfoResponse.json();

    const authData: AuthData = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token, // Include id_token for Firebase Auth
      expiresAt: Date.now() + (tokens.expires_in * 1000),
      user: {
        email: userInfo.email,
        name: userInfo.name,
        picture: userInfo.picture,
        id: userInfo.id,
      },
    };

    if (isNative) {
      // Park the tokens server-side and hand the app a one-time code.
      const { adminDb } = await import('@/lib/server/firebase-admin');
      const handoffCode = randomBytes(32).toString('hex');
      await adminDb().doc(`authHandoffs/${handoffCode}`).set({
        // Firestore rejects `undefined` fields; drop any (e.g. a missing picture).
        authData: JSON.parse(JSON.stringify(authData)) as AuthData,
        createdAt: Date.now(),
      });
      const target = new URL(NATIVE_AUTH_SCHEME_URL);
      target.searchParams.set('code', handoffCode);
      if (returnPath) target.searchParams.set('return', returnPath);
      const response = nativeHandoffPage(target.toString());
      response.cookies.delete(OAUTH_NONCE_COOKIE);
      return response;
    }

    // Create a response that redirects to the app with tokens in a secure cookie
    const response = NextResponse.redirect(new URL(returnPath || '/', origin));

    // Store auth data in a secure HTTP-only cookie
    // The client will read this on load and store in Firestore
    // Set as a temporary cookie that the client will consume
    response.cookies.set('flomail_auth', JSON.stringify(authData), {
      httpOnly: false, // Client needs to read this
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 60, // Short-lived - client should consume immediately
      path: '/',
    });
    response.cookies.delete(OAUTH_NONCE_COOKIE);

    return response;
  } catch (error) {
    console.error('[OAuth Callback] Error:', error);
    return fail('server_error');
  }
}

/**
 * Tiny page that bounces the system browser into the app. A plain 302 to a
 * custom scheme is sometimes swallowed by SFSafariViewController, so this
 * tries `location.replace` and also shows a tappable button as a fallback.
 */
function nativeHandoffPage(target: string, errorReason?: string): NextResponse {
  const safeTarget = target.replace(/"/g, '&quot;');
  const heading = errorReason ? 'Sign-in did not complete' : 'Signed in';
  const body = errorReason
    ? `Google reported: ${escapeHtml(errorReason)}. Return to FloMail and try again.`
    : 'Returning you to FloMail…';
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FloMail</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d0d0d;color:#fff;font-family:-apple-system,system-ui,sans-serif;text-align:center;padding:24px}
  h1{font-size:20px;margin:0 0 8px} p{color:#9a9a9a;margin:0 0 24px;font-size:15px}
  a{display:inline-block;padding:14px 22px;border-radius:14px;background:linear-gradient(135deg,#a855f7,#06b6d4);color:#fff;text-decoration:none;font-weight:600}
</style></head>
<body><div><h1>${heading}</h1><p>${body}</p><a href="${safeTarget}">Open FloMail</a></div>
<script>setTimeout(function(){window.location.replace(${JSON.stringify(target).replace(/</g, '\\u003c')});},50);</script>
</body></html>`;
  return new NextResponse(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);
}
