/**
 * Calendar invitations (docs/RENDERING.md §8): the first VEVENT of a text/calendar part, enough for
 * a Gmail-style card and one spoken line. A small RFC 5545 reader — unfolding, escapes, TZID /
 * UTC / floating / all-day times, organizer and attendees, RRULE in words for the common cases.
 * Pure; time zones via Intl.
 *
 * Two kinds of time, never mixed up:
 *  - absolute (`…Z`, or a TZID we can resolve): a real instant, shown / said in the viewer's zone;
 *  - wall-clock (all-day `VALUE=DATE`, and floating times with neither Z nor TZID): the date and
 *    time as written, the same in every zone. Stored as if UTC and always formatted with
 *    timeZone 'UTC', so the server (UTC) and every client produce the same text (and plan hash).
 */

export interface CalendarEvent {
  method?: string;
  summary: string;
  location?: string;
  description?: string;
  /**
   * Start / end in epoch ms. Absolute times: the instant. Wall-clock times (`floating`): the
   * written fields encoded as if UTC (`Date.UTC(y, m, d, h, min)`) — format them with timeZone
   * 'UTC' (whenText / eventWhen do), never in a local zone. Differences (durations) are valid either way.
   */
  start?: number;
  end?: number;
  allDay: boolean;
  /** All-day or floating (no TZID, no Z): start / end are wall-clock, said and shown as written, in no zone. */
  floating?: boolean;
  /** The TZID the organizer used (for "3 PM Eastern" when it differs from the viewer's). */
  tzid?: string;
  organizer?: { name?: string; email?: string };
  attendees: { name?: string; email?: string; partstat?: string; role?: string }[];
  status?: string;
  sequence: number;
  recurrence?: string;
  /** A conference link found in the location / description / X-props (Zoom, Meet, Teams). */
  joinUrl?: string;
  uid?: string;
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

function unfold(ics: string): string[] {
  return ics.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}

function parseLine(line: string): Prop | null {
  // NAME;PARAM=a;PARAM="b:c":value
  let i = 0;
  let quoted = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    if (c === ':' && !quoted) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  // ";" outside quotes — a scan, not a look-ahead regex (that one was quadratic on long parameter lists)
  const parts: string[] = [];
  let cur = '';
  let inQuote = false;
  for (const ch of head.slice(0, 10_000)) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === ';' && !inQuote) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: parts[0].toUpperCase(), params, value };
}

function unescape(v: string): string {
  return v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();
}

/** Offset (ms) of `tz` at the given UTC instant, via Intl. */
function tzOffset(tz: string, utc: number): number | null {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const parts = Object.fromEntries(f.formatToParts(new Date(utc)).map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
    return asUtc - utc;
  } catch {
    return null;
  }
}

/** Windows zone names Outlook writes as TZID → IANA (the common ones). */
const WINDOWS_TZ: Record<string, string> = {
  'eastern standard time': 'America/New_York',
  'central standard time': 'America/Chicago',
  'mountain standard time': 'America/Denver',
  'pacific standard time': 'America/Los_Angeles',
  'gmt standard time': 'Europe/London',
  'w. europe standard time': 'Europe/Berlin',
  'romance standard time': 'Europe/Paris',
  'central europe standard time': 'Europe/Budapest',
  'india standard time': 'Asia/Kolkata',
  'china standard time': 'Asia/Shanghai',
  'tokyo standard time': 'Asia/Tokyo',
  'aus eastern standard time': 'Australia/Sydney',
  'israel standard time': 'Asia/Jerusalem',
  utc: 'UTC',
};

function ianaOf(tzid: string | undefined): string | undefined {
  if (!tzid) return undefined;
  const t = tzid.replace(/^\/[^/]+\/[^/]+\//, '').replace(/^"|"$/g, '');
  if (WINDOWS_TZ[t.toLowerCase()]) return WINDOWS_TZ[t.toLowerCase()];
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: t });
    return t;
  } catch {
    return undefined;
  }
}

interface ParsedTime {
  at?: number;
  allDay: boolean;
  /** Wall-clock (all-day or floating): `at` holds the written fields as if UTC. */
  floating: boolean;
  tzid?: string;
}

function parseTime(p: Prop): ParsedTime {
  const v = p.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (date || p.params.VALUE === 'DATE') {
    const m = date ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (!m) return { allDay: true, floating: true };
    // a date has no zone: the written day, as if UTC (never `new Date(y, m, d)` — that is the runtime's zone)
    return { at: Date.UTC(+m[1], +m[2] - 1, +m[3]), allDay: true, floating: true };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(v);
  if (!m) return { allDay: false, floating: false };
  const [, y, mo, d, h, mi, s, z] = m;
  const naive = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s || 0));
  if (z) return { at: naive, allDay: false, floating: false };
  const tz = ianaOf(p.params.TZID);
  if (tz) {
    const off1 = tzOffset(tz, naive) ?? 0;
    const off2 = tzOffset(tz, naive - off1) ?? off1;
    return { at: naive - off2, allDay: false, floating: false, tzid: tz };
  }
  // floating (or a TZID we cannot resolve): the wall-clock time as written, as if UTC
  return { at: naive, allDay: false, floating: true };
}

function person(p: Prop): { name?: string; email?: string } {
  const email = p.value.replace(/^mailto:/i, '').trim() || undefined;
  const name = p.params.CN ? p.params.CN.replace(/^"|"$/g, '') : undefined;
  return { name: name && name !== email ? name : undefined, email };
}

const DAYS: Record<string, string> = { MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday' };

function rruleText(rule: string): string | undefined {
  const r = Object.fromEntries(rule.split(';').map((kv) => kv.split('=') as [string, string]));
  const interval = parseInt(r.INTERVAL || '1', 10);
  const days = (r.BYDAY || '').split(',').filter(Boolean).map((d) => DAYS[d.replace(/^[-+]?\d+/, '')]).filter(Boolean);
  switch (r.FREQ) {
    case 'DAILY':
      return interval === 1 ? 'Every day' : `Every ${interval} days`;
    case 'WEEKLY':
      if (days.length === 5 && !days.includes('Saturday') && !days.includes('Sunday')) return 'Every weekday';
      return `${interval === 1 ? 'Weekly' : `Every ${interval} weeks`}${days.length ? ` on ${days.join(', ')}` : ''}`;
    case 'MONTHLY':
      return interval === 1 ? 'Monthly' : `Every ${interval} months`;
    case 'YEARLY':
      return 'Yearly';
    default:
      return undefined;
  }
}

const JOIN_RE = /https:\/\/(?:[\w-]+\.)?(?:zoom\.us\/j\/[^\s<>"]+|meet\.google\.com\/[a-z-]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s<>"]+|teams\.live\.com\/meet\/[^\s<>"]+|[\w-]+\.webex\.com\/[^\s<>"]+|whereby\.com\/[^\s<>"]+|around\.co\/[^\s<>"]+)/i;

/**
 * A conference X-property's value as a Join link only when it is an https: link to a known meeting host
 * (JOIN_RE, from its first character). The sender writes it, and the card's Join button opens it.
 */
function meetingUrl(raw: string): string | undefined {
  const u = raw.trim();
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  const m = JOIN_RE.exec(u);
  if (!m || m.index !== 0) return undefined;
  try {
    return new URL(m[0]).host === url.host ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The host a Join link goes to ("zoom.us", "meet.google.com"), shown on the button. */
export function joinHost(joinUrl: string): string {
  try {
    return new URL(joinUrl).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function parseCalendar(ics: string | undefined, method?: string): CalendarEvent | null {
  if (!ics || !/BEGIN:VEVENT/i.test(ics)) return null;
  const lines = unfold(ics);
  let inEvent = false;
  let depth = 0;
  let cal: string | undefined;
  const props: Prop[] = [];
  for (const line of lines) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === 'METHOD' && !inEvent) cal = p.value.trim().toUpperCase();
    if (p.name === 'BEGIN' && p.value.toUpperCase() === 'VEVENT') {
      if (props.length) break; // first event only
      inEvent = true;
      continue;
    }
    if (!inEvent) continue;
    if (p.name === 'BEGIN') depth++;
    else if (p.name === 'END') {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0) props.push(p);
  }
  const get = (n: string): Prop | undefined => props.find((p) => p.name === n);
  const startP = get('DTSTART');
  const endP = get('DTEND');
  const start: ParsedTime = startP ? parseTime(startP) : { allDay: false, floating: false };
  const endT = endP ? parseTime(endP) : undefined;
  // DTEND must have DTSTART's kind (RFC 5545 §3.6.1); a mismatched one would mix an instant with a wall clock.
  let end = endT && endT.floating === start.floating ? endT.at : undefined;
  const dur = get('DURATION')?.value;
  if (!end && start.at && dur) {
    const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(dur);
    if (m) end = start.at + ((+(m[1] || 0) * 7 + +(m[2] || 0)) * 86_400 + +(m[3] || 0) * 3600 + +(m[4] || 0) * 60) * 1000;
  }
  const description = get('DESCRIPTION') ? unescape(get('DESCRIPTION')!.value) : undefined;
  const location = get('LOCATION') ? unescape(get('LOCATION')!.value) : undefined;
  const xJoin = props.find((p) => /^X-(GOOGLE-CONFERENCE|MICROSOFT-SKYPETEAMSMEETINGURL|MICROSOFT-ONLINEMEETINGCONFLINK)$/.test(p.name))?.value;
  const joinUrl = (xJoin && meetingUrl(xJoin)) || (location && JOIN_RE.exec(location)?.[0]) || (description && JOIN_RE.exec(description)?.[0]) || undefined;
  const rrule = get('RRULE')?.value;
  return {
    method: (method || cal || '').toUpperCase() || undefined,
    summary: get('SUMMARY') ? unescape(get('SUMMARY')!.value) : '(No title)',
    location,
    description,
    start: start.at,
    end,
    allDay: start.allDay,
    ...(start.floating && start.at !== undefined ? { floating: true } : {}),
    tzid: start.tzid,
    organizer: get('ORGANIZER') ? person(get('ORGANIZER')!) : undefined,
    attendees: props.filter((p) => p.name === 'ATTENDEE').map((p) => ({ ...person(p), partstat: p.params.PARTSTAT, role: p.params.ROLE })),
    status: get('STATUS')?.value.toUpperCase(),
    sequence: parseInt(get('SEQUENCE')?.value || '0', 10) || 0,
    recurrence: rrule ? rruleText(rrule) : undefined,
    joinUrl,
    uid: get('UID')?.value,
  };
}

/** True when the event's times are wall-clock (all-day or floating): shown and said as written, in no zone. */
export function isWallClock(ev: Pick<CalendarEvent, 'allDay' | 'floating'>): boolean {
  return ev.allDay || !!ev.floating;
}

/**
 * "Tuesday, December 1 · 3:00 – 3:30 PM" — the card's When line. Absolute times in `tz` (the
 * viewer's zone; the runtime's when absent); all-day and floating times as written, whatever `tz`.
 */
export function whenText(ev: CalendarEvent, tz?: string, locale = 'en-US'): string {
  if (!ev.start) return '';
  const zone = isWallClock(ev) ? 'UTC' : tz;
  const opt = (o: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions => (zone ? { ...o, timeZone: zone } : o);
  const day = new Intl.DateTimeFormat(locale, opt({ weekday: 'long', month: 'long', day: 'numeric' })).format(ev.start);
  if (ev.allDay) return `${day} · All day`;
  const t = new Intl.DateTimeFormat(locale, opt({ hour: 'numeric', minute: '2-digit' }));
  let s = t.format(ev.start);
  if (!ev.end) return `${day} · ${s}`;
  const sameDay = new Intl.DateTimeFormat(locale, opt({ year: 'numeric', month: 'numeric', day: 'numeric' })).format(ev.start) === new Intl.DateTimeFormat(locale, opt({ year: 'numeric', month: 'numeric', day: 'numeric' })).format(ev.end);
  const e = sameDay ? t.format(ev.end) : new Intl.DateTimeFormat(locale, opt({ weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })).format(ev.end);
  const mer = / ([AP]M)$/.exec(s);
  if (sameDay && mer && e.endsWith(mer[0])) s = s.slice(0, -mer[0].length);
  return `${day} · ${s} – ${e}`;
}

/** Minutes between start and end. */
export function durationMinutes(ev: CalendarEvent): number | null {
  return ev.start && ev.end ? Math.round((ev.end - ev.start) / 60_000) : null;
}
