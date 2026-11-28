/**
 * Links in mail (docs/VOICE-TOOLS.md §13.5, §14.13): which may be opened for the user and which
 * never are. Pure.
 *
 *  - Action links are never fetched, whoever asks: a path segment or query parameter that IS an
 *    action (unsubscribe, verify, confirm, sign-in, password reset, RSVP, accept / decline, magic
 *    links, OAuth callbacks, tokens) — not a word that merely appears somewhere in the URL.
 *  - Click-tracking redirects (ESP click hosts, "safe links" wrappers, a URL inside a parameter)
 *    are never fetched either: opening one tells the sender the user clicked.
 *  - The focused email's own links may be opened when the user's words ask to open a link.
 */
import type { EmailThread } from '@/types';

/** A path segment that is one of these (separators dropped: "sign-in" = "signin") is an action. */
const ACTION_SEGMENTS = new Set([
  'unsubscribe', 'unsub', 'optout', 'verify', 'verification', 'confirm', 'confirmation', 'activate', 'activation',
  'signin', 'login', 'logon', 'signon', 'sso', 'oauth', 'oauth2', 'authorize', 'authorise', 'password', 'reset',
  'resetpassword', 'passwordreset', 'rsvp', 'magiclink', 'oneclick', 'accept', 'decline', 'approve',
]);
/** …or starts / ends with one of these words in a short slug ("confirm-email", "password-reset"). */
const ACTION_WORDS = new Set(['unsubscribe', 'verify', 'verification', 'confirm', 'confirmation', 'activate', 'activation', 'reset', 'password', 'rsvp', 'accept', 'decline', 'approve', 'login', 'signin', 'magic', 'oauth', 'authorize']);
/** Query parameters that carry an action or a credential. */
const ACTION_PARAM = /^(token|auth|otp|magic|unsubscribe|unsub|optout|confirm|verify|reset)$|_?token$/;

/** Action links are never fetched, whoever asks (unsubscribe, verify, sign-in, RSVP tokens …). */
export function isActionLink(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  for (const raw of u.pathname.toLowerCase().split('/')) {
    let seg = raw;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      /* keep raw */
    }
    seg = seg.replace(/\.(php|aspx?|html?|jsp|cgi)$/, '');
    if (!seg) continue;
    if (ACTION_SEGMENTS.has(seg.replace(/[-_.\s]+/g, ''))) return true;
    const words = seg.split(/[-_.\s]+/).filter(Boolean);
    if (words.length >= 2 && words.length <= 3 && (ACTION_WORDS.has(words[0]) || ACTION_WORDS.has(words[words.length - 1]))) return true;
  }
  for (const key of u.searchParams.keys()) if (ACTION_PARAM.test(key.toLowerCase())) return true;
  return u.searchParams.has('code') && u.searchParams.has('state'); // an OAuth callback
}

const TRACKER_HOSTS = /(^|\.)(safelinks\.protection\.outlook\.com|urldefense\.(com|proofpoint\.com)|l\.facebook\.com|lm\.facebook\.com|t\.co|lnkd\.in|mandrillapp\.com|list-manage\.com|sendgrid\.net|hubspotlinks\.com|mjt\.lu|rs6\.net|exct\.net|createsend\d*\.com|cmail\d+\.com|mailgun\.org|sparkpostmail\.com|mcsv\.net|bit\.ly|ow\.ly|tinyurl\.com)$/;
const TRACKER_SUBDOMAIN = /^(click|clicks|track|tracking|trk|links?|email|e|em|go|r|url\d*)\./;
const TRACKER_PATH = /^\/(ls\/click|wf\/click|track\/click|ss\/c|e\/c|cl0|c\/[a-z0-9]{8,}|click|clicks|redirect|r\/[a-z0-9]{6,})(\/|$)/i;

/** A click-tracking redirect (opening it would tell the sender the user clicked); never fetched. */
export function isTrackingRedirect(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (TRACKER_HOSTS.test(host)) return true;
  if (TRACKER_SUBDOMAIN.test(host) && host.split('.').length >= 3) return true;
  if (TRACKER_PATH.test(u.pathname)) return true;
  // A URL wrapped in a parameter (?url=https://…, ?u=https%3A%2F%2F…).
  for (const v of u.searchParams.values()) if (/^https?:\/\//i.test(v.trim())) return true;
  return false;
}

/** Tracking parameters stripped before a URL is compared or fetched (§13.5). */
export function stripTracking(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) if (/^(utm_\w+|mc_\w+|fbclid|gclid|mkt_tok|_hs\w+|ref|ref_src)$/i.test(key)) u.searchParams.delete(key);
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

export interface EmailLink {
  url: string;
  /** The anchor's words, when it had any. */
  text?: string;
}

const MAX_LINKS = 60;

function decodeEntities(s: string): string {
  return s.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&#x2f;|&#47;/gi, '/');
}

/** The http(s) links of an email's messages (latest first): anchors of the HTML body, then URLs in the text. */
export function emailLinks(thread: Pick<EmailThread, 'messages'> | null | undefined, options: { latestOnly?: boolean } = {}): EmailLink[] {
  if (!thread) return [];
  const messages = [...thread.messages].reverse().slice(0, options.latestOnly ? 1 : undefined);
  const out: EmailLink[] = [];
  const seen = new Set<string>();
  const add = (raw: string, text?: string): void => {
    const url = decodeEntities(raw.trim());
    if (!/^https?:\/\//i.test(url) || out.length >= MAX_LINKS) return;
    const key = stripTracking(url);
    if (seen.has(key)) return;
    seen.add(key);
    const words = text ? decodeEntities(text.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    out.push({ url, ...(words ? { text: words } : {}) });
  };
  for (const m of messages) {
    for (const a of (m.bodyHtml || '').matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) add(a[1] ?? a[2] ?? a[3] ?? '', a[4]);
    for (const u of (m.body || '').matchAll(/https?:\/\/[^\s<>"')\]]+/g)) add(u[0].replace(/[.,;:!?]+$/, ''));
  }
  return out;
}

/** Links worth offering the model: neither action links nor trackers. */
export function openableLinks(links: readonly EmailLink[]): EmailLink[] {
  return links.filter((l) => !isActionLink(l.url) && !isTrackingRedirect(l.url));
}

/** The user's words ask to open a link ("open the link in this email", "read the article", "go to their website"). */
export function asksToOpenLink(userText: string | undefined): boolean {
  const t = (userText || '').toLowerCase();
  return /\b(open|follow|click|visit|go to|read|check out|show me|pull up|look at|load|take me to)\b/.test(t) && /\b(links?|url|website|site|web ?page|page|article|post)\b/.test(t);
}

/** Two URLs name the same page (tracking parameters and fragments aside). */
export function sameUrl(a: string, b: string): boolean {
  return stripTracking(a) === stripTracking(b);
}
