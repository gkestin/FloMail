#!/usr/bin/env node
/**
 * Zero-framework tests for the pure parts of src/lib/intelligence
 * (heuristics.ts, brief-text.ts). Run: node scripts/test-intelligence.mjs
 *
 * The TS sources are transpiled in-memory with the project's TypeScript so no
 * extra tooling is needed; only relative imports between the pure modules are
 * resolved (they import nothing else at runtime).
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('node:module');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INTEL = resolve(ROOT, 'src/lib/intelligence');

const cache = new Map();
function loadTs(file) {
  const full = resolve(INTEL, file.endsWith('.ts') ? file : `${file}.ts`);
  if (cache.has(full)) return cache.get(full).exports;
  const src = readFileSync(full, 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: full,
  });
  const m = new Module(full, null);
  m.filename = full;
  m.paths = [];
  m.require = (id) => {
    if (id.startsWith('./')) return loadTs(id.slice(2));
    if (id === 'server-only') return {};
    throw new Error(`test loader: unexpected import "${id}" from ${file}`);
  };
  cache.set(full, m);
  m._compile(outputText, full);
  return m.exports;
}

const H = loadTs('heuristics');
const B = loadTs('brief-text');

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-07T15:00:00Z');
const ME = 'greg@example.com';

function msg(over = {}) {
  return {
    id: over.id || 'm1',
    threadId: over.threadId || 't1',
    from: over.from || { name: 'Sarah Chen', email: 'sarah@acme.com' },
    to: over.to || [{ email: ME }],
    cc: over.cc || [],
    subject: over.subject ?? 'Budget approval',
    snippet: over.snippet ?? 'Can you sign off by Friday?',
    date: over.date ?? NOW - 2 * 3_600_000,
    labelIds: over.labelIds || ['INBOX', 'UNREAD', 'IMPORTANT'],
    ...over,
  };
}
function thread(messages, over = {}) {
  const labels = new Set();
  for (const m of messages) for (const l of m.labelIds) labels.add(l);
  const last = messages[messages.length - 1];
  return { id: over.id || last.threadId, subject: messages[0].subject, snippet: last.snippet, messages, labelIds: [...labels], lastMessageAt: last.date };
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}\n${e.stack || e}`);
    process.exitCode = 1;
  }
}

console.log('heuristics');
test('automated addresses', () => {
  assert.equal(H.isAutomatedAddress('noreply@github.com'), true);
  assert.equal(H.isAutomatedAddress('no-reply@accounts.google.com'), true);
  assert.equal(H.isAutomatedAddress('newsletter+weekly@substack.com'), true);
  assert.equal(H.isAutomatedAddress('sarah@acme.com'), false);
  assert.equal(H.isAutomatedAddress('support@acme.com'), false);
});

test('newsletter → noise (confident)', () => {
  const t = thread([msg({ from: { name: 'Morning Brew', email: 'crew@morningbrew.com' }, listUnsubscribe: '<https://x/u>', labelIds: ['INBOX', 'UNREAD'] })]);
  const r = H.preClassify(t, ME, NOW);
  assert.equal(r.category, 'noise');
  assert.equal(r.confident, true);
  assert.match(r.reason, /Newsletter/);
});

test('promotions label → noise even without list headers', () => {
  const t = thread([msg({ labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] })]);
  assert.equal(H.preClassify(t, ME, NOW).category, 'noise');
});

test('user sent the latest message → fyi (confident)', () => {
  const t = thread([msg({ id: 'a' }), msg({ id: 'b', from: { email: ME }, to: [{ email: 'sarah@acme.com' }], date: NOW - 3_600_000, labelIds: ['INBOX', 'SENT'] })]);
  const r = H.preClassify(t, ME, NOW);
  assert.equal(r.category, 'fyi');
  assert.equal(r.confident, true);
});

test('automated sender, routine subject → fyi; action-y subject → model', () => {
  const routine = thread([msg({ from: { name: 'GitHub', email: 'noreply@github.com' }, subject: '[repo] PR merged', labelIds: ['INBOX', 'UNREAD'] })]);
  assert.equal(H.preClassify(routine, ME, NOW).confident, true);
  assert.equal(H.preClassify(routine, ME, NOW).category, 'fyi');
  const action = thread([msg({ from: { name: 'Billing', email: 'noreply@stripe.com' }, subject: 'Action required: payment failed', labelIds: ['INBOX', 'UNREAD'] })]);
  assert.equal(H.preClassify(action, ME, NOW).confident, false);
});

test('unread + important from a human → needs_you candidate, not confident', () => {
  const r = H.preClassify(thread([msg()]), ME, NOW);
  assert.equal(r.category, 'needs_you');
  assert.equal(r.confident, false);
  assert.ok(r.priority >= 60, `priority ${r.priority}`);
  assert.ok(r.hints.includes('unread'));
});

test('sortByPriority: category rank first, then priority, then recency', () => {
  const items = [
    { threadId: 'n', category: 'noise', priority: 99, receivedAt: 3 },
    { threadId: 'f', category: 'fyi', priority: 90, receivedAt: 2 },
    { threadId: 'y1', category: 'needs_you', priority: 50, receivedAt: 1 },
    { threadId: 'y2', category: 'needs_you', priority: 50, receivedAt: 9 },
    { threadId: 'y3', category: 'needs_you', priority: 80, receivedAt: 0 },
  ];
  assert.deepEqual(H.sortByPriority(items).map((i) => i.threadId), ['y3', 'y2', 'y1', 'f', 'n']);
});

test('spokenSubject strips prefixes and truncates', () => {
  assert.equal(H.spokenSubject('Re: Fwd: Budget approval for Q4 planning cycle and beyond'), 'Budget approval for Q4 planning cycle and…');
  assert.equal(H.spokenSubject('RE: RE: hello'), 'hello');
  assert.equal(H.cleanSubject(''), '(no subject)');
});

console.log('waiting-on');
test('selects threads where my message is last for ≥ 2 days', () => {
  const waiting = thread(
    [msg({ id: 'a', date: NOW - 6 * DAY }), msg({ id: 'b', from: { email: ME }, to: [{ name: 'Sarah Chen', email: 'sarah@acme.com' }], date: NOW - 3 * DAY, labelIds: ['SENT'] })],
    { id: 'w' }
  );
  const replied = thread(
    [msg({ id: 'c', from: { email: ME }, to: [{ email: 'tom@acme.com' }], date: NOW - 4 * DAY, labelIds: ['SENT'] }), msg({ id: 'd', from: { email: 'tom@acme.com' }, date: NOW - 1 * DAY })],
    { id: 'r' }
  );
  const tooRecent = thread([msg({ id: 'e', from: { email: ME }, to: [{ email: 'lisa@acme.com' }], date: NOW - 1 * DAY, labelIds: ['SENT'] })], { id: 'tr' });
  const toNoreply = thread([msg({ id: 'f', from: { email: ME }, to: [{ email: 'noreply@service.com' }], date: NOW - 5 * DAY, labelIds: ['SENT'] })], { id: 'nr' });
  const noteToSelf = thread([msg({ id: 'g', from: { email: ME }, to: [{ email: ME }], date: NOW - 5 * DAY, labelIds: ['SENT'] })], { id: 'self' });
  const massMail = thread(
    [msg({ id: 'h', from: { email: ME }, to: Array.from({ length: 12 }, (_, i) => ({ email: `p${i}@x.com` })), date: NOW - 5 * DAY, labelIds: ['SENT'] })],
    { id: 'mass' }
  );
  const out = H.selectWaitingOn([waiting, replied, tooRecent, toNoreply, noteToSelf, massMail], ME, NOW);
  assert.deepEqual(out.map((w) => w.threadId), ['w']);
  assert.equal(out[0].to, 'Sarah Chen');
  assert.equal(out[0].daysWaiting, 3);
  assert.equal(out[0].subject, 'Budget approval');
});

test('orders by days waiting desc', () => {
  const a = thread([msg({ id: 'a', from: { email: ME }, to: [{ email: 'a@x.com' }], date: NOW - 3 * DAY, labelIds: ['SENT'] })], { id: 'a' });
  const b = thread([msg({ id: 'b', from: { email: ME }, to: [{ email: 'b@x.com' }], date: NOW - 9 * DAY, labelIds: ['SENT'] })], { id: 'b' });
  assert.deepEqual(H.selectWaitingOn([a, b], ME, NOW).map((w) => w.threadId), ['b', 'a']);
});

console.log('brief text');
const brief = {
  generatedAt: NOW - 120_000,
  counts: { needs_you: 3, fyi: 2, noise: 14 },
  items: [
    { threadId: '1', from: 'Sarah Chen <sarah@acme.com>', subject: 'Re: Budget approval', reason: 'asks for sign-off by Friday', category: 'needs_you', priority: 90, receivedAt: NOW },
    { threadId: '2', from: 'Tom Ito <tom@acme.com>', subject: 'Offsite dates', reason: 'needs your availability', category: 'needs_you', priority: 75, receivedAt: NOW },
    { threadId: '3', from: 'lisa@acme.com', subject: 'Contract draft', reason: 'waiting on your edits', category: 'needs_you', priority: 60, receivedAt: NOW },
    { threadId: '4', from: 'GitHub <noreply@github.com>', subject: 'PR merged', reason: 'Automated notification', category: 'fyi', priority: 20, receivedAt: NOW },
    { threadId: '5', from: 'Me', subject: 'Notes', reason: 'You sent the latest message', category: 'fyi', priority: 30, receivedAt: NOW },
    ...Array.from({ length: 14 }, (_, i) => ({ threadId: `n${i}`, from: `List ${i} <news${i}@x.com>`, subject: `Weekly ${i}`, reason: 'Newsletter', category: 'noise', priority: 5, receivedAt: NOW })),
  ],
  waitingOn: [{ threadId: 'w', to: 'Sarah Chen', subject: 'Budget approval', sentAt: NOW - 3 * DAY, daysWaiting: 3 }],
};

test('briefToSpoken follows the UX-INTENT shape', () => {
  const s = B.briefToSpoken(brief);
  assert.equal(s, '3 need you: Sarah about Budget approval, Tom about Offsite dates, and lisa about Contract draft. Want to start with Sarah?');
  assert.ok(!/[*_#\[\]]/.test(s), 'no markdown');
});

test('briefToSpoken with more than max names the top three', () => {
  const big = { ...brief, counts: { ...brief.counts, needs_you: 7 } };
  assert.match(B.briefToSpoken(big), /^7 need you\. Top three: Sarah about/);
  assert.match(B.briefToSpoken(brief, { max: 1 }), /^3 need you\. Top 1: Sarah about Budget approval\. Want to start with Sarah\?$/);
});

test('briefToSpoken when nothing needs you', () => {
  const quiet = { generatedAt: NOW, counts: { needs_you: 0, fyi: 2, noise: 5 }, items: [] };
  assert.equal(B.briefToSpoken(quiet), 'Nothing needs you right now. 2 are just FYI. Want me to clean up the 5 noisy ones?');
  assert.equal(B.briefToSpoken(quiet, { returning: true }), 'How can I help?');
  assert.equal(B.briefToSpoken({ generatedAt: NOW, counts: { needs_you: 0, fyi: 0, noise: 0 }, items: [] }), 'Nothing needs you right now. How can I help?');
});

test('briefToText is compact and includes ids', () => {
  const t = B.briefToText(brief, NOW);
  assert.match(t, /^Inbox brief \(generated 2 min ago\): 3 need you, 2 FYI, 14 noise\./);
  assert.match(t, /\[thread 1\]/);
  assert.match(t, /Noise: 14/);
  assert.match(t, /Waiting on 1:/);
});

test('waitingOnToSpoken', () => {
  assert.equal(B.waitingOnToSpoken([]), "You're not waiting on anyone right now.");
  assert.match(B.waitingOnToSpoken(brief.waitingOn), /^You're waiting on 1 person: Sarah about Budget approval, 3 days\. Want me to draft a follow-up\?$/);
});

console.log(process.exitCode ? `\n${passed} passed, some FAILED` : `\nall ${passed} passed`);
