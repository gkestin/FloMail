/**
 * Links in mail, for display (docs/RENDERING.md §7.5): the real destination (unwrapping Google /
 * Outlook Safe Links / Proofpoint redirectors for DISPLAY only — the click still goes through the
 * wrapper the user's organisation relies on) and the phishing check Thunderbird does: visible text
 * that names a site different from where the link goes. Click trackers of the big mail services
 * (a curated list — not any "click." subdomain or "?u=https://…" parameter, which anyone can register
 * or append) are expected in marketing mail and are not flagged by themselves.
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
  const web = (v: string | null): string | null => (v && /^https?:\/\//i.test(v.trim()) ? v.trim() : null);
  if (/(^|\.)google\.[a-z.]+$/.test(h) && u.pathname === '/url') return web(param('q')) || web(param('url')) || href;
  if (/(^|\.)safelinks\.protection\.outlook\.com$/.test(h)) return web(param('url')) || href;
  if (/(^|\.)urldefense\.(proofpoint\.)?com$/.test(h)) {
    const v3 = /\/v3\/__(.+?)__;/.exec(u.pathname + u.search);
    if (v3 && web(v3[1])) return v3[1];
    const v2 = param('u');
    if (v2) {
      const decoded = v2.replace(/-/g, '%').replace(/_/g, '/').replace(/%([0-9A-F]{2})/gi, (_m, x: string) => String.fromCharCode(parseInt(x, 16)));
      if (web(decoded)) return decoded;
    }
  }
  return href;
}

/** Click trackers of the large mail services: a link through one is expected and says nothing by itself. */
const ESP_TRACKERS = /(^|\.)(list-manage\.com|mcsv\.net|sendgrid\.net|mandrillapp\.com|hubspotlinks\.com|hs-sites\.com|mjt\.lu|rs6\.net|exct\.net|createsend\d*\.com|cmail\d+\.com|mailgun\.org|sparkpostmail\.com|klclick\d*\.com|klaviyomail\.com|mailchimpapp\.net|constantcontact\.com|convertkit-mail\d*\.com|ck\.page|substack\.com|beehiiv\.com|mlsend\.com|customeriomail\.com|braze\.(com|eu)|iterable\.com|amazonses\.com|awstrack\.me|salesforce\.com|pardot\.com|marketo\.com|mktossl\.com|acemlna\.com|lt\.emlnk\d*\.com|e2ma\.net|linkedin\.com|lnkd\.in|t\.co|l\.facebook\.com|lm\.facebook\.com)$/;

/** example.co.uk → example.co.uk; mail.news.example.com → example.com (good enough for comparison). */
export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const sld = parts[parts.length - 2];
  const twoLevel = /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(sld) && parts[parts.length - 1].length === 2;
  return parts.slice(twoLevel ? -3 : -2).join('.');
}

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
    if (m && !ESP_TRACKERS.test(realHost)) {
      const shown = registrableDomain(m[1]);
      suspicious = !!shown && shown !== registrableDomain(realHost);
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(realHost)) suspicious = true;
  }
  return { display: real, realHost, suspicious };
}
