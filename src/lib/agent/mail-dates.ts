/**
 * Spoken time spans → Gmail date bounds in the USER'S time zone
 * (docs/VOICE-TOOLS.md §3.2 step 2): Gmail reads after:/before: date strings
 * as Pacific time, so every bound is compiled to epoch seconds here. Fuzzy
 * spans ("last month") widen by a week; ranking prefers hits inside the span.
 * Pure.
 */

export interface DateSpan {
  /** Inclusive lower bound, epoch ms. */
  after?: number;
  /** Exclusive upper bound, epoch ms. */
  before?: number;
  /** The span without widening (for ranking by closeness). */
  core?: { after?: number; before?: number };
  /** How it is said back ("last month", "since Monday"). */
  label: string;
}

const DAY = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fourteen: 14, thirty: 30 };

/** Local calendar parts of `t` in `tz`. */
function parts(t: number, tz: string): { y: number; m: number; d: number; wd: number; h: number; min: number } {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'long', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  const get = (type: string): string => f.formatToParts(new Date(t)).find((p) => p.type === type)?.value || '0';
  return { y: +get('year'), m: +get('month') - 1, d: +get('day'), wd: WEEKDAYS.indexOf(get('weekday').toLowerCase()), h: +get('hour') % 24, min: +get('minute') };
}

/** Epoch ms of local wall time y-m-d h:min in `tz` (handles DST by correcting the offset twice). */
export function zonedTime(y: number, m: number, d: number, tz: string, h = 0, min = 0): number {
  let t = Date.UTC(y, m, d, h, min);
  for (let i = 0; i < 2; i++) {
    const p = parts(t, tz);
    const asUtc = Date.UTC(p.y, p.m, p.d, p.h, p.min);
    t += Date.UTC(y, m, d, h, min) - asUtc;
  }
  return t;
}

function startOfDay(t: number, tz: string): number {
  const p = parts(t, tz);
  return zonedTime(p.y, p.m, p.d, tz);
}

function addDays(dayStart: number, n: number, tz: string): number {
  const p = parts(dayStart + n * DAY + 12 * 3_600_000, tz);
  return zonedTime(p.y, p.m, p.d, tz);
}

function widen(span: { after?: number; before?: number }, label: string, days = 7): DateSpan {
  return { after: span.after !== undefined ? span.after - days * DAY : undefined, before: span.before !== undefined ? span.before + days * DAY : undefined, core: span, label };
}

/** "9", "9:30", "noon" — how a time of day is said. */
export function spokenClock(t: number, tz: string): string {
  const p = parts(t, tz);
  if (p.h === 12 && p.min === 0) return 'noon';
  const h = p.h % 12 || 12;
  return p.min ? `${h}:${String(p.min).padStart(2, '0')}` : `${h}`;
}

/** Parses an ISO date (YYYY-MM-DD) as a local day start in `tz`. */
function isoDay(s: string, tz: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s.trim());
  return m ? zonedTime(+m[1], +m[2] - 1, +m[3], tz) : undefined;
}

/**
 * A spoken phrase or explicit dates → bounds. Unknown phrases → null (the
 * search runs without dates and says so in its trace).
 */
export function compileWhen(when: { phrase?: string; after?: string; before?: string } | undefined, now: number, tz = 'UTC'): DateSpan | null {
  if (!when) return null;
  if (!when.phrase) {
    const after = when.after ? isoDay(when.after, tz) : undefined;
    const beforeDay = when.before ? isoDay(when.before, tz) : undefined;
    if (after === undefined && beforeDay === undefined) return null;
    return { after, before: beforeDay !== undefined ? addDays(beforeDay, 1, tz) : undefined, label: [when.after && `from ${when.after}`, when.before && `to ${when.before}`].filter(Boolean).join(' ') };
  }
  const phrase = when.phrase.toLowerCase().replace(/[^a-z0-9: ]/g, ' ').replace(/\s+/g, ' ').trim();
  const today = startOfDay(now, tz);
  const p = parts(now, tz);
  if (/^(today|this morning|this afternoon|tonight)$/.test(phrase)) return { after: today, label: phrase };
  if (phrase === 'yesterday') return { after: addDays(today, -1, tz), before: today, label: phrase };
  if (phrase === 'this week') return { after: addDays(today, -((p.wd + 6) % 7), tz), label: phrase };
  if (phrase === 'last week') {
    const monday = addDays(today, -((p.wd + 6) % 7), tz);
    return widen({ after: addDays(monday, -7, tz), before: monday }, phrase, 2);
  }
  if (phrase === 'this month') return { after: zonedTime(p.y, p.m, 1, tz), label: phrase };
  if (phrase === 'last month') return widen({ after: zonedTime(p.y, p.m - 1, 1, tz), before: zonedTime(p.y, p.m, 1, tz) }, phrase);
  if (phrase === 'this year') return { after: zonedTime(p.y, 0, 1, tz), label: phrase };
  if (phrase === 'last year') return widen({ after: zonedTime(p.y - 1, 0, 1, tz), before: zonedTime(p.y, 0, 1, tz) }, phrase);
  let m = /^(?:in the )?(?:last|past) (\w+) (day|week|month)s?$/.exec(phrase);
  if (m && (NUMBERS[m[1]] || +m[1])) {
    const n = NUMBERS[m[1]] || +m[1];
    const days = m[2] === 'day' ? n : m[2] === 'week' ? 7 * n : 30 * n;
    return { after: addDays(today, -days, tz), label: phrase };
  }
  m = /^(\w+) (day|week|month)s? ago$/.exec(phrase);
  if (m && (NUMBERS[m[1]] || +m[1])) {
    const n = NUMBERS[m[1]] || +m[1];
    const days = m[2] === 'day' ? n : m[2] === 'week' ? 7 * n : 30 * n;
    const center = addDays(today, -days, tz);
    return widen({ after: center, before: addDays(center, 1, tz) }, phrase, m[2] === 'day' ? 1 : 7);
  }
  m = /^since (?:last )?(\w+)$/.exec(phrase);
  if (m && WEEKDAYS.includes(m[1])) {
    const back = (p.wd - WEEKDAYS.indexOf(m[1]) + 7) % 7 || 7;
    return { after: addDays(today, -back, tz), label: phrase };
  }
  m = /^since (\d{1,2})(?::(\d{2}))? ?(am|pm)?$/.exec(phrase);
  if (m) {
    let h = +m[1] % 12;
    if (m[3] === 'pm' || (!m[3] && h < 7)) h += 12;
    return { after: zonedTime(p.y, p.m, p.d, tz, h, +(m[2] || 0)), label: phrase };
  }
  if (/^since (this morning|the morning)$/.test(phrase)) return { after: zonedTime(p.y, p.m, p.d, tz, 9), label: phrase };
  m = /^(?:in |last |this )?(\w+)$/.exec(phrase);
  if (m && MONTHS.includes(m[1])) {
    const month = MONTHS.indexOf(m[1]);
    const year = month > p.m ? p.y - 1 : p.y;
    return widen({ after: zonedTime(year, month, 1, tz), before: zonedTime(year, month + 1, 1, tz) }, `in ${m[1][0].toUpperCase()}${m[1].slice(1)}`);
  }
  if (WEEKDAYS.includes(phrase.replace(/^(on |last )/, ''))) {
    const wd = WEEKDAYS.indexOf(phrase.replace(/^(on |last )/, ''));
    const back = (p.wd - wd + 7) % 7 || 7;
    const day = addDays(today, -back, tz);
    return widen({ after: day, before: addDays(day, 1, tz) }, phrase, 1);
  }
  return null;
}

/** Gmail operators for a span, in epoch seconds (never date strings). */
export function dateOperators(span: DateSpan | null): string[] {
  if (!span) return [];
  const out: string[] = [];
  if (span.after !== undefined) out.push(`after:${Math.floor(span.after / 1000)}`);
  if (span.before !== undefined) out.push(`before:${Math.floor(span.before / 1000)}`);
  return out;
}

/**
 * The default start of "what's new" (§14.8): the later of the start of the last
 * voice session and 9 AM today, in the user's time zone.
 */
export function catchUpSince(lastVoiceSessionAt: number | undefined, now: number, tz = 'UTC'): number {
  const p = parts(now, tz);
  const nine = zonedTime(p.y, p.m, p.d, tz, 9);
  const base = nine <= now ? nine : startOfDay(now, tz);
  return Math.max(base, lastVoiceSessionAt && lastVoiceSessionAt < now ? lastVoiceSessionAt : 0);
}

/** "Tuesday" within the week, "November 3" this year, "September 15, 2025" before. */
export function spokenDay(t: number, now: number, tz = 'UTC'): string {
  const today = startOfDay(now, tz);
  if (t >= today) return 'today';
  if (t >= addDays(today, -1, tz)) return 'yesterday';
  const p = parts(t, tz);
  const n = parts(now, tz);
  if (t >= addDays(today, -6, tz)) return WEEKDAYS[p.wd][0].toUpperCase() + WEEKDAYS[p.wd].slice(1);
  const md = `${MONTHS[p.m][0].toUpperCase()}${MONTHS[p.m].slice(1)} ${p.d}`;
  return p.y === n.y ? md : `${md}, ${p.y}`;
}
