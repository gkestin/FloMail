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
  // only Google's own hosts ("google.attacker.example" is not Google)
  if (/^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(h) && u.pathname === '/url') return web(param('q')) || web(param('url')) || href;
  if (/(^|\.)safelinks\.protection\.outlook\.com$/.test(h)) return web(param('url')) || href;
  if (/(^|\.)urldefense\.(proofpoint\.)?com$/.test(h)) {
    // "/v3/__<url>__;…" by indexOf (a lazy regex here was quadratic on repeated "/v3/__")
    const path = (u.pathname + u.search).slice(0, 8000);
    const a = path.indexOf('/v3/__');
    const b = a >= 0 ? path.indexOf('__;', a + 6) : -1;
    const v3 = b > a + 6 ? path.slice(a + 6, b) : '';
    if (v3 && web(v3)) return v3;
    const v2 = param('u');
    if (v2) {
      const decoded = v2.replace(/-/g, '%').replace(/_/g, '/').replace(/%([0-9A-F]{2})/gi, (_m, x: string) => String.fromCharCode(parseInt(x, 16)));
      if (web(decoded)) return decoded;
    }
  }
  return href;
}

/** Click trackers of the large mail services: a link through one is expected and says nothing by itself. */
/**
 * Pure click-redirect hosts of the big mail services — never hosts where anyone can publish a page
 * (substack, ck.page, hs-sites, linkedin posts) or a shortener anyone can point anywhere (t.co, bit.ly):
 * a link through one of those is judged like any other.
 */
const ESP_TRACKERS = /(^|\.)(list-manage\.com|mcsv\.net|sendgrid\.net|mandrillapp\.com|hubspotlinks\.com|mjt\.lu|rs6\.net|exct\.net|createsend\d*\.com|cmail\d+\.com|mailgun\.org|sparkpostmail\.com|klclick\d*\.com|convertkit-mail\d*\.com|mlsend\.com|customeriomail\.com|iterable\.com|awstrack\.me|pardot\.com|mktossl\.com|acemlna\.com|e2ma\.net|adobe-campaign\.com|campaign\.adobe\.com|neolane\.net|sfmc-content\.com|exacttarget\.com|bmetrack\.com)$/;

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

/** What a reader sees as a link's text: invisible format characters gone, full-width forms folded, trailing punctuation off. */
export function visibleLinkText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\p{Cf}\u00ad]/gu, '')
    .trim()
    .replace(/[.,;:!?)\]}'"»›]+$/u, '');
}

export function linkInfo(text: string, href: string): LinkInfo {
  const real = unwrapRedirect(href);
  const realHost = hostOf(real);
  const visible = visibleLinkText(text).slice(0, 300);
  let suspicious = false;
  if (realHost && /^https?:/i.test(real)) {
    const m = URLISH.exec(visible);
    if (m && !ESP_TRACKERS.test(realHost)) {
      const shown = registrableDomain(m[1]);
      // a plain-text wrapper URL shown as the link text ("https://…safelinks…?url=https://x.com") names the same place
      const shownReal = /^https?:\/\//i.test(visible) ? registrableDomain(hostOf(unwrapRedirect(visible))) : '';
      suspicious = !!shown && shown !== registrableDomain(realHost) && shownReal !== registrableDomain(realHost);
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(realHost)) suspicious = true;
  }
  return { display: real, realHost, suspicious };
}
