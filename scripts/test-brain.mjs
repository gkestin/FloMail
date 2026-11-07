/**
 * Pure-logic checks for the v2 brain (no network, no Firestore, no framework).
 * Run: node scripts/test-brain.mjs
 */
import { createJiti } from 'jiti';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jiti = createJiti(import.meta.url, {
  alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') },
});

const { buildDraft, applyDraftPatch, subjectFor } = await jiti.import(path.join(root, 'src/lib/agent/draft-builder.ts'));
const { computeSnoozeUntil, resolveAgentSnoozeDate, formatSnoozeTime, describeSnoozeOptions } = await jiti.import(path.join(root, 'src/lib/snooze-options.ts'));
const { buildSystemPrompt } = await jiti.import(path.join(root, 'src/lib/agent/prompt.ts'));
const { capHistory } = await jiti.import(path.join(root, 'src/lib/agent/session.ts'));
const { isPrivateAddress } = await jiti.import(path.join(root, 'src/lib/agent/tools/search.ts'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const me = 'greg@example.com';
const thread = {
  id: 't1',
  subject: 'Budget review',
  snippet: 'Can we meet?',
  lastMessageDate: '',
  isRead: true,
  labels: ['INBOX'],
  participants: [
    { name: 'Sarah', email: 'sarah@corp.com' },
    { name: 'Greg', email: me },
    { name: 'Bob', email: 'bob@corp.com' },
    { name: 'Cara', email: 'cara@corp.com' },
  ],
  messages: [
    {
      id: 'm1', threadId: 't1', messageId: '<m1@corp>', snippet: '', subject: 'Budget review', date: new Date().toISOString(),
      from: { name: 'Sarah', email: 'sarah@corp.com' }, to: [{ email: me }, { email: 'bob@corp.com' }], cc: [{ email: 'cara@corp.com' }],
      body: 'Can we meet?\n\nOn Mon, Bob wrote:\n> old stuff', isRead: true, labels: ['INBOX'],
      attachments: [{ id: 'a1', filename: 'budget.xlsx', mimeType: 'application/x', size: 10 }],
    },
  ],
};

test('reply defaults to Reply All, excludes the user, keeps CC', () => {
  const d = buildDraft({ type: 'reply', to: 'sarah@corp.com', subject: 'Budget review', body: 'Sure.' }, thread, me);
  assert.deepEqual(d.to, ['sarah@corp.com', 'bob@corp.com']);
  assert.deepEqual(d.cc, ['cara@corp.com']);
  assert.equal(d.subject, 'Re: Budget review');
  assert.equal(d.inReplyTo, '<m1@corp>');
  assert.equal(d.references, '<m1@corp>');
  assert.equal(d.threadId, 't1');
  assert.match(d.quotedContent, /Sarah wrote:/);
});

test('explicit empty cc overrides Reply All', () => {
  const d = buildDraft({ type: 'reply', to: 'sarah@corp.com', cc: '', subject: 'Re: Budget review', body: 'Just you.' }, thread, me);
  assert.deepEqual(d.to, ['sarah@corp.com']);
  assert.equal(d.cc, undefined);
  assert.equal(d.subject, 'Re: Budget review');
});

test('forward quotes all messages, carries attachments, strips model-added header', () => {
  const d = buildDraft({ type: 'forward', to: 'x@y.com', subject: 'Budget review', body: 'FYI\n\n---------- Forwarded message ----------\nFrom: junk' }, thread, me);
  assert.equal(d.type, 'forward');
  assert.equal(d.subject, 'Fwd: Budget review');
  assert.equal(d.body, 'FYI');
  assert.match(d.quotedContent, /Forwarded message/);
  assert.equal(d.attachments.length, 1);
  assert.equal(d.inReplyTo, undefined);
});

test('new email has no threading', () => {
  const d = buildDraft({ type: 'new', to: 'a@b.com, c@d.com', subject: 'Hello', body: 'Hi' }, thread, me);
  assert.deepEqual(d.to, ['a@b.com', 'c@d.com']);
  assert.equal(d.threadId, undefined);
  assert.equal(d.quotedContent, undefined);
  assert.equal(d.subject, 'Hello');
});

test('subject prefixes are idempotent', () => {
  assert.equal(subjectFor('reply', 'Re: X', thread), 'Re: X');
  assert.equal(subjectFor('reply', 'RE: Fwd: X', thread), 'RE: Fwd: X');
  assert.equal(subjectFor('forward', 'Re: X', thread), 'Fwd: X');
});

test('draft patch replaces only given fields', () => {
  const d = buildDraft({ type: 'reply', to: 'sarah@corp.com', subject: 'S', body: 'B' }, thread, me);
  const p = applyDraftPatch(d, { body: 'Shorter.', cc: '' });
  assert.equal(p.body, 'Shorter.');
  assert.deepEqual(p.cc, []);
  assert.deepEqual(p.to, d.to);
});

test('agent snooze presets use the shared picker table in the user timezone', () => {
  const now = new Date('2026-11-07T20:30:00Z'); // Sat 15:30 New York (EST, UTC-5)
  const tz = 'America/New_York';
  // tomorrow = Sun Nov 8, 8:00 AM EST = 13:00Z
  assert.equal(computeSnoozeUntil('tomorrow', now, { timeZone: tz }).toISOString(), '2026-11-08T13:00:00.000Z');
  // this_weekend from Saturday = NEXT Saturday (Nov 14) 8:00 AM EST
  assert.equal(computeSnoozeUntil('this_weekend', now, { timeZone: tz }).toISOString(), '2026-11-14T13:00:00.000Z');
  // later_today after 3 PM = now + 4 h rounded to the hour (19:30 → 20:00 EST = 01:00Z)
  assert.equal(computeSnoozeUntil('later_today', now, { timeZone: tz }).toISOString(), '2026-11-08T01:00:00.000Z');
  assert.equal(computeSnoozeUntil('in_30_minutes', now, { timeZone: tz }).getTime(), now.getTime() + 30 * 60_000);
  // The agent resolver is lenient: valid custom ISO is honoured, garbage falls back to tomorrow.
  assert.equal(resolveAgentSnoozeDate('custom', '2026-11-10T12:00:00-05:00', now, tz).toISOString(), '2026-11-10T17:00:00.000Z');
  assert.equal(resolveAgentSnoozeDate('custom', 'nope', now, tz).toISOString(), '2026-11-08T13:00:00.000Z');
  // DST edge: Sat Mar 7 2026 → Sunday Mar 8 8 AM EDT = 12:00Z
  assert.equal(computeSnoozeUntil('tomorrow', new Date('2026-03-07T15:00:00Z'), { timeZone: tz }).toISOString(), '2026-03-08T12:00:00.000Z');
  // Spoken/written result text is built from the same formatter.
  assert.equal(formatSnoozeTime(computeSnoozeUntil('tomorrow', now, { timeZone: tz }), now, tz), 'Tomorrow, 8:00 AM');
  assert.match(describeSnoozeOptions(now, tz), /tomorrow → Tomorrow, 8:00 AM/);
});

test('history cap drops oldest without orphaning tool results', () => {
  const h = [];
  for (let i = 0; i < 30; i++) {
    h.push({ role: 'user', content: `u${i}`, at: i });
    h.push({ role: 'assistant', content: '', at: i, toolCalls: [{ id: `c${i}`, name: 'x', args: {} }] });
    h.push({ role: 'tool', toolCallId: `c${i}`, name: 'x', content: 'r', at: i });
  }
  const capped = capHistory(h, 40);
  assert.ok(capped.length <= 40);
  assert.equal(capped[0].role, 'user');
});

test('prompt contains mode section, [YOU] marker, ledger and context notes', () => {
  const session = {
    id: 'thread:t1', uid: 'u', mode: 'voice', createdAt: 0, updatedAt: 0,
    focus: { folder: 'inbox', threadId: 't1', queue: ['t0', 't1', 't2'], index: 1, queueSource: 'folder' },
    ledger: [{ at: 1, kind: 'archive', label: "Archived 'Lunch' from Bob" }],
    history: [], pendingContext: ['New mail from Dana arrived'],
    draft: { to: ['sarah@corp.com'], subject: 'Re: Budget review', body: 'Sure.', type: 'reply' },
  };
  const p = buildSystemPrompt({
    mode: 'voice', userEmail: me, userName: 'Greg', tz: 'America/New_York', now: new Date('2026-11-07T20:30:00Z'),
    draftingPreferences: { userName: 'Greg', tones: ['friendly'], signOffStyle: 'best' }, focusThread: thread, folder: 'inbox', session,
    styleProfileText: 'Writes tersely.', contactNotes: [{ email: 'sarah@corp.com', name: 'Sarah', notes: 'CFO; prefers bullet points' }],
  });
  assert.match(p, /MODE: VOICE/);
  assert.match(p, /\[YOU\]/);
  assert.match(p, /Archived 'Lunch' from Bob/);
  assert.match(p, /New mail from Dana arrived/);
  assert.match(p, /Position 2 of 3/);
  assert.match(p, /Writes tersely/);
  assert.match(p, /CFO; prefers bullet points/);
  assert.match(p, /<current_draft type="reply">/);
  assert.match(p, /Saturday, November 7, 2026 at 3:30 PM EST/);
  assert.ok(p.length < 24_000, `prompt too long: ${p.length}`);
  const text = buildSystemPrompt({ mode: 'text', userEmail: me, now: new Date(), folder: 'inbox', session: { ...session, pendingContext: [] } });
  assert.match(text, /MODE: TEXT/);
  assert.match(text, /No email thread is open/);
});

test('SSRF guard classifies private addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '::1', '::ffff:10.0.0.1', 'fd00::1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

console.log(`\n${passed} checks passed`);
