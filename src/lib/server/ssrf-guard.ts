/**
 * SSRF guard for server-side fetches of user/LLM-supplied URLs (/api/browse).
 *
 * Deliberately simple: scheme + hostname/IP-literal checks, no DNS resolution.
 * The WHATWG URL parser already normalises exotic IPv4 spellings
 * (`http://2130706433/`, `http://0x7f.1/`, `http://017700000001/`) to dotted
 * quads, so checking `url.hostname` after parsing covers those.
 *
 * Pure module (no 'server-only', no path aliases) so scripts/test-ssrf-guard.mjs
 * can import it directly under Node.
 */

export type UrlCheck =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal', // GCE / Cloud Run metadata server
  'instance-data',            // AWS metadata alias
]);

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

function parseIPv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}

/** True for loopback, private, link-local, CGNAT, multicast, reserved, unspecified and broadcast IPv4. */
export function isPrivateIPv4(parts: number[]): boolean {
  const [a, b] = parts;
  if (a === 0) return true;                       // 0.0.0.0/8 ("this" network)
  if (a === 10) return true;                      // 10.0.0.0/8
  if (a === 127) return true;                     // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true;        // 169.254.0.0/16 link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true;        // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true;                      // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, broadcast
  return false;
}

/** Expands an IPv6 literal (without brackets) into 8 hextets, or null if invalid. */
function expandIPv6(host: string): number[] | null {
  let ip = host.toLowerCase();
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);

  // Embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

/** True for ::, ::1, IPv4-mapped private addresses, fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast). */
export function isPrivateIPv6(host: string): boolean {
  const h = expandIPv6(host);
  if (!h) return true; // unparsable literal: refuse rather than guess
  const allZero = h.slice(0, 7).every((x) => x === 0);
  if (allZero && (h[7] === 0 || h[7] === 1)) return true;        // :: and ::1
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {  // ::ffff:a.b.c.d
    return isPrivateIPv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
  }
  if ((h[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10
  if ((h[0] & 0xff00) === 0xff00) return true;                    // ff00::/8
  if (h[0] === 0x2002) {                                          // 6to4: 2002:AABB:CCDD::/48 embeds IPv4
    return isPrivateIPv4([h[1] >> 8, h[1] & 0xff, h[2] >> 8, h[2] & 0xff]);
  }
  return false;
}

/**
 * Validates a URL for server-side fetching. Allows only http(s) to public
 * hostnames; blocks loopback, private, link-local and metadata addresses.
 */
export function checkPublicHttpUrl(input: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: 'Invalid URL format' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `Unsupported URL scheme: ${url.protocol.replace(':', '')}` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'URLs with embedded credentials are not allowed' };
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) return { ok: false, reason: 'Missing hostname' };

  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const literal = hostname.slice(1, -1);
    if (isPrivateIPv6(literal)) return { ok: false, reason: 'Private or local IPv6 address' };
    return { ok: true, url };
  }

  const v4 = parseIPv4(hostname);
  if (v4) {
    if (isPrivateIPv4(v4)) return { ok: false, reason: 'Private or local IPv4 address' };
    return { ok: true, url };
  }

  if (BLOCKED_HOSTNAMES.has(hostname)) return { ok: false, reason: 'Local hostname is not allowed' };
  if (BLOCKED_HOST_SUFFIXES.some((s) => hostname.endsWith(s))) {
    return { ok: false, reason: 'Internal hostname is not allowed' };
  }
  if (!hostname.includes('.')) {
    // Bare single-label names (intranet hosts, docker service names)
    return { ok: false, reason: 'Single-label hostnames are not allowed' };
  }

  return { ok: true, url };
}
