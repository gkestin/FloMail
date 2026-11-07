/**
 * Snooze preset table — the SAME table as the picker (lib/snooze-persistence.ts
 * calculateSnoozeUntil), computed in the user's IANA timezone so "tomorrow 1 PM"
 * means the user's 1 PM. Pure (no I/O) so it can be unit-tested.
 */

export const SNOOZE_OPTIONS = ['later_today', 'tomorrow', 'this_weekend', 'in_30_minutes', 'in_1_hour', 'in_3_hours', 'custom'] as const;
export type SnoozeOption = (typeof SNOOZE_OPTIONS)[number];

interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function safeTz(tz?: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC' });
    return tz || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function localParts(date: Date, tz: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  }).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value || '0';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    weekday: Math.max(0, WEEKDAYS.indexOf(get('weekday'))),
  };
}

/** Converts a wall-clock time in `tz` to a UTC Date (two-pass offset correction for DST). */
export function zonedTimeToUtc(local: Omit<LocalParts, 'weekday'>, tz: string): Date {
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  let guess = asUtc;
  for (let i = 0; i < 2; i++) {
    const p = localParts(new Date(guess), tz);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += asUtc - seen;
  }
  return new Date(guess);
}

function atLocal(now: Date, tz: string, daysAhead: number, hour: number): Date {
  const p = localParts(now, tz);
  // Day arithmetic via UTC to roll months correctly.
  const rolled = new Date(Date.UTC(p.year, p.month - 1, p.day + daysAhead));
  return zonedTimeToUtc({ year: rolled.getUTCFullYear(), month: rolled.getUTCMonth() + 1, day: rolled.getUTCDate(), hour, minute: 0 }, tz);
}

/** Same semantics as lib/snooze-persistence.ts calculateSnoozeUntil, in the user's tz. */
export function calculateSnoozeUntil(option: SnoozeOption, now: Date, tz: string, customDate?: string): Date {
  switch (option) {
    case 'later_today':
      return new Date(now.getTime() + 4 * 60 * 60 * 1000);
    case 'tomorrow':
      return atLocal(now, tz, 1, 13);
    case 'this_weekend': {
      const days = (7 - localParts(now, tz).weekday) % 7 || 7;
      return atLocal(now, tz, days, 13);
    }
    case 'in_30_minutes':
      return new Date(now.getTime() + 30 * 60 * 1000);
    case 'in_1_hour':
      return new Date(now.getTime() + 60 * 60 * 1000);
    case 'in_3_hours':
      return new Date(now.getTime() + 3 * 60 * 60 * 1000);
    case 'custom': {
      const d = customDate ? new Date(customDate) : new Date(NaN);
      if (Number.isNaN(d.getTime())) throw new Error('custom_date must be an ISO 8601 datetime');
      return d;
    }
    default:
      throw new Error(`Unknown snooze option: ${String(option)}`);
  }
}
