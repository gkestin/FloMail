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
const { checkPublicHttpUrl } = await jiti.import(path.join(root, 'src/lib/server/ssrf-guard.ts'));
const { draftForStorage, attachRefsFromGmailDraft, needsAttachmentFetch } = await jiti.import(path.join(root, 'src/lib/agent/draft-storage.ts'));
const { mergePendingContext } = await jiti.import(path.join(root, 'src/lib/agent/loop.ts'));
const { resolveCommitFromSession, applyUIEvent, initialAgentView } = await jiti.import(path.join(root, 'src/lib/agent/view-model.ts'));
const { draftsSendRequest, sendGmailDraft } = await jiti.import(path.join(root, 'src/lib/gmail.ts'));
const { isMeaningfulUtterance } = await jiti.import(path.join(root, 'src/lib/agent/http.ts'));
const { removeFromQueue } = await jiti.import(path.join(root, 'src/lib/agent/tools/focus.ts'));
const { buildSystemPromptParts, isDraftMessage } = await jiti.import(path.join(root, 'src/lib/agent/prompt.ts'));
const { toSystemBlocks, withToolCache } = await jiti.import(path.join(root, 'src/lib/agent/providers/anthropic.ts'));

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

test('browse_url goes through the shared SSRF guard', () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '[::1]', '[::ffff:10.0.0.1]', 'localhost', 'metadata.google.internal']) {
    assert.equal(checkPublicHttpUrl(`http://${host}/x`).ok, false, host);
  }
  assert.equal(checkPublicHttpUrl('https://example.com/page').ok, true);
  assert.equal(checkPublicHttpUrl('ftp://example.com/page').ok, false);
});

test('attachment bytes never reach the session document', () => {
  const draft = {
    to: ['a@b.com'], subject: 'S', body: 'B', type: 'new',
    attachments: [
      { filename: 'big.pdf', mimeType: 'application/pdf', size: 20_000_000, data: 'x'.repeat(1000) },
      { filename: 'orig.xlsx', mimeType: 'application/x', size: 10, messageId: 'm1', attachmentId: 'a1', isFromOriginal: true },
    ],
  };
  const stored = draftForStorage(draft);
  assert.equal(stored.attachments[0].data, undefined);
  assert.equal(stored.attachments[0].filename, 'big.pdf');
  assert.equal(stored.attachments[0].size, 20_000_000);
  assert.equal(draft.attachments[0].data.length, 1000, 'input not mutated');
  assert.ok(JSON.stringify(stored).length < 1000);
  // After a Gmail save, uploads point at the saved draft's parts so bytes can be re-fetched on rebuild.
  const refs = [{ messageId: 'd9', attachmentId: 'p1', filename: 'big.pdf', size: 20_000_000 }];
  const linked = attachRefsFromGmailDraft(stored.attachments, refs);
  assert.equal(linked[0].attachmentId, 'p1');
  assert.equal(needsAttachmentFetch(linked[0]), true);
  assert.equal(needsAttachmentFetch(draft.attachments[0]), false, 'has data already');
  assert.equal(needsAttachmentFetch(linked[1]), true, 'forwarded original');
});

test('pendingContext: inject_context survives the turn save, consumed notes are dropped', () => {
  // A note added by another request while this turn ran, one this turn showed the model, one this request added.
  const out = mergePendingContext(['New mail from Dana', 'Now viewing: Bob — Lunch'], ['Now viewing: Bob — Lunch'], ['Now viewing: Sarah — Budget']);
  assert.deepEqual(out, ['New mail from Dana', 'Now viewing: Sarah — Budget']);
  assert.deepEqual(mergePendingContext(['a'], [], ['a']), ['a'], 'deduped');
  assert.equal(mergePendingContext([], [], Array.from({ length: 15 }, (_, i) => `n${i}`)).length, 10, 'capped');
});

test("commit answered 'none': only a missing draft counts as sent", () => {
  const pending = { draftId: 'd1' };
  assert.equal(resolveCommitFromSession(null, pending), 'unknown');
  assert.equal(resolveCommitFromSession({ draft: undefined }, pending), 'sent');
  assert.equal(resolveCommitFromSession({ draft: { to: [], subject: '', body: '', type: 'new', gmailDraftId: 'd1' } }, pending), 'cancelled');
  assert.equal(resolveCommitFromSession({ draft: { to: [], subject: '', body: '', type: 'new' } }, pending), 'cancelled');
  assert.equal(resolveCommitFromSession({ draft: { to: [], subject: '', body: '', type: 'new', gmailDraftId: 'other' } }, pending), 'sent');
});

test('reducer: send_pending → cancelled restores no draft on its own; committed marks sent', () => {
  const pending = { draftId: 'd1', to: ['a@b.com'], subject: 'S', commitAt: Date.now() + 5000, createdAt: Date.now() };
  let st = applyUIEvent(initialAgentView(), { type: 'draft', draft: { to: ['a@b.com'], subject: 'S', body: 'B', type: 'new', gmailDraftId: 'd1' } });
  st = applyUIEvent(st, { type: 'send_pending', pending });
  assert.equal(st.draft, null);
  assert.deepEqual(st.pendingSend, pending);
  const cancelled = applyUIEvent(st, { type: 'send_cancelled', draftId: 'd1' });
  assert.equal(cancelled.pendingSend, null);
  const sent = applyUIEvent(st, { type: 'send_committed', draftId: 'd1', to: ['a@b.com'] });
  assert.equal(sent.pendingSend, null);
  assert.equal(sent.transcript[sent.transcript.length - 1].kind, 'sent');
});

await (async () => {
  // drafts.send is POST users/me/drafts/send with body { id } — the /drafts/{id}/send path does not exist.
  const req = draftsSendRequest('r-123');
  assert.equal(req.url, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts/send');
  assert.deepEqual(JSON.parse(req.body), { id: 'r-123' });
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ id: 'msg1', threadId: 't1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await sendGmailDraft('tok', 'r-123');
    assert.equal(result.status, 'sent');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts/send');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { id: 'r-123' });
    globalThis.fetch = async () => new Response('Not Found', { status: 404 });
    assert.equal((await sendGmailDraft('tok', 'gone')).status, 'not_found', 'a 404 is reported as not_found, never as sent');
  } finally {
    globalThis.fetch = realFetch;
  }
  passed += 1;
  console.log('ok - sendGmailDraft posts to /drafts/send with { id } and reports 404 as not_found');
})();

test('wordless ASR turns are rejected before the loop', () => {
  for (const t of ['...', '…', ' . ', '?!', '—', '']) assert.equal(isMeaningfulUtterance(t), false, JSON.stringify(t));
  for (const t of ['ok', 'archive it', 'Año', '2', 'なに']) assert.equal(isMeaningfulUtterance(t), true, t);
});

test('queue removal: archived thread leaves the queue and focus advances to what followed', () => {
  const focus = { folder: 'inbox', threadId: 'b', queue: ['a', 'b', 'c', 'd'], index: 1, queueSource: 'folder' };
  const r = removeFromQueue(focus, ['b']);
  assert.equal(r.moved, true);
  assert.deepEqual(r.focus.queue, ['a', 'c', 'd']);
  assert.equal(r.focus.threadId, 'c');
  assert.equal(r.focus.index, 1);
  // last one removed → the new last
  const last = removeFromQueue({ ...focus, threadId: 'd', index: 3 }, ['d']);
  assert.equal(last.focus.threadId, 'c');
  assert.equal(last.focus.index, 2);
  // batch removes several incl. the open one
  const batch = removeFromQueue(focus, ['a', 'b', 'c']);
  assert.deepEqual(batch.focus.queue, ['d']);
  assert.equal(batch.focus.threadId, 'd');
  // queue empties → inbox
  const empty = removeFromQueue({ ...focus, queue: ['b'], index: 0 }, ['b']);
  assert.equal(empty.moved, true);
  assert.equal(empty.focus.threadId, undefined);
  assert.equal(empty.focus.index, -1);
  // removing another thread keeps the focus, re-indexes
  const other = removeFromQueue(focus, ['a']);
  assert.equal(other.moved, false);
  assert.equal(other.focus.threadId, 'b');
  assert.equal(other.focus.index, 0);
});

test('prompt split: stable prefix is identical across turns, dynamic carries the thread; drafts labelled', () => {
  const base = {
    mode: 'voice', userEmail: me, userName: 'Greg', tz: 'America/New_York',
    draftingPreferences: { userName: 'Greg', tones: ['friendly'], signOffStyle: 'best' }, folder: 'inbox',
    styleProfileText: 'Writes tersely.',
  };
  const session = (ledger) => ({
    id: 'voice:x', uid: 'u', mode: 'voice', createdAt: 0, updatedAt: 0,
    focus: { folder: 'inbox', threadId: 't1', queue: ['t1'], index: 0, queueSource: 'folder' }, ledger, history: [],
  });
  const a = buildSystemPromptParts({ ...base, now: new Date('2026-11-27T10:00:00Z'), focusThread: thread, session: session([]) });
  const b = buildSystemPromptParts({ ...base, now: new Date('2026-11-27T10:05:00Z'), focusThread: null, session: session([{ at: 1, kind: 'archive', label: 'Archived X' }]) });
  assert.equal(a.stable, b.stable, 'stable prefix must not change between turns');
  assert.match(a.stable, /MODE: VOICE/);
  assert.match(a.stable, /LEAD WITH WORDS/);
  assert.match(a.stable, /NEVER INSIST/);
  assert.match(a.stable, /Writes tersely/);
  assert.doesNotMatch(a.stable, /CURRENT DATE/);
  assert.match(a.dynamic, /CURRENT DATE/);
  assert.match(a.dynamic, /<current_email_thread/);
  assert.match(b.dynamic, /Archived X/);
  assert.doesNotMatch(a.stable, /Next one\?/);
  // Draft messages in a thread are labelled and never read as sent
  const withDraft = { ...thread, messages: [...thread.messages, { ...thread.messages[0], id: 'm2', labels: ['DRAFT'], from: { email: me }, body: 'unsent reply' }] };
  const c = buildSystemPromptParts({ ...base, now: new Date(), focusThread: withDraft, session: session([]) });
  assert.match(c.dynamic, /\[DRAFT — not sent\]/);
  assert.match(c.dynamic, /1 message\(s\) below are UNSENT/);
  assert.equal(isDraftMessage({ labels: ['DRAFT'] }), true);
  // Provider caching: stable block + last tool carry cache_control
  const blocks = toSystemBlocks(a);
  assert.deepEqual(blocks[0].cache_control, { type: 'ephemeral' });
  assert.equal(blocks[1].cache_control, undefined);
  const tools = withToolCache([{ name: 'x', description: 'd', input_schema: { type: 'object', properties: {} } }, { name: 'y', description: 'd', input_schema: { type: 'object', properties: {} } }]);
  assert.equal(tools[0].cache_control, undefined);
  assert.deepEqual(tools[1].cache_control, { type: 'ephemeral' });
});

console.log(`\n${passed} checks passed`);
