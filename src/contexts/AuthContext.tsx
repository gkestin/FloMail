'use client';

import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { doc, setDoc, getDoc, onSnapshot } from 'firebase/firestore';
import {
  GoogleAuthProvider,
  signInWithCredential,
  signOut as firebaseSignOut,
  onAuthStateChanged,
} from 'firebase/auth';
import { db, auth } from '@/lib/firebase';
import { User } from '@/types';
import { isNative, openExternal, closeExternal, onAppUrlOpen, getLaunchUrl } from '@/lib/native';

/**
 * 'reauth_required' = the Google refresh token is dead (Testing-status OAuth
 * apps expire them every 7 days, or the user revoked access). The Firebase
 * session and app state are kept; the ReconnectBanner offers a one-tap fix.
 */
export type GmailAuthStatus = 'ok' | 'reauth_required';

/** Payload produced by /api/auth/google/callback (cookie on web, handoff on native). */
export interface AuthData {
  accessToken: string;
  refreshToken?: string;
  idToken: string;
  expiresAt: number;
  user: { email: string; name?: string; picture?: string; id: string };
}

interface AuthContextType {
  user: User | null;
  loading: boolean;
  error: string | null;
  gmailAuthStatus: GmailAuthStatus;
  signInWithGoogle: () => void;
  signOut: () => Promise<void>;
  getAccessToken: () => Promise<string | null>;
  /** Re-run Google OAuth and come back to the current place; keeps app state. */
  reconnectGmail: () => void;
  /** Flip the banner when an API response says `{ error: 'reauth_required' }`. */
  handleApiAuthError: (res: Response) => Promise<boolean>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Buffer time before expiration to refresh (5 minutes)
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

const AUTH_COOKIE = 'flomail_auth';
const NATIVE_AUTH_URL_PREFIX = 'flomail://auth';

function clearAuthCookie() {
  document.cookie = `${AUTH_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;`;
}

function readAuthCookie(): AuthData | null {
  const cookies = document.cookie.split(';').map(c => c.trim());
  const authCookie = cookies.find(c => c.startsWith(`${AUTH_COOKIE}=`));
  if (!authCookie) return null;
  try {
    return JSON.parse(decodeURIComponent(authCookie.slice(AUTH_COOKIE.length + 1))) as AuthData;
  } catch (e) {
    console.error('[Auth] Unreadable auth cookie', e);
    clearAuthCookie();
    return null;
  }
}

/** Current same-origin location (path + query) to come back to after OAuth. */
function currentReturnPath(): string {
  return window.location.pathname + window.location.search;
}

// ----------------------------------------------------------------------------
// Module-level hook so non-React code (fetch wrappers, lib/gmail.ts) can flag
// a server-detected expiry without holding a context reference.
// ----------------------------------------------------------------------------
let reauthSubscriber: (() => void) | null = null;

/**
 * Inspect a failed API response; if the server answered
 * `{ error: 'reauth_required' }` (see src/lib/server/auth.ts errorResponse and
 * /api/auth/refresh), flip the auth context to 'reauth_required' so the
 * ReconnectBanner shows. Returns true when it did. Safe on any Response: it
 * reads a clone, so the caller can still consume the body.
 */
export async function handleApiAuthError(res: Response): Promise<boolean> {
  if (res.ok) return false;
  if (res.status !== 401 && res.status !== 403) return false;
  try {
    const data = (await res.clone().json()) as { error?: unknown };
    if (data?.error === 'reauth_required') {
      reauthSubscriber?.();
      return true;
    }
  } catch {
    /* not JSON */
  }
  return false;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState<string | null>(null);
  const [tokenExpiresAt, setTokenExpiresAt] = useState<number | null>(null);
  const [gmailAuthStatus, setGmailAuthStatus] = useState<GmailAuthStatus>('ok');
  const refreshingRef = useRef<Promise<string | null> | null>(null);
  const gmailAuthStatusRef = useRef<GmailAuthStatus>('ok');
  const userRef = useRef<User | null>(null);
  useEffect(() => { gmailAuthStatusRef.current = gmailAuthStatus; }, [gmailAuthStatus]);
  useEffect(() => { userRef.current = user; }, [user]);

  /**
   * Mark the Gmail connection as needing re-auth. Keeps the Firebase user and
   * all app state; persists the flag so other devices / the server agree.
   */
  const markReauthRequired = useCallback(() => {
    if (gmailAuthStatusRef.current === 'reauth_required') return;
    gmailAuthStatusRef.current = 'reauth_required';
    setGmailAuthStatus('reauth_required');
    console.warn('[Auth] Gmail refresh token rejected; reconnect required');
    const uid = userRef.current?.uid;
    if (uid) {
      setDoc(doc(db, 'users', uid), { gmailAuthStatus: 'reauth_required', gmailAuthStatusAt: Date.now() }, { merge: true })
        .catch(e => console.error('[Auth] Could not persist gmailAuthStatus', e));
    }
  }, []);

  useEffect(() => {
    reauthSubscriber = markReauthRequired;
    return () => { reauthSubscriber = null; };
  }, [markReauthRequired]);

  /**
   * Turn the callback's auth payload into a signed-in session: Firebase Auth
   * (for Firestore rules) + Google tokens in state and at users/{uid}
   * (the server mints access tokens from users/{uid}.refreshToken).
   * Shared by the web cookie flow and the native handoff flow.
   */
  const consumeAuthData = useCallback(async (authData: AuthData): Promise<void> => {
    // Sign into Firebase Auth using the Google credential
    const credential = GoogleAuthProvider.credential(authData.idToken, authData.accessToken);
    const firebaseUserCredential = await signInWithCredential(auth, credential);
    const firebaseUser = firebaseUserCredential.user;
    console.log('[Auth] Signed into Firebase Auth:', firebaseUser.uid);

    // Store tokens in state (keep the old refresh token if Google did not send a new one)
    const nextRefreshToken = authData.refreshToken || refreshToken || undefined;
    setAccessToken(authData.accessToken);
    setRefreshToken(nextRefreshToken ?? null);
    setTokenExpiresAt(authData.expiresAt);

    const newUser: User = {
      uid: firebaseUser.uid,
      email: firebaseUser.email || authData.user.email,
      displayName: firebaseUser.displayName || authData.user.name,
      photoURL: firebaseUser.photoURL || authData.user.picture,
      accessToken: authData.accessToken,
      refreshToken: nextRefreshToken,
    };
    userRef.current = newUser;
    setUser(newUser);

    // Store Google OAuth tokens in Firestore (keyed by Firebase UID)
    await setDoc(doc(db, 'users', firebaseUser.uid), {
      email: newUser.email,
      ...(newUser.displayName !== undefined ? { displayName: newUser.displayName } : {}),
      ...(newUser.photoURL !== undefined ? { photoURL: newUser.photoURL } : {}),
      accessToken: authData.accessToken,
      ...(nextRefreshToken ? { refreshToken: nextRefreshToken } : {}),
      tokenExpiresAt: authData.expiresAt,
      gmailAuthStatus: 'ok',
      updatedAt: new Date().toISOString(),
    }, { merge: true });

    gmailAuthStatusRef.current = 'ok';
    setGmailAuthStatus('ok');
    setError(null);
    setLoading(false);
    console.log('[Auth] OAuth sign-in complete');
  }, [refreshToken]);
  const consumeAuthDataRef = useRef(consumeAuthData);
  useEffect(() => { consumeAuthDataRef.current = consumeAuthData; }, [consumeAuthData]);

  // Check for auth cookie on mount (after OAuth redirect) AND listen to Firebase Auth state
  useEffect(() => {
    let authCookieProcessed = false;

    const processAuthCookie = async () => {
      const authData = readAuthCookie();
      if (!authData) return false;
      console.log('[Auth] Found auth cookie, processing...');
      // Clear the cookie immediately
      clearAuthCookie();
      try {
        await consumeAuthDataRef.current(authData);
        authCookieProcessed = true;
        return true;
      } catch (e) {
        console.error('[Auth] Error processing auth cookie:', e);
        clearAuthCookie();
      }
      return false;
    };

    // Process auth cookie first
    processAuthCookie().then((processed) => {
      if (processed) return;

      // If no cookie, set up Firebase Auth state listener
      const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
        if (authCookieProcessed) return; // Skip if we just processed a cookie

        if (firebaseUser) {
          console.log('[Auth] Firebase Auth state: signed in as', firebaseUser.email);

          // Get stored tokens from Firestore
          try {
            const userDoc = await getDoc(doc(db, 'users', firebaseUser.uid));
            const userData = userDoc.data();

            if (userData?.accessToken) {
              setUser({
                uid: firebaseUser.uid,
                email: firebaseUser.email || userData.email || '',
                displayName: firebaseUser.displayName || userData.displayName,
                photoURL: firebaseUser.photoURL || userData.photoURL,
                accessToken: userData.accessToken,
                refreshToken: userData.refreshToken,
              });
              setAccessToken(userData.accessToken);
              setRefreshToken(userData.refreshToken);
              setTokenExpiresAt(userData.tokenExpiresAt);
              if (userData.gmailAuthStatus === 'reauth_required') {
                gmailAuthStatusRef.current = 'reauth_required';
                setGmailAuthStatus('reauth_required');
              }
              console.log('[Auth] Restored session from Firestore');
            } else {
              // Firebase user exists but no tokens - truly signed out of Gmail
              console.log('[Auth] No tokens found, user needs to re-authenticate');
              setUser(null);
              setError('Session expired. Please sign in again.');
            }
          } catch (e) {
            console.error('[Auth] Error restoring session:', e);
          }
        } else {
          console.log('[Auth] Firebase Auth state: signed out');
          setUser(null);
          setAccessToken(null);
          setRefreshToken(null);
          setTokenExpiresAt(null);
        }

        setLoading(false);
      });

      return () => unsubscribe();
    });
  }, []);

  // Server-side detection (src/lib/server/google-tokens.ts writes
  // users/{uid}.gmailAuthStatus on invalid_grant) flips the banner here too.
  useEffect(() => {
    if (!user?.uid) return;
    const unsubscribe = onSnapshot(doc(db, 'users', user.uid), (snap) => {
      const status = snap.get('gmailAuthStatus') as unknown;
      const next: GmailAuthStatus = status === 'reauth_required' ? 'reauth_required' : 'ok';
      if (next !== gmailAuthStatusRef.current) {
        gmailAuthStatusRef.current = next;
        setGmailAuthStatus(next);
        if (next === 'reauth_required') console.warn('[Auth] Server flagged Gmail session as expired');
      }
    }, (e) => console.error('[Auth] users/{uid} subscription error', e));
    return () => unsubscribe();
  }, [user?.uid]);

  /**
   * Start Google OAuth. Web: same-tab redirect, back to `returnTo` (or `/`)
   * via the cookie flow. Native (iOS shell): Google refuses embedded web
   * views, so open the system browser; the callback comes back through
   * flomail://auth?code=… (handled below) and the app never reloads.
   */
  const startOAuth = useCallback((returnTo?: string) => {
    setError(null);
    const params = new URLSearchParams();
    if (returnTo) params.set('return', returnTo);
    if (isNative()) {
      params.set('platform', 'native');
      void openExternal(`${window.location.origin}/api/auth/google?${params.toString()}`);
      return;
    }
    const qs = params.toString();
    window.location.href = qs ? `/api/auth/google?${qs}` : '/api/auth/google';
  }, []);

  // Redirect to Google OAuth
  const signInWithGoogle = useCallback(() => {
    startOAuth();
  }, [startOAuth]);

  const reconnectGmail = useCallback(() => {
    startOAuth(currentReturnPath());
  }, [startOAuth]);

  // Native: redeem the one-time handoff code the system browser sends us.
  const handledCodesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isNative()) return;

    const handleAuthUrl = async (url: string | null) => {
      if (!url || !url.startsWith(NATIVE_AUTH_URL_PREFIX)) return;
      const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
      const params = new URLSearchParams(query);
      const code = params.get('code');
      const oauthError = params.get('error');
      await closeExternal();
      if (oauthError) {
        console.error('[Auth] Native sign-in failed:', oauthError);
        setError(oauthError === 'access_denied' ? 'Sign-in was cancelled.' : `Sign-in failed (${oauthError}).`);
        return;
      }
      if (!code || handledCodesRef.current.has(code)) return;
      handledCodesRef.current.add(code);
      try {
        const res = await fetch('/api/auth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error || `exchange failed (${res.status})`);
        }
        const { authData } = (await res.json()) as { authData: AuthData };
        await consumeAuthDataRef.current(authData);
      } catch (e) {
        console.error('[Auth] Native handoff failed:', e);
        setError('Sign-in could not be completed. Please try again.');
      }
    };

    const unsubscribe = onAppUrlOpen((url) => { void handleAuthUrl(url); });
    // Cold launch via the URL does not fire appUrlOpen.
    void getLaunchUrl().then(handleAuthUrl);
    return unsubscribe;
  }, []);

  const signOut = useCallback(async () => {
    try {
      // Sign out of Firebase Auth
      await firebaseSignOut(auth);
      setUser(null);
      setAccessToken(null);
      setRefreshToken(null);
      setTokenExpiresAt(null);
      gmailAuthStatusRef.current = 'ok';
      setGmailAuthStatus('ok');
      console.log('[Auth] Signed out');
    } catch (err) {
      console.error('Sign out error:', err);
      setError(err instanceof Error ? err.message : 'Failed to sign out');
    }
  }, []);

  // Refresh the access token using the REAL Google refresh token
  const refreshAccessToken = useCallback(async (): Promise<string | null> => {
    if (!refreshToken) {
      console.warn('[Auth] No refresh token available');
      return null;
    }

    console.log('[Auth] Refreshing access token...');

    try {
      const response = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('[Auth] Token refresh failed:', errorData);
        if (response.status === 401) {
          // Refresh token is invalid (7-day Testing-mode expiry or revoked).
          // Do NOT sign out: keep the Firebase user and app state and show
          // the reconnect banner instead.
          markReauthRequired();
        }
        return null;
      }

      const data = await response.json();
      const newToken = data.accessToken;
      const expiresIn = data.expiresIn || 3600;
      const newExpiresAt = Date.now() + expiresIn * 1000;

      // Update state
      setAccessToken(newToken);
      setTokenExpiresAt(newExpiresAt);
      if (gmailAuthStatusRef.current === 'reauth_required') {
        gmailAuthStatusRef.current = 'ok';
        setGmailAuthStatus('ok');
      }

      // Update Firestore
      if (user?.uid) {
        await setDoc(doc(db, 'users', user.uid), {
          accessToken: newToken,
          tokenExpiresAt: newExpiresAt,
          gmailAuthStatus: 'ok',
          updatedAt: new Date().toISOString(),
        }, { merge: true });
      }

      console.log('[Auth] Token refreshed successfully, expires in', expiresIn, 'seconds');
      return newToken;
    } catch (error) {
      console.error('[Auth] Error refreshing token:', error);
      return null;
    }
  }, [refreshToken, user?.uid, markReauthRequired]);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    // Check if we have a token and it's not expired (with buffer)
    const now = Date.now();
    const isExpired = tokenExpiresAt ? now > (tokenExpiresAt - REFRESH_BUFFER_MS) : true;

    if (accessToken && !isExpired) {
      return accessToken;
    }

    // The refresh token is known-dead: don't hammer /api/auth/refresh.
    // reconnectGmail() is the way out (the banner), which resets the status.
    if (gmailAuthStatusRef.current === 'reauth_required') {
      return null;
    }

    // Token is expired or missing - need to refresh
    if (refreshToken) {
      // Prevent multiple simultaneous refresh calls
      if (refreshingRef.current) {
        return refreshingRef.current;
      }

      refreshingRef.current = refreshAccessToken();
      try {
        const newToken = await refreshingRef.current;
        return newToken;
      } finally {
        refreshingRef.current = null;
      }
    }

    // Try to get from Firestore as fallback
    if (user?.uid) {
      const userDoc = await getDoc(doc(db, 'users', user.uid));
      const userData = userDoc.data();
      const token = userData?.accessToken;
      const storedRefreshToken = userData?.refreshToken;
      const expiresAt = userData?.tokenExpiresAt;

      if (storedRefreshToken && !refreshToken) {
        setRefreshToken(storedRefreshToken);
      }

      if (token && expiresAt && Date.now() < (expiresAt - REFRESH_BUFFER_MS)) {
        setAccessToken(token);
        setTokenExpiresAt(expiresAt);
        return token;
      }

      // Token expired, try refresh with stored refresh token
      if (storedRefreshToken) {
        setRefreshToken(storedRefreshToken);
        return refreshAccessToken();
      }
    }

    return null;
  }, [accessToken, tokenExpiresAt, refreshToken, user?.uid, refreshAccessToken]);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        error,
        gmailAuthStatus,
        signInWithGoogle,
        signOut,
        getAccessToken,
        reconnectGmail,
        handleApiAuthError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
