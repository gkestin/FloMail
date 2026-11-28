/**
 * Native (Capacitor iOS shell) glue. Every export is safe to call in the
 * browser and during SSR: on the web each one is a no-op or falls back to the
 * equivalent browser behaviour. Capacitor plugins are imported lazily inside
 * the functions so they never run at module-evaluation time.
 *
 * The native shell loads the deployed site in a WKWebView (see
 * capacitor.config.ts), so this same web bundle runs in both places; the
 * bridge object (`window.Capacitor` with a native platform id) is what tells
 * them apart.
 */
import { Capacitor } from '@capacitor/core';

export type NativePlatform = 'ios' | 'android' | 'web';

/** True when running inside the Capacitor shell (iOS or Android). */
export function isNative(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function nativePlatform(): NativePlatform {
  if (!isNative()) return 'web';
  const p = Capacitor.getPlatform();
  return p === 'ios' || p === 'android' ? p : 'web';
}

/** What openExternal opens (mail hands it URLs; a javascript: or data: URL is never navigated to). */
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'sms:']);

function externalScheme(url: string): boolean {
  try {
    return EXTERNAL_SCHEMES.has(new URL(url, typeof window !== 'undefined' ? window.location.href : 'https://localhost/').protocol);
  } catch {
    return false;
  }
}

/**
 * Open a URL outside the web view. Native: SFSafariViewController / system
 * browser (required for Google OAuth, which refuses embedded web views).
 * Web: same-tab navigation when `sameTabOnWeb` is set, otherwise a new tab.
 * Only http(s), mailto, tel and sms URLs are opened.
 */
export async function openExternal(url: string, opts: { sameTabOnWeb?: boolean } = {}): Promise<void> {
  if (!externalScheme(url)) {
    console.warn('[native] openExternal refused a URL scheme');
    return;
  }
  if (isNative()) {
    try {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url });
      return;
    } catch (e) {
      console.warn('[native] Browser.open failed, falling back to window.open', e);
    }
  }
  if (typeof window === 'undefined') return;
  if (opts.sameTabOnWeb) {
    window.location.href = url;
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

/** Close the in-app browser opened by openExternal (native only; no-op on web). */
export async function closeExternal(): Promise<void> {
  if (!isNative()) return;
  try {
    const { Browser } = await import('@capacitor/browser');
    await Browser.close();
  } catch {
    // Browser may already be closed (user swiped it away) - ignore.
  }
}

/**
 * Subscribe to the app being opened with a URL (custom scheme `flomail://`
 * or a universal link). Returns an unsubscribe function. No-op on web.
 */
export function onAppUrlOpen(cb: (url: string) => void): () => void {
  if (!isNative()) return () => {};
  let disposed = false;
  let remove: (() => Promise<void>) | null = null;
  import('@capacitor/app')
    .then(({ App }) => App.addListener('appUrlOpen', (ev) => cb(ev.url)))
    .then((handle) => {
      if (disposed) void handle.remove();
      else remove = () => handle.remove();
    })
    .catch((e) => console.warn('[native] appUrlOpen listener failed', e));
  return () => {
    disposed = true;
    if (remove) void remove();
  };
}

/**
 * Returns the URL the app was cold-launched with, if any (native only).
 * `appUrlOpen` is not fired for a cold launch on iOS, so callers that need
 * the launch URL should check this once on mount.
 */
export async function getLaunchUrl(): Promise<string | null> {
  if (!isNative()) return null;
  try {
    const { App } = await import('@capacitor/app');
    const launch = await App.getLaunchUrl();
    return launch?.url ?? null;
  } catch {
    return null;
  }
}

/**
 * Keep the device awake (screen on) while a voice session runs. The iOS
 * shell declares UIBackgroundModes=audio so the mic survives the lock
 * screen; keep-awake just stops the auto-lock from kicking in while the
 * user is looking at the transcript. No-op on web.
 */
export async function keepAwake(on: boolean): Promise<void> {
  if (!isNative()) return;
  try {
    const { KeepAwake } = await import('@capacitor-community/keep-awake');
    const { isSupported } = await KeepAwake.isSupported();
    if (!isSupported) return;
    if (on) await KeepAwake.keepAwake();
    else await KeepAwake.allowSleep();
  } catch (e) {
    console.warn('[native] keepAwake failed', e);
  }
}
