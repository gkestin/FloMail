/**
 * Links in mail, for display (docs/RENDERING.md §7.5): the real destination (unwrapping Google /
 * Outlook Safe Links / Proofpoint redirectors for DISPLAY only — the click still goes through the
 * wrapper the user's organisation relies on) and the phishing check Thunderbird does: visible text
 * that names a site different from where the link goes. ESP click-trackers are expected for
 * marketing mail and are not flagged by themselves.
 */

export interface LinkInfo {
  /** What the tooltip / confirmation shows: the unwrapped URL. */
  display: string;
  realHost: string;
  suspicious: boolean;
}

/** Google /url?q=, Outlook Safe Links ?url=, Proofpoint v2/v3, generic ?url= / ?u= redirectors. */
export function unwrapRedirect(href: string): string {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return href;
  }
  const h = u.hostname.toLowerCase();
  const param = (k: string): string | null => u.searchParams.get(k);
  if ((/(^|\.)google\.[a-z.]+$/.test(h) && u.pathname === '/url') || h === 'www.google.com') return param('q') || param('url') || href;
  if (/safelinks\.protection\.outlook\.com$/.test(h)) return param('url') || href;
  if (/urldefense\.(proofpoint\.)?com$/.test(h)) {
    const v3 = /\/v3\/__(.+?)__;/.exec(u.pathname + u.search);
    if (v3) return v3[1];
    const v2 = param('u');
    if (v2) return v2.replace(/-/g, '%').replace(/_/g, '/').replace(/%([0-9A-F]{2})/gi, (_m, x: string) => String.fromCharCode(parseInt(x, 16)));
  }
  return href;
}

/** example.co.uk → example.co.uk; mail.news.example.com → example.com (good enough for comparison). */
export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const sld = parts[parts.length - 2];
  const twoLevel = /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(sld) && parts[parts.length - 1].length === 2;
  return parts.slice(twoLevel ? -3 : -2).join('.');
}

import { isTrackingRedirect } from '@/lib/agent/links';

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const URLISH = /^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?:[/:?#]\S*)?$/i;

export function linkInfo(text: string, href: string): LinkInfo {
  const real = unwrapRedirect(href);
  const realHost = hostOf(real);
  const visible = text.trim();
  let suspicious = false;
  if (realHost && /^https?:/i.test(real)) {
    const m = URLISH.exec(visible);
    if (m && !isTrackingRedirect(real)) {
      const shown = registrableDomain(m[1]);
      suspicious = !!shown && shown !== registrableDomain(realHost);
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(realHost)) suspicious = true;
  }
  return { display: real, realHost, suspicious };
}
