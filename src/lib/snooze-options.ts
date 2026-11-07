/**
 * THE snooze preset table. One source of truth for:
 *  - the SnoozePicker (labels, preview times, "Repeat last"),
 *  - the client-side snooze flows (FloMailApp / InboxList via snooze-persistence),
 *  - the v1 agent snooze handlers (ChatInterface / VoiceModeInterface),
 *  - the v1 `snooze_email` tool schema (agent-tools.ts),
 *  - the v2 server-side snooze tool (import `SNOOZE_OPTIONS` / `computeSnoozeUntil`).
 *
 * UX contract (docs/UX-INTENT.md): "picker presets and agent presets must be the
 * same table". If you need a new preset, add it here and nowhere else.
 *
 * Canonical times (Gmail-like, all in the user's LOCAL time):
 *   later_today    6:00 PM today if it is before 3:00 PM, otherwise now + 4 h
 *                  rounded to the nearest full hour.
 *   tomorrow       tomorrow 8:00 AM
 *   this_weekend   Saturday 8:00 AM (on Saturday or Sunday → next Saturday)
 *   next_week      Monday 8:00 AM (on Monday → next Monday)
 *   in_30_minutes  now + 30 min (exact, no rounding)
 *   in_1_hour      now + 1 h
 *   in_3_hours     now + 3 h
 *   custom         the date the user picked (required)
 *
 * Time zones: on the client, `compute(now)` uses the browser's local time, which
 * is what the user sees in the picker. On the server (no reliable local zone)
 * pass `{ timeZone }` with the user's IANA zone so "tomorrow 8 AM" is 8 AM for
 * them, not 8 AM UTC. The server-side snooze tool should prefer receiving an
 * ISO instant computed by the caller and fall back to `computeSnoozeUntil(id,
 * now, { timeZone })` only when it has to resolve a preset itself.
 *
 * This file is isomorphic: no React, no Firebase, no `server-only`.
 */

export type SnoozeOptionId =
  | 'later_today'
  | 'tomorrow'
  | 'this_weekend'
  | 'next_week'
  | 'in_30_minutes'
  | 'in_1_hour'
  | 'in_3_hours'
  | 'custom';

export interface SnoozeComputeOptions {
  /** IANA time zone (e.g. "America/New_York"). Omit on the client → local time. */
  timeZone?: string;
  /** Required for `custom`; ignored for presets. */
  customDate?: Date;
}

export interface SnoozeOptionDef {
  id: SnoozeOptionId;
  /** Short label for buttons/chips ("Later today"). */
  label: string;
  /** How the voice agent should say it ("later today"). */
  spoken: string;
  /** One-line rule, for the tool schema and docs. */
  description: string;
  /** 'schedule' = calendar presets, 'quick' = relative delays, 'custom' = date picker. */
  group: 'schedule' | 'quick' | 'custom';
  /** Resolve the wake-up instant. Throws for `custom` without `customDate`. */
  compute: (now: Date, options?: SnoozeComputeOptions) => Date;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// ---------------------------------------------------------------------------
// Calendar helpers (local time, or a named IANA zone)
// ---------------------------------------------------------------------------

interface WallClock {
  year: number;
  month: number; // 0-11
  day: number; // 1-31
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function wallClockIn(date: Date, timeZone: string): WallClock & { second: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    weekday: 'short',
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month) - 1,
    day: Number(parts.day),
    hour: Number(parts.hour) % 24, // some engines emit "24" at midnight
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: Math.max(0, WEEKDAYS.indexOf(parts.weekday)),
  };
}

/** Offset of `timeZone` from UTC at `date`, in ms (positive east of UTC). */
function tzOffsetMs(date: Date, timeZone: string): number {
  const w = wallClockIn(date, timeZone);
  const asUtc = Date.UTC(w.year, w.month, w.day, w.hour, w.minute, w.second);
  return asUtc - (date.getTime() - date.getMilliseconds());
}

function getWallClock(now: Date, timeZone?: string): WallClock {
  if (!timeZone) {
    return {
      year: now.getFullYear(),
      month: now.getMonth(),
      day: now.getDate(),
      hour: now.getHours(),
      minute: now.getMinutes(),
      weekday: now.getDay(),
    };
  }
  return wallClockIn(now, timeZone);
}

/**
 * Build an instant from wall-clock fields. Day overflow (e.g. day 32) is
 * normalised the way `new Date(y, m, d)` does it.
 */
function fromWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone?: string,
): Date {
  if (!timeZone) return new Date(year, month, day, hour, minute, 0, 0);
  const asUtc = Date.UTC(year, month, day, hour, minute, 0, 0);
  // Two passes handle DST transitions between the guess and the target.
  let guess = asUtc - tzOffsetMs(new Date(asUtc), timeZone);
  guess = asUtc - tzOffsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/** `now` + `ms`, rounded to the nearest full hour (in the given zone). */
function plusHoursRoundedToHour(now: Date, hours: number, timeZone?: string): Date {
  const target = new Date(now.getTime() + hours * HOUR);
  const w = getWallClock(target, timeZone);
  const roundUp = w.minute >= 30 ? 1 : 0;
  return fromWallClock(w.year, w.month, w.day, w.hour + roundUp, 0, timeZone);
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

export const SNOOZE_OPTIONS: readonly SnoozeOptionDef[] = [
  {
    id: 'later_today',
    label: 'Later today',
    spoken: 'later today',
    description: '6:00 PM today if it is before 3:00 PM, otherwise 4 hours from now (rounded to the hour)',
    group: 'schedule',
    compute: (now, o) => {
      const w = getWallClock(now, o?.timeZone);
      if (w.hour < 15) return fromWallClock(w.year, w.month, w.day, 18, 0, o?.timeZone);
      return plusHoursRoundedToHour(now, 4, o?.timeZone);
    },
  },
  {
    id: 'tomorrow',
    label: 'Tomorrow',
    spoken: 'tomorrow morning',
    description: 'Tomorrow at 8:00 AM',
    group: 'schedule',
    compute: (now, o) => {
      const w = getWallClock(now, o?.timeZone);
      return fromWallClock(w.year, w.month, w.day + 1, 8, 0, o?.timeZone);
    },
  },
  {
    id: 'this_weekend',
    label: 'This weekend',
    spoken: 'this weekend',
    description: 'Saturday at 8:00 AM (next Saturday if today is Saturday or Sunday)',
    group: 'schedule',
    compute: (now, o) => {
      const w = getWallClock(now, o?.timeZone);
      const daysUntilSaturday = (6 - w.weekday + 7) % 7 || 7;
      return fromWallClock(w.year, w.month, w.day + daysUntilSaturday, 8, 0, o?.timeZone);
    },
  },
  {
    id: 'next_week',
    label: 'Next week',
    spoken: 'next week',
    description: 'Monday at 8:00 AM (next Monday if today is Monday)',
    group: 'schedule',
    compute: (now, o) => {
      const w = getWallClock(now, o?.timeZone);
      const daysUntilMonday = (8 - w.weekday) % 7 || 7;
      return fromWallClock(w.year, w.month, w.day + daysUntilMonday, 8, 0, o?.timeZone);
    },
  },
  {
    id: 'in_30_minutes',
    label: '30 min',
    spoken: 'in 30 minutes',
    description: '30 minutes from now',
    group: 'quick',
    compute: (now) => new Date(now.getTime() + 30 * MINUTE),
  },
  {
    id: 'in_1_hour',
    label: '1 hour',
    spoken: 'in an hour',
    description: '1 hour from now',
    group: 'quick',
    compute: (now) => new Date(now.getTime() + HOUR),
  },
  {
    id: 'in_3_hours',
    label: '3 hours',
    spoken: 'in 3 hours',
    description: '3 hours from now',
    group: 'quick',
    compute: (now) => new Date(now.getTime() + 3 * HOUR),
  },
  {
    id: 'custom',
    label: 'Custom',
    spoken: 'at the time you picked',
    description: 'A specific date and time (requires customDate / custom_date)',
    group: 'custom',
    compute: (_now, o) => {
      if (!o?.customDate || Number.isNaN(o.customDate.getTime())) {
        throw new Error('Custom snooze requires a valid customDate');
      }
      return o.customDate;
    },
  },
];

export const SNOOZE_OPTION_IDS: readonly SnoozeOptionId[] = SNOOZE_OPTIONS.map((o) => o.id);

/** Presets the picker shows in its "Snooze until" section. */
export const SNOOZE_SCHEDULE_OPTIONS = SNOOZE_OPTIONS.filter((o) => o.group === 'schedule');
/** Relative delays the picker shows as "Quick snooze" chips. */
export const SNOOZE_QUICK_OPTIONS = SNOOZE_OPTIONS.filter((o) => o.group === 'quick');

export function isSnoozeOptionId(value: unknown): value is SnoozeOptionId {
  return typeof value === 'string' && (SNOOZE_OPTION_IDS as readonly string[]).includes(value);
}

export function getSnoozeOption(id: SnoozeOptionId): SnoozeOptionDef {
  const def = SNOOZE_OPTIONS.find((o) => o.id === id);
  if (!def) throw new Error(`Unknown snooze option: ${id}`);
  return def;
}

/** Resolve a preset (or custom date) to the wake-up instant. */
export function computeSnoozeUntil(
  id: SnoozeOptionId,
  now: Date = new Date(),
  options?: SnoozeComputeOptions,
): Date {
  return getSnoozeOption(id).compute(now, options);
}

/**
 * Resolve the arguments of a `snooze_email` tool call (model output, so
 * untrusted) to an instant. Unknown ids, or `custom` without a usable date,
 * fall back to `tomorrow` so the user always gets a sane, visible time to
 * confirm or undo.
 */
export function resolveAgentSnoozeDate(
  snoozeUntil: unknown,
  customDate?: unknown,
  now: Date = new Date(),
  timeZone?: string,
): Date {
  const id: SnoozeOptionId = isSnoozeOptionId(snoozeUntil) ? snoozeUntil : 'tomorrow';
  if (id === 'custom') {
    const parsed = typeof customDate === 'string' ? new Date(customDate) : undefined;
    if (parsed && !Number.isNaN(parsed.getTime()) && parsed > now) return parsed;
    return computeSnoozeUntil('tomorrow', now, { timeZone });
  }
  return computeSnoozeUntil(id, now, { timeZone });
}

/**
 * Human-readable wake-up time: "Today, 6:00 PM" / "Tomorrow, 8:00 AM" /
 * "Sat, Nov 14, 8:00 AM". Local time unless `timeZone` is given.
 */
export function formatSnoozeTime(date: Date, now: Date = new Date(), timeZone?: string): string {
  const dayKey = (d: Date) => {
    const w = getWallClock(d, timeZone);
    return `${w.year}-${w.month}-${w.day}`;
  };
  const tomorrow = new Date(now.getTime() + 24 * HOUR);
  const timeStr = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone });
  if (dayKey(date) === dayKey(now)) return `Today, ${timeStr}`;
  if (dayKey(date) === dayKey(tomorrow)) return `Tomorrow, ${timeStr}`;
  const dayStr = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone });
  return `${dayStr}, ${timeStr}`;
}

/**
 * One line per preset with its resolved time, for an agent prompt or a tool
 * description, e.g. "later_today → Today, 6:00 PM". Custom is listed without a time.
 */
export function describeSnoozeOptions(now: Date = new Date(), timeZone?: string): string {
  return SNOOZE_OPTIONS.map((o) => {
    if (o.id === 'custom') return `${o.id} → ${o.description}`;
    const when = formatSnoozeTime(o.compute(now, { timeZone }), now, timeZone);
    return `${o.id} → ${when} (${o.description})`;
  }).join('\n');
}
