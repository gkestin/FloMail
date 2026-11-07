/**
 * Cheap, dependency-free checks for the shared snooze preset table.
 *
 *   TZ=America/New_York npx tsx scripts/test-snooze-options.ts
 *
 * Covers weekday / weekend / late-day cases for every preset, month overflow,
 * a DST boundary (local and explicit-timeZone paths agree), the lenient agent
 * resolver and the display formatter. Exits non-zero on the first failure.
 */
import {
  SNOOZE_OPTIONS,
  SNOOZE_OPTION_IDS,
  computeSnoozeUntil,
  formatSnoozeTime,
  resolveAgentSnoozeDate,
  type SnoozeOptionId,
} from '../src/lib/snooze-options';

let failures = 0;
let checks = 0;

function eq(label: string, actual: unknown, expected: unknown): void {
  checks++;
  if (actual !== expected) {
    failures++;
    console.error(`FAIL ${label}\n  expected: ${String(expected)}\n  actual:   ${String(actual)}`);
  }
}

/** Local wall-clock string "YYYY-MM-DD HH:MM (Day)" for readable expectations. */
function local(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} (${day})`;
}

function at(y: number, m: number, d: number, h: number, mi = 0): Date {
  return new Date(y, m - 1, d, h, mi, 0, 0);
}

const TZ = process.env.TZ;
const tzOk = TZ === 'America/New_York';
if (!tzOk) {
  console.warn(`Note: run with TZ=America/New_York for the DST check (TZ is ${TZ ?? 'unset'}).`);
}

// --- table sanity ---------------------------------------------------------
eq('ids are unique', new Set(SNOOZE_OPTION_IDS).size, SNOOZE_OPTIONS.length);
for (const o of SNOOZE_OPTIONS) {
  eq(`${o.id} has label`, o.label.length > 0, true);
  eq(`${o.id} has spoken form`, o.spoken.length > 0, true);
}

// --- later_today ----------------------------------------------------------
// Wed 2026-11-11 (a weekday)
eq('later_today @10:00 → 18:00 today', local(computeSnoozeUntil('later_today', at(2026, 11, 11, 10))), '2026-11-11 18:00 (Wed)');
eq('later_today @14:59 → 18:00 today', local(computeSnoozeUntil('later_today', at(2026, 11, 11, 14, 59))), '2026-11-11 18:00 (Wed)');
eq('later_today @15:00 → +4h = 19:00', local(computeSnoozeUntil('later_today', at(2026, 11, 11, 15, 0))), '2026-11-11 19:00 (Wed)');
eq('later_today @16:20 → 20:20 rounds down to 20:00', local(computeSnoozeUntil('later_today', at(2026, 11, 11, 16, 20))), '2026-11-11 20:00 (Wed)');
eq('later_today @16:45 → 20:45 rounds up to 21:00', local(computeSnoozeUntil('later_today', at(2026, 11, 11, 16, 45))), '2026-11-11 21:00 (Wed)');
eq('later_today @23:30 → 03:30 next day rounds to 04:00', local(computeSnoozeUntil('later_today', at(2026, 11, 11, 23, 30))), '2026-11-12 04:00 (Thu)');

// --- tomorrow -------------------------------------------------------------
eq('tomorrow (Wed) → Thu 08:00', local(computeSnoozeUntil('tomorrow', at(2026, 11, 11, 10))), '2026-11-12 08:00 (Thu)');
eq('tomorrow late night still next calendar day', local(computeSnoozeUntil('tomorrow', at(2026, 11, 11, 23, 59))), '2026-11-12 08:00 (Thu)');
eq('tomorrow month overflow (Nov 30 → Dec 1)', local(computeSnoozeUntil('tomorrow', at(2026, 11, 30, 9))), '2026-12-01 08:00 (Tue)');
eq('tomorrow year overflow (Dec 31 → Jan 1)', local(computeSnoozeUntil('tomorrow', at(2026, 12, 31, 9))), '2027-01-01 08:00 (Fri)');

// --- this_weekend ---------------------------------------------------------
eq('this_weekend from Wed → Sat 08:00', local(computeSnoozeUntil('this_weekend', at(2026, 11, 11, 10))), '2026-11-14 08:00 (Sat)');
eq('this_weekend from Fri → next day (Sat)', local(computeSnoozeUntil('this_weekend', at(2026, 11, 13, 17))), '2026-11-14 08:00 (Sat)');
eq('this_weekend from Sat → NEXT Saturday', local(computeSnoozeUntil('this_weekend', at(2026, 11, 14, 9))), '2026-11-21 08:00 (Sat)');
eq('this_weekend from Sun → next Saturday', local(computeSnoozeUntil('this_weekend', at(2026, 11, 15, 9))), '2026-11-21 08:00 (Sat)');

// --- next_week ------------------------------------------------------------
eq('next_week from Wed → Mon 08:00', local(computeSnoozeUntil('next_week', at(2026, 11, 11, 10))), '2026-11-16 08:00 (Mon)');
eq('next_week from Sun → tomorrow (Mon)', local(computeSnoozeUntil('next_week', at(2026, 11, 15, 10))), '2026-11-16 08:00 (Mon)');
eq('next_week from Mon → NEXT Monday', local(computeSnoozeUntil('next_week', at(2026, 11, 16, 10))), '2026-11-23 08:00 (Mon)');
eq('next_week from Sat → Mon', local(computeSnoozeUntil('next_week', at(2026, 11, 14, 10))), '2026-11-16 08:00 (Mon)');

// --- quick delays (exact, no rounding) ------------------------------------
const base = at(2026, 11, 11, 10, 17);
eq('in_30_minutes', computeSnoozeUntil('in_30_minutes', base).getTime() - base.getTime(), 30 * 60_000);
eq('in_1_hour', computeSnoozeUntil('in_1_hour', base).getTime() - base.getTime(), 60 * 60_000);
eq('in_3_hours', computeSnoozeUntil('in_3_hours', base).getTime() - base.getTime(), 3 * 60 * 60_000);

// --- custom ---------------------------------------------------------------
const custom = at(2026, 12, 24, 15, 30);
eq('custom returns the given date', computeSnoozeUntil('custom', base, { customDate: custom }).getTime(), custom.getTime());
let threw = false;
try {
  computeSnoozeUntil('custom', base);
} catch {
  threw = true;
}
eq('custom without a date throws', threw, true);

// --- explicit time zone path (server) ------------------------------------
// Sat 2026-10-31 10:00 EDT (14:00Z). DST ends Sun 2026-11-01 02:00 → 08:00 EST = 13:00Z.
const nowEdt = new Date('2026-10-31T14:00:00Z');
eq('tz: tomorrow across DST end (NY)', computeSnoozeUntil('tomorrow', nowEdt, { timeZone: 'America/New_York' }).toISOString(), '2026-11-01T13:00:00.000Z');
eq('tz: later_today before 3pm (NY) = 18:00 EDT = 22:00Z', computeSnoozeUntil('later_today', nowEdt, { timeZone: 'America/New_York' }).toISOString(), '2026-10-31T22:00:00.000Z');
eq('tz: next_week from Sat (NY) → Mon Nov 2 08:00 EST', computeSnoozeUntil('next_week', nowEdt, { timeZone: 'America/New_York' }).toISOString(), '2026-11-02T13:00:00.000Z');
eq('tz: this_weekend from Sat (NY) → Sat Nov 7 08:00 EST', computeSnoozeUntil('this_weekend', nowEdt, { timeZone: 'America/New_York' }).toISOString(), '2026-11-07T13:00:00.000Z');
// Tokyo (no DST): Wed 2026-11-11 23:30 JST = 14:30Z → later_today = 03:30 → 04:00 JST Thu = 19:00Z Wed
eq('tz: later_today late night (Tokyo)', computeSnoozeUntil('later_today', new Date('2026-11-11T14:30:00Z'), { timeZone: 'Asia/Tokyo' }).toISOString(), '2026-11-11T19:00:00.000Z');
if (tzOk) {
  // Local (TZ=America/New_York) and explicit-zone paths must agree.
  for (const id of SNOOZE_OPTION_IDS.filter((x): x is Exclude<SnoozeOptionId, 'custom'> => x !== 'custom')) {
    eq(
      `local vs zoned agree for ${id}`,
      computeSnoozeUntil(id, nowEdt).toISOString(),
      computeSnoozeUntil(id, nowEdt, { timeZone: 'America/New_York' }).toISOString(),
    );
  }
}

// --- agent resolver -------------------------------------------------------
const now = at(2026, 11, 11, 10);
eq('agent: preset id', local(resolveAgentSnoozeDate('this_weekend', undefined, now)), '2026-11-14 08:00 (Sat)');
eq('agent: unknown id → tomorrow', local(resolveAgentSnoozeDate('whenever', undefined, now)), '2026-11-12 08:00 (Thu)');
eq('agent: custom valid ISO', resolveAgentSnoozeDate('custom', '2026-11-20T12:00:00-05:00', now).toISOString(), '2026-11-20T17:00:00.000Z');
eq('agent: custom in the past → tomorrow', local(resolveAgentSnoozeDate('custom', '2020-01-01T00:00:00Z', now)), '2026-11-12 08:00 (Thu)');
eq('agent: custom garbage → tomorrow', local(resolveAgentSnoozeDate('custom', 'not a date', now)), '2026-11-12 08:00 (Thu)');

// --- formatter ------------------------------------------------------------
eq('format today', formatSnoozeTime(at(2026, 11, 11, 18), now), 'Today, 6:00 PM');
eq('format tomorrow', formatSnoozeTime(at(2026, 11, 12, 8), now), 'Tomorrow, 8:00 AM');
eq('format later', formatSnoozeTime(at(2026, 11, 14, 8), now), 'Sat, Nov 14, 8:00 AM');

console.log(`${checks - failures}/${checks} checks passed${TZ ? ` (TZ=${TZ})` : ''}`);
process.exit(failures === 0 ? 0 : 1);
