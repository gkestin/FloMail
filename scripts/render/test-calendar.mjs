/**
 * Invitation times (docs/RENDERING.md §8): what is said and shown for UTC (`…Z`), TZID, floating
 * and all-day times, with and without the listener's zone — and that none of it depends on the
 * zone of the runtime (Cloud Run is UTC, the phone is not): the same text and the same planHash
 * under TZ=UTC, Asia/Tokyo, America/Los_Angeles … (child processes).
 *
 *   node scripts/render/test-calendar.mjs [filter]
 *   node scripts/render/test-calendar.mjs --emit      (internal: one runtime zone's outputs as JSON)
 */
import { createJiti } from 'jiti';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..', '..');
const jiti = createJiti(import.meta.url, { alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') } });
const load = (rel) => jiti.import(path.join(root, rel));

const { parseCalendar, whenText, durationMinutes } = await load('src/lib/mail/calendar.ts');
const { eventWhen } = await load('src/lib/mail/speak.ts');
const { buildReadPlan } = await load('src/lib/agent/read-plan.ts');

const ics = (lines) => `BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\n${lines.join('\r\n')}\r\nSUMMARY:Project sync\r\nORGANIZER;CN=Dana:mailto:dana@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
const message = (id, cal) => ({ id, threadId: `t-${id}`, body: 'x', subject: 'Invitation: Project sync', from: { name: 'Dana', email: 'dana@example.com' }, to: [], date: '', snippet: '', isRead: true, labels: [], hasAttachments: false, attachments: [], calendar: cal, calendarMethod: 'REQUEST' });
const thread = (id, cal) => ({ id: `t-${id}`, messages: [message(id, cal)] });
const plan = (id, cal, tz) => buildReadPlan(thread(id, cal), tz ? { tz } : {});
const said = (p) => p.messages[0].blocks[0].sentences.join(' ');

const CASES = {
  google_utc: ics(['DTSTART:20251202T200000Z', 'DTEND:20251202T203000Z']),
  tzid_ny: ics(['DTSTART;TZID=America/New_York:20261201T150000', 'DTEND;TZID=America/New_York:20261201T153000']),
  tzid_windows_tokyo: ics(['DTSTART;TZID=Tokyo Standard Time:20261202T100000', 'DURATION:PT1H']),
  all_day: ics(['DTSTART;VALUE=DATE:20251202', 'DTEND;VALUE=DATE:20251203']),
  all_day_bare: ics(['DTSTART:20261231']),
  floating: ics(['DTSTART:20261201T090000', 'DTEND:20261201T100000']),
  floating_late: ics(['DTSTART:20261201T233000', 'DTEND:20261202T003000']),
  floating_dst_gap: ics(['DTSTART:20260308T023000', 'DURATION:PT30M']),
  recurring_weekly: ics(['DTSTART;TZID=America/Los_Angeles:20261207T100000', 'DURATION:PT30M', 'RRULE:FREQ=WEEKLY;BYDAY=MO']),
  recurring_all_day: ics(['DTSTART;VALUE=DATE:20270101', 'DTEND;VALUE=DATE:20270102', 'RRULE:FREQ=YEARLY']),
};
/** Listener zones the plans are built with ('' = none known). */
const LISTENERS = ['', 'America/New_York', 'Asia/Tokyo', 'Pacific/Honolulu'];

/** Everything that must not depend on the runtime's zone. */
function emit() {
  const out = {};
  for (const [name, cal] of Object.entries(CASES)) {
    const ev = parseCalendar(cal);
    const row = { duration: durationMinutes(ev), when: {}, said: {}, hash: {} };
    for (const tz of LISTENERS) {
      const p = plan(name, cal, tz);
      row.said[tz || '-'] = said(p);
      row.hash[tz || '-'] = p.hash;
      // whenText without a zone is the runtime's zone for absolute times (the card, by design); with one it is fixed.
      if (tz) row.when[tz] = whenText(ev, tz);
    }
    if (ev.allDay || ev.floating) row.when['-'] = whenText(ev);
    out[name] = row;
  }
  return out;
}

if (process.argv[2] === '--emit') {
  process.stdout.write(JSON.stringify({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone, out: emit() }));
  process.exit(0);
}

const only = process.argv[2];
let passed = 0;
const failures = [];
async function test(name, fn) {
  if (only && !name.includes(only)) return;
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`NOT OK - ${name}\n    ${String(e?.stack || e).split('\n').slice(0, 8).join('\n    ')}`);
  }
}

const INVITE = (when) => `Invitation: Project sync, ${when}. From Dana.`;

await test('UTC (Z) instant, listener zone known: said in that zone, no zone named', () => {
  assert.equal(said(plan('a', CASES.google_utc, 'America/New_York')), INVITE('Tuesday, December 2, 3 PM to 3:30 PM'));
  assert.equal(said(plan('a', CASES.google_utc, 'Asia/Tokyo')), INVITE('Wednesday, December 3, 5 AM to 5:30 AM'));
  assert.equal(whenText(parseCalendar(CASES.google_utc), 'America/New_York'), 'Tuesday, December 2 · 3:00 – 3:30 PM');
});

await test('UTC (Z) instant, no listener zone: the zone is said ("8 PM UTC")', () => {
  assert.equal(said(plan('a', CASES.google_utc)), INVITE('Tuesday, December 2, 8 PM to 8:30 PM UTC'));
  assert.equal(eventWhen(parseCalendar(CASES.google_utc)), 'Tuesday, December 2, 8 PM to 8:30 PM UTC');
});

await test('TZID event: listener zone when known, else the event zone by name', () => {
  const ev = parseCalendar(CASES.tzid_ny);
  assert.equal(new Date(ev.start).toISOString(), '2026-12-01T20:00:00.000Z');
  assert.equal(ev.tzid, 'America/New_York');
  assert.ok(!ev.floating);
  assert.equal(said(plan('b', CASES.tzid_ny, 'America/New_York')), INVITE('Tuesday, December 1, 3 PM to 3:30 PM'));
  assert.equal(said(plan('b', CASES.tzid_ny, 'America/Los_Angeles')), INVITE('Tuesday, December 1, 12 PM to 12:30 PM'));
  assert.equal(said(plan('b', CASES.tzid_ny)), INVITE('Tuesday, December 1, 3 PM to 3:30 PM Eastern time'));
  assert.equal(eventWhen(parseCalendar(CASES.tzid_windows_tokyo)), 'Wednesday, December 2, 10 AM to 11 AM Tokyo time');
  assert.equal(eventWhen(parseCalendar(CASES.tzid_windows_tokyo), 'America/New_York'), 'Tuesday, December 1, 8 PM to 9 PM');
  assert.equal(whenText(ev, 'America/Los_Angeles'), 'Tuesday, December 1 · 12:00 – 12:30 PM');
});

await test('all-day: the written day, whatever the listener or runtime zone', () => {
  const ev = parseCalendar(CASES.all_day);
  assert.equal(ev.allDay, true);
  assert.equal(ev.floating, true);
  assert.equal(durationMinutes(ev), 24 * 60);
  for (const tz of LISTENERS) assert.equal(said(plan('c', CASES.all_day, tz)), INVITE('Tuesday, December 2, all day'), `tz ${tz || 'none'}`);
  for (const tz of [undefined, 'Asia/Tokyo', 'Pacific/Honolulu']) assert.equal(whenText(ev, tz), 'Tuesday, December 2 · All day');
  assert.equal(eventWhen(parseCalendar(CASES.all_day_bare)), 'Thursday, December 31, all day');
});

await test('floating: the wall-clock time as written, no zone, whatever the listener zone', () => {
  const ev = parseCalendar(CASES.floating);
  assert.equal(ev.allDay, false);
  assert.equal(ev.floating, true);
  assert.equal(ev.tzid, undefined);
  assert.equal(durationMinutes(ev), 60);
  for (const tz of LISTENERS) assert.equal(said(plan('d', CASES.floating, tz)), INVITE('Tuesday, December 1, 9 AM to 10 AM'), `tz ${tz || 'none'}`);
  for (const tz of [undefined, 'Asia/Tokyo', 'America/Los_Angeles']) assert.equal(whenText(ev, tz), 'Tuesday, December 1 · 9:00 – 10:00 AM');
  assert.equal(eventWhen(parseCalendar(CASES.floating_late), 'Asia/Tokyo'), 'Tuesday, December 1, 11:30 PM to 12:30 AM');
  // 2:30 AM on the US spring-forward day does not exist in New York; as written it is still 2:30.
  assert.equal(eventWhen(parseCalendar(CASES.floating_dst_gap), 'America/New_York'), 'Sunday, March 8, 2:30 AM to 3 AM');
});

await test('recurring: rule in words after the time', () => {
  const ev = parseCalendar(CASES.recurring_weekly);
  assert.equal(ev.recurrence, 'Weekly on Monday');
  assert.equal(durationMinutes(ev), 30);
  assert.equal(said(plan('e', CASES.recurring_weekly, 'America/New_York')), `${INVITE('Monday, December 7, 1 PM to 1:30 PM')} Weekly on Monday.`);
  assert.equal(said(plan('e', CASES.recurring_weekly)), `${INVITE('Monday, December 7, 10 AM to 10:30 AM Pacific time')} Weekly on Monday.`);
  assert.equal(said(plan('f', CASES.recurring_all_day, 'Asia/Tokyo')), `${INVITE('Friday, January 1, all day')} Yearly.`);
});

await test('a DTEND of another kind than DTSTART is ignored (no instant mixed with a wall clock)', () => {
  const ev = parseCalendar(ics(['DTSTART:20261201T090000', 'DTEND:20261201T100000Z']));
  assert.equal(ev.end, undefined);
  assert.equal(eventWhen(ev, 'America/New_York'), 'Tuesday, December 1, 9 AM');
});

await test('client card plan = server plan (same listener zone → same hash)', async () => {
  const { cardModel, listenerTz } = await load('src/components/voice/focus/model.ts');
  const { latestFacts } = await load('src/lib/agent/item.ts');
  assert.equal(listenerTz(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  for (const [name, cal] of Object.entries(CASES)) {
    const t = thread(name, cal);
    for (const tz of ['America/New_York', 'Asia/Tokyo']) {
      const server = buildReadPlan(t, { tz });
      const client = cardModel(t.id, null, t, undefined, Date.now(), tz).plan;
      assert.equal(client.hash, server.hash, `${name} @ ${tz}`);
    }
    assert.equal(cardModel(t.id, null, t, undefined).plan.hash, buildReadPlan(t, { tz: listenerTz() }).hash, `${name} default zone`);
    assert.equal(latestFacts(t, 'Asia/Tokyo').words, latestFacts(t).words);
  }
});

await test('same text and planHash under TZ=UTC, Asia/Tokyo, America/Los_Angeles, Pacific/Kiritimati, Pacific/Pago_Pago', () => {
  const zones = ['UTC', 'Asia/Tokyo', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];
  const runs = zones.map((TZ) => {
    const r = spawnSync(process.execPath, [self, '--emit'], { env: { ...process.env, TZ }, encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, `child TZ=${TZ} failed: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.zone, TZ, `child runtime zone (TZ=${TZ})`);
    return parsed;
  });
  const here = emit();
  for (const run of runs) assert.deepEqual(run.out, here, `outputs under TZ=${run.zone} differ from TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
  // and the all-day case really is the written day everywhere (not just consistently wrong)
  assert.equal(here.all_day.said['-'], INVITE('Tuesday, December 2, all day'));
});

console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join(', ')}` : ''}`);
process.exit(failures.length ? 1 : 0);
