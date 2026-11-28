/**
 * Pure-logic checks for the v2 brain (no network, no Firestore, no framework).
 * Run: node scripts/test-brain.mjs
 */
import { createJiti } from 'jiti';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Firestore and the Google token mint are replaced by in-memory stand-ins so the REAL loop,
// session persistence and tools can run here; Gmail is a fetch mock (see the voice v3 section).
const stubs = path.join(root, 'scripts', 'stubs');
const jiti = createJiti(import.meta.url, {
  alias: {
    '@/lib/server/firebase-admin': path.join(stubs, 'firebase-admin.cjs'),
    '@/lib/server/google-tokens': path.join(stubs, 'google-tokens.cjs'),
    '@': path.join(root, 'src'),
    'server-only': path.join(root, 'scripts', 'noop.cjs'),
  },
});

const { buildDraft, applyDraftPatch, subjectFor } = await jiti.import(path.join(root, 'src/lib/agent/draft-builder.ts'));
const { computeSnoozeUntil, resolveAgentSnoozeDate, formatSnoozeTime, describeSnoozeOptions } = await jiti.import(path.join(root, 'src/lib/snooze-options.ts'));
const { buildStableSystem, threadOpenedBlock, stateBlock, isDraftMessage } = await jiti.import(path.join(root, 'src/lib/agent/prompt.ts'));
const { loadSegment, storeSegment } = await jiti.import(path.join(root, 'src/lib/agent/session.ts'));
const { checkPublicHttpUrl } = await jiti.import(path.join(root, 'src/lib/server/ssrf-guard.ts'));
const { draftForStorage, attachRefsFromGmailDraft, needsAttachmentFetch } = await jiti.import(path.join(root, 'src/lib/agent/draft-storage.ts'));
const { mergePendingContext } = await jiti.import(path.join(root, 'src/lib/agent/loop.ts'));
const { resolveCommitFromSession, applyUIEvent, initialAgentView } = await jiti.import(path.join(root, 'src/lib/agent/view-model.ts'));
const { draftsSendRequest, sendGmailDraft } = await jiti.import(path.join(root, 'src/lib/gmail.ts'));
const { isMeaningfulUtterance, parseVoiceExtras, parseTurnEvent } = await jiti.import(path.join(root, 'src/lib/agent/http.ts'));
const { removeFromQueue } = await jiti.import(path.join(root, 'src/lib/agent/tools/focus.ts'));
const memory = await jiti.import(path.join(root, 'src/lib/agent/memory.ts'));
const request = await jiti.import(path.join(root, 'src/lib/agent/request.ts'));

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

test('v2 history migrates into the open segment without orphaning tool results', () => {
  const h = [{ role: 'tool', toolCallId: 'lost', name: 'x', content: 'orphan', at: 1 }];
  for (let i = 0; i < 3; i++) {
    h.push({ role: 'user', content: `u${i}`, at: i + 1 });
    h.push({ role: 'assistant', content: i === 2 ? 'calling' : '', at: i + 1, toolCalls: [{ id: `c${i}`, name: 'x', args: { n: i } }] });
    if (i < 2) h.push({ role: 'tool', toolCallId: `c${i}`, name: 'x', content: i === 1 ? 'ERROR: nope' : 'r', at: i + 1 });
  }
  const seg = loadSegment(undefined, h, 't1', 99);
  assert.equal(seg.threadId, 't1');
  assert.equal(seg.openedAt, 1);
  assert.deepEqual(seg.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
  assert.deepEqual(seg.messages[2].content[0], { type: 'tool_result', tool_use_id: 'c0', content: 'r' });
  assert.equal(seg.messages[2].content[1].text, 'u1', 'the next user words share the tool-result message');
  assert.equal(seg.messages[4].content[0].is_error, true);
  assert.equal(seg.messages[6].content[0].content, '(interrupted — no result)', 'an unanswered tool_use gets a synthetic result');
  // Storage round-trip is byte-exact (one JSON string; Firestore maps do not keep key order).
  const stored = storeSegment(seg);
  assert.equal(typeof stored.messagesJson, 'string');
  assert.deepEqual(loadSegment(stored, [], 't1', 0), seg);
  assert.deepEqual(loadSegment(undefined, [], 't9', 5), { threadId: 't9', openedAt: 5, messages: [] });
});

const voiceFocus = { folder: 'inbox', threadId: 't1', queue: ['t0', 't1', 't2'], index: 1, queueSource: 'folder' };

test('stable system prompt: same bytes every turn, nothing per-turn in it, narration policy', () => {
  const input = { mode: 'voice', userEmail: me, userName: 'Greg', draftingPreferences: { userName: 'Greg', tones: ['friendly'], signOffStyle: 'best' }, styleProfileText: 'Writes tersely.' };
  const a = buildStableSystem(input);
  assert.equal(a, buildStableSystem({ ...input }));
  assert.match(a, /MODE: VOICE/);
  assert.match(a, /NEVER INSIST/);
  assert.match(a, /Writes tersely/);
  assert.match(a, /Never state an outcome before the tool result/);
  assert.match(a, /read_email_aloud/);
  assert.match(a, /recall_session/);
  assert.doesNotMatch(a, /LEAD WITH WORDS/);
  assert.doesNotMatch(a, /offer to read it/i);
  assert.doesNotMatch(a, /2026|CURRENT DATE|current_email_thread|SESSION LEDGER/);
  assert.ok(a.length < 24_000, `prompt too long: ${a.length}`);
  assert.match(buildStableSystem({ ...input, mode: 'text' }), /MODE: TEXT/);
});

test('thread block and state block carry everything that changes per turn', () => {
  const now = new Date('2026-11-07T20:30:00Z');
  const opened = threadOpenedBlock({ threadId: 't1', thread, focus: voiceFocus, userEmail: me, now, tz: 'America/New_York', contactNotes: [{ email: 'sarah@corp.com', name: 'Sarah', notes: 'CFO; prefers bullet points' }] });
  assert.ok(opened.startsWith(memory.OPENED_PREFIX));
  assert.match(opened, /email 2 of 3 in the Inbox list/);
  assert.match(opened, /<current_email_thread id="t1"/);
  assert.match(opened, /CFO; prefers bullet points/);
  assert.match(threadOpenedBlock({ threadId: 'gone', thread: null, focus: voiceFocus, userEmail: me, now }), /could not be loaded/);
  // Draft messages in a thread are labelled and never read as sent
  const withDraft = { ...thread, messages: [...thread.messages, { ...thread.messages[0], id: 'm2', labels: ['DRAFT'], from: { email: me }, body: 'unsent reply' }] };
  const c = threadOpenedBlock({ threadId: 't1', thread: withDraft, focus: voiceFocus, userEmail: me, now });
  assert.match(c, /\[DRAFT — not sent\]/);
  assert.match(c, /\[YOU\]/);
  assert.match(c, /1 message\(s\) below are UNSENT/);
  assert.equal(isDraftMessage({ labels: ['DRAFT'] }), true);

  const session = {
    focus: voiceFocus,
    draft: { to: ['sarah@corp.com'], subject: 'Re: Budget review', body: 'Sure.', type: 'reply' },
    pendingSend: { draftId: 'd', to: ['sarah@corp.com'], subject: 's', commitAt: now.getTime() + 4000, createdAt: now.getTime() },
    lastAction: { kind: 'archive', threadIds: ['t0'], label: "Archived 'Lunch' from Bob", at: now.getTime(), undoUntil: now.getTime() + 4000 },
  };
  const st = stateBlock({ now, tz: 'America/New_York', session, thread, notes: ['New mail from Dana arrived'], interruption: 'rewritten' });
  assert.ok(st.startsWith(memory.STATE_PREFIX) && st.endsWith('</state>'));
  assert.match(st, /Saturday, November 7, 2026 at 3:30 PM EST \(timezone America\/New_York\)/);
  assert.match(st, /thread t1, email 2 of 3 in the Inbox list — in the inbox, not starred/);
  assert.match(st, /Draft on screen \(reply\) — To: sarah@corp.com \| Subject: Re: Budget review\nBody[^\n]*\nSure\./);
  assert.match(st, /undo_send/);
  assert.match(st, /Archived 'Lunch' from Bob" can still be undone/);
  assert.match(st, /- New mail from Dana arrived/);
  assert.match(st, /heard only the part before "\[interrupted\]"/);
  const quiet = stateBlock({ now, session: { focus: { ...voiceFocus, threadId: undefined, index: -1 } }, thread: null, draftUnchanged: true });
  assert.match(quiet, /the Inbox list; no email is open/);
  assert.match(quiet, /No draft on screen/);
  assert.match(stateBlock({ now, session, thread, draftUnchanged: true }), /Body unchanged since you last saw it/);
  const longDraft = stateBlock({ now, session: { ...session, draft: { ...session.draft, body: 'x'.repeat(4000) } }, thread });
  assert.ok(longDraft.length < 2400, 'the draft in the state block is capped at 1,500 characters');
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

// ---------------------------------------------------------------------------
// Voice v3 (docs/VOICE-V3.md): reflex layer, memory (receipts / segment /
// compaction / budget valve), request layout + prompt-cache prefix, intros,
// read-aloud, speech grants — and the REAL loop driven end to end with a
// scripted model, an in-memory Firestore and a Gmail fetch mock.
// ---------------------------------------------------------------------------
const reflex = await jiti.import(path.join(root, 'src/lib/agent/reflex.ts'));
const introText = await jiti.import(path.join(root, 'src/lib/agent/intro-text.ts'));
const intros = await jiti.import(path.join(root, 'src/lib/agent/intros.ts'));
const threadCache = await jiti.import(path.join(root, 'src/lib/agent/thread-cache.ts'));
const grants = await jiti.import(path.join(root, 'src/lib/server/voice-grants.ts'));
const recall = await jiti.import(path.join(root, 'src/lib/agent/tools/recall.ts'));
const readAloud = await jiti.import(path.join(root, 'src/lib/agent/tools/read-aloud.ts'));
const models = await jiti.import(path.join(root, 'src/lib/agent/models.ts'));
const diagnostics = await jiti.import(path.join(root, 'src/lib/agent/diagnostics.ts'));
const sessionLog = await jiti.import(path.join(root, 'src/lib/agent/session-log.ts'));
const { runTurn } = await jiti.import(path.join(root, 'src/lib/agent/loop.ts'));
const { CollectSink } = await jiti.import(path.join(root, 'src/lib/agent/events.ts'));
const { getSession } = await jiti.import(path.join(root, 'src/lib/agent/session.ts'));
const { toAnthropicTools, toolsForMode } = await jiti.import(path.join(root, 'src/lib/agent/tools/index.ts'));
const { deepgramTranscript } = await jiti.import(path.join(root, 'src/lib/server/transcribe.ts'));
const { store } = await jiti.import(path.join(stubs, 'firebase-admin.cjs'));
const { STT_PROVIDER_ORDER, TTS_PROVIDER_ORDER } = await jiti.import(path.join(root, 'src/lib/voice/contract.ts'));

async function testAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

test('models: verified ids, per-mode defaults, thinking off only for Haiku 5.5 in voice', () => {
  for (const id of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5', 'claude-opus-5', 'claude-sonnet-4-6', 'claude-haiku-4-5']) {
    assert.equal(models.resolveModel(id, 'voice').modelId, id);
  }
  assert.equal(models.resolveModel(undefined, 'text').modelId, 'claude-sonnet-5-5');
  assert.equal(models.resolveModel(undefined, 'voice').modelId, models.VOICE_DEFAULT_MODEL_ID);
  assert.equal(models.VOICE_DEFAULT_MODEL_ID, 'claude-haiku-5-5'); // picked by scripts/voice/model-bakeoff.mjs
  assert.deepEqual(models.VOICE_MODEL_CHOICES.map((c) => c.id), ['claude-haiku-5-5', 'claude-haiku-4-5', 'claude-sonnet-5-5']);
  assert.deepEqual(models.modelRequestOptions('claude-haiku-5-5', 'voice'), { thinking: { type: 'disabled' } });
  for (const [id, mode] of [['claude-haiku-5-5', 'text'], ['claude-haiku-4-5', 'voice'], ['claude-sonnet-5-5', 'voice'], ['claude-opus-5-5', 'text']]) {
    assert.deepEqual(models.modelRequestOptions(id, mode), {}, `${id}/${mode} must not get a thinking parameter`);
  }
  assert.match(models.resolveModel('gpt-5', 'text').notice, /GPT/);
});

test('reflex matcher: exact short commands run tools; near-misses go to the model', () => {
  const on = { hasThread: true, hasDraft: false, sendPending: false, batchPending: false };
  const m = (text, state = on) => reflex.matchReflex(text, state);
  const tool = (name, args = {}) => ({ kind: 'tool', tool: name, args });
  for (const s of ['Archive it.', 'archive', 'Um, please archive this one', 'Okay, archive that email', 'archive the message']) assert.deepEqual(m(s), tool('archive_email'), s);
  for (const s of ['Skip.', 'next', 'Next one', 'skip this one', 'go to the next email', 'move on']) assert.deepEqual(m(s), tool('go_to_next_email'), s);
  for (const s of ['previous', 'Go back.', 'back one', 'go to the previous one']) assert.deepEqual(m(s), tool('go_to_previous_email'), s);
  for (const s of ['read it', 'Read it to me.', 'read this out loud', 'read the email']) assert.deepEqual(m(s), tool('read_email_aloud', { which: 'latest' }), s);
  assert.deepEqual(m('undo'), tool('undo_last_action'));
  assert.deepEqual(m('Undo that!', { ...on, sendPending: true }), tool('undo_send'));
  const snoozes = { 'snooze until tomorrow': 'tomorrow', 'Snooze it till Monday.': 'next_week', 'snooze this for an hour': 'in_1_hour', 'snooze for 30 minutes': 'in_30_minutes', 'snooze until tonight': 'later_today', 'snooze this weekend': 'this_weekend', 'snooze 3 hours': 'in_3_hours', 'snooze to next week': 'next_week', 'snooze it for half an hour': 'in_30_minutes' };
  for (const [s, preset] of Object.entries(snoozes)) assert.deepEqual(m(s), tool('snooze_email', { snooze_until: preset }), s);
  // send only with a draft on screen and no send pending
  assert.equal(m('send it'), null);
  assert.deepEqual(m('Send it.', { ...on, hasDraft: true }), tool('send_email', { confirm: 'confirmed' }));
  assert.deepEqual(m('go ahead and send it', { ...on, hasDraft: true }), tool('send_email', { confirm: 'confirmed' }));
  assert.equal(m('send it', { ...on, hasDraft: true, sendPending: true }), null);
  assert.deepEqual(m('read it back', { ...on, hasDraft: true }), tool('read_draft_aloud'));
  assert.equal(m('read it', { ...on, hasDraft: true }), null, 'email or draft? the model decides');
  // yes / no only as an answer to a tracked offer
  assert.equal(m('yes'), null);
  assert.equal(m('no'), null);
  assert.deepEqual(m('Yes.', { ...on, hasDraft: true, lastOffer: 'send' }), tool('send_email', { confirm: 'confirmed' }));
  assert.deepEqual(m('no', { ...on, hasDraft: true, lastOffer: 'send' }), { kind: 'say', text: 'Okay, not sending. What should I change?' });
  assert.deepEqual(m('yeah', { ...on, lastOffer: 'read' }), tool('read_email_aloud', { which: 'latest' }));
  // stop / cancel: undo a pending send, otherwise nothing to do server-side
  assert.deepEqual(m('stop'), { kind: 'silent' });
  assert.deepEqual(m('Wait!', { ...on, sendPending: true }), tool('undo_send'));
  assert.equal(m('cancel', { ...on, hasDraft: true }), null);
  // near-misses and anything long or ambiguous
  for (const s of ['archive all of these', "don't archive it", 'archive it and snooze the next', 'archive the newsletters', 'snooze it', 'snooze until Friday at noon', 'read it and archive it', 'next week', 'what is next', 'is it archived', 'archive it please and then go to the next one', '...', '']) {
    assert.equal(m(s), null, `"${s}" must go to the model`);
  }
  assert.equal(m('archive it', { ...on, hasThread: false }), null);
  assert.equal(m('archive it', { ...on, batchPending: true }), null, 'never reflex while a batch preview is pending');
  assert.equal(m('yes', { ...on, batchPending: true, lastOffer: 'send', hasDraft: true }), null);
  assert.equal(reflex.normalizeUtterance('Um, okay — just ARCHIVE it, please!'), 'archive it');
  assert.equal(reflex.detectOffer('To Sarah. Sure. Send it, or change something?', true), 'send');
  assert.equal(reflex.detectOffer('It is long. Want me to read it?', false), 'read');
  assert.equal(reflex.detectOffer('Archived.', true), undefined);
  assert.equal(reflex.speakableFailure('ERROR: No email is open. Ask the user to open one, or use open_thread / search_emails.'), 'No email is open.');
  assert.equal(reflex.speakableFailure('ERROR: Could not archive: Failed to archive thread. The email is still in your inbox.'), 'Could not archive: Failed to archive thread. The email is still in your inbox.');
});

const T0 = Date.UTC(2026, 10, 27, 15, 38); // 10:38 AM in New York
const MIN = 60_000;
const txt = (text) => ({ type: 'text', text });

test('receipt writer: who, what, when, exact sent text, failures; list views with nothing done leave none', () => {
  const part = {
    threadId: 't1', openedAt: T0, from: 'Sarah <sarah@corp.com>', subject: 'Budget review',
    messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ERROR: Could not snooze: 500. The email is still in your inbox.', is_error: true }] }],
  };
  const entries = [
    { at: T0 + MIN, kind: 'read', label: "Read the latest message of 'Budget review' from Sarah aloud (182 words)", threadId: 't1' },
    { at: T0 + 3 * MIN, kind: 'send', label: "Queued send to sarah@corp.com re 'Re: Budget review' (5 s undo)", threadId: 't1', detail: memory.clipSentText('x'.repeat(700)) },
    { at: T0 + 4 * MIN, kind: 'archive', label: "Archived 'Budget review' from Sarah", threadId: 't1' },
  ];
  const r = memory.writeReceipt(part, entries, T0 + 5 * MIN, 'America/New_York');
  assert.equal(r.threadId, 't1');
  assert.equal(r.at, T0 + 5 * MIN);
  const lines = r.text.split('\n');
  assert.equal(lines[0], 'Thread t1 — Sarah <sarah@corp.com>: "Budget review" — on screen 10:38 AM–10:43 AM');
  assert.equal(lines[1], "- 10:39 AM Read the latest message of 'Budget review' from Sarah aloud (182 words)");
  assert.equal(lines[3], `  Exact text: "${'x'.repeat(600)}…"`);
  assert.equal(lines[4], "- 10:42 AM Archived 'Budget review' from Sarah");
  assert.equal(lines[5], '- FAILED: Could not snooze: 500. The email is still in your inbox.');
  assert.match(memory.writeReceipt({ ...part, messages: [] }, [], T0 + MIN).text, /Nothing was done to it \(viewed only\)/);
  assert.equal(memory.writeReceipt({ openedAt: T0, messages: [] }, [], T0 + MIN), null);
  assert.match(memory.writeReceipt({ openedAt: T0, messages: [] }, [{ at: T0, kind: 'batch', label: 'Archived 12 newsletters' }], T0 + MIN).text, /^List view \(no email open\)[^\n]*\n- \d+:\d+ [AP]M Archived 12 newsletters$/);
  // the prompt shows at most 80 receipts, dropped from the front in steps of 20
  const many = (n) => Array.from({ length: n }, (_, i) => ({ at: i, text: `r${i}` }));
  assert.equal(memory.receiptsForPrompt(many(80)).length, 80);
  assert.equal(memory.receiptsForPrompt(many(81))[0].text, 'r20');
  assert.equal(memory.receiptsForPrompt(many(100)).length, 80);
  assert.equal(memory.receiptsForPrompt(many(101)).length, 61);
});

test('interruption: the last assistant message becomes what was heard + [interrupted]', () => {
  const seg = (last) => ({ openedAt: 0, messages: [{ role: 'user', content: [txt('hi')] }, last] });
  const said = 'Sarah wants to move the meeting to Thursday. Should I reply?';
  const a = seg({ role: 'assistant', content: [txt(said)] });
  assert.equal(memory.applyInterruption(a, 'Sarah wants to move'), 'rewritten');
  assert.deepEqual(a.messages[1].content, [txt('Sarah wants to move [interrupted]')]);
  assert.equal(memory.applyInterruption(a, 'Sarah'), 'rewritten', 'already marked: left alone');
  assert.deepEqual(a.messages[1].content, [txt('Sarah wants to move [interrupted]')]);
  // the client reports everything spoken in the reply, including a lead-in from an earlier step
  const b = seg({ role: 'assistant', content: [txt(said)] });
  memory.applyInterruption(b, 'One sec. Sarah wants');
  assert.equal(b.messages[1].content[0].text, 'Sarah wants [interrupted]');
  const c = seg({ role: 'assistant', content: [txt(said)] });
  assert.equal(memory.applyInterruption(c, said), 'none');
  assert.equal(c.messages[1].content[0].text, said);
  // a read-aloud ended the turn: nothing of the model's to rewrite
  const d = seg({ role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'read_email_aloud', input: {} }] });
  d.messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'Reading 182 words aloud' }] });
  assert.equal(memory.applyInterruption(d, 'Hello Greg'), 'noted');
});

test('budget valve: old long tool results are masked, tool pairs never split, hard cap folds into a receipt', () => {
  const big = 'x'.repeat(9000);
  const exchange = (i) => [
    { role: 'user', content: [txt(`<state>\nNow\n</state>`), txt(`question ${i}`)] },
    { role: 'assistant', content: [{ type: 'tool_use', id: `c${i}`, name: 'get_email_content', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i}`, content: big }] },
    { role: 'assistant', content: [txt(`answer ${i}`)] },
  ];
  const seg = { threadId: 't1', openedAt: T0, messages: [0, 1, 2, 3].flatMap(exchange) };
  assert.ok(memory.estimateTokens(seg.messages) > memory.SEGMENT_TOKEN_BUDGET);
  assert.equal(memory.maskOldToolResults(seg), 2);
  assert.match(seg.messages[2].content[0].content, /^\[Trimmed to save space: the 9000-character result of get_email_content\. Call get_email_content again/);
  assert.match(seg.messages[6].content[0].content, /^\[Trimmed/);
  assert.equal(seg.messages[10].content[0].content, big, 'the last two exchanges are untouched');
  assert.equal(seg.messages[14].content[0].content, big);
  assert.equal(memory.maskOldToolResults({ openedAt: 0, messages: exchange(0) }), 0, 'under budget: nothing is touched');
  const session = { focus: { threadId: 't1' }, ledger: [], receipts: [], segment: { threadId: 't1', openedAt: T0, from: 'Sarah', subject: 'Budget', messages: [0, 1, 2, 3].flatMap(exchange) } };
  const closed = memory.trimSegment(session, T0 + MIN, 'UTC', 5000);
  assert.ok(closed && closed.logText.includes('User: question 0'));
  assert.doesNotMatch(closed.logText, /<state>/);
  assert.equal(session.receipts.length, 1);
  assert.equal(session.segment.messages.length, 8);
  assert.deepEqual(session.segment.messages[0].content[1], txt('question 2'));
  assert.equal(memory.trimSegment(session, T0, 'UTC'), null);
});

test('request layout: tools → one system block → receipts + segment; ≤ 4 breakpoints; 1 h on the stable prefix', () => {
  const tools = [{ name: 'a', description: 'd', input_schema: { type: 'object', properties: {} } }, { name: 'b', description: 'd', input_schema: { type: 'object', properties: {} } }];
  const messages = [{ role: 'user', content: [txt('THREAD OPENED — …'), txt('<state>\n…\n</state>'), txt('archive it')] }];
  const none = request.buildModelRequest({ system: 'RULES', tools, receipts: [], messages });
  assert.deepEqual(none.system, [{ type: 'text', text: 'RULES', cache_control: { type: 'ephemeral', ttl: '1h' } }]);
  assert.equal(none.tools[0].cache_control, undefined);
  assert.deepEqual(none.tools[1].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.equal(none.messages.length, 1);
  assert.match(none.messages[0].content[0].text, /^SESSION RECEIPTS[\s\S]*\(None yet\.\)$/);
  assert.deepEqual(none.messages[0].content[3], { type: 'text', text: 'archive it', cache_control: { type: 'ephemeral' } });
  assert.equal(request.countBreakpoints(none), 3);
  const receipts = [{ threadId: 't0', at: 1, text: 'Thread t0 — …' }, { threadId: 't1', at: 2, text: 'Thread t1 — …' }];
  const withReceipts = request.buildModelRequest({ system: 'RULES', tools, receipts, messages });
  const lead = withReceipts.messages[0].content;
  assert.equal(lead[0].cache_control, undefined);
  assert.equal(lead[1].cache_control, undefined);
  assert.deepEqual(lead[2], { type: 'text', text: 'Thread t1 — …', cache_control: { type: 'ephemeral' } });
  assert.equal(request.countBreakpoints(withReceipts), 4);
  // a segment that starts with the assistant (a carried-over intro) still begins with a user message
  const carried = request.buildModelRequest({ system: 'RULES', tools, receipts, messages: [{ role: 'assistant', content: [txt('From Bob: lunch?')] }, { role: 'user', content: [txt('yes')] }] });
  assert.deepEqual(carried.messages.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.equal(request.countBreakpoints(carried), 4);
  // thinking blocks of the running tool loop are handed back in front of their assistant message, never stored
  const carry = new Map([[1, [{ type: 'thinking', thinking: 'hm', signature: 'sig' }]]]);
  const loopMessages = [messages[0], { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'a', input: { z: 1, a: 2 } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] }];
  const looped = request.buildModelRequest({ system: 'RULES', tools, receipts: [], messages: loopMessages, carry });
  assert.deepEqual(looped.messages[1].content.map((x) => x.type), ['thinking', 'tool_use']);
  assert.equal(JSON.stringify(looped.messages[1].content[1].input), '{"z":1,"a":2}', 'tool input key order is kept as sent');
  assert.deepEqual(looped.messages[2].content[0].cache_control, { type: 'ephemeral' }, 'the rolling breakpoint moves to the newest tool_result');
  assert.equal(loopMessages[1].content.length, 1);
});

test('intros: prompt for the fast model, parsing, cleaning, brief seed, fallback', () => {
  const row = introText.introRow(thread, me);
  assert.equal(row.who, 'Sarah');
  assert.equal(row.lastMessageId, 'm1');
  assert.equal(row.excerpt, 'Can we meet?', 'quoted text is not sent to the model');
  const withDraft = { ...thread, messages: [...thread.messages, { ...thread.messages[0], id: 'd', labels: ['DRAFT'], from: { email: me } }] };
  assert.equal(introText.lastMessageIdOf(withDraft), 'm1', 'an unsent draft is not the latest message');
  const mine = introText.introRow({ ...thread, messages: [{ ...thread.messages[0], from: { name: 'Greg', email: me }, to: [{ name: 'Sarah', email: 'sarah@corp.com' }] }] }, me);
  assert.equal(mine.fromUser, true);
  const rows = ['a', 'b', 'c', 'd'].map((id) => ({ ...row, threadId: id }));
  const prompt = introText.buildIntroPrompt(rows);
  assert.match(prompt.system, /at most 22 words/);
  assert.match(prompt.system, /No questions/);
  assert.equal(prompt.user.split('\n\n---\n\n').length, 3, 'one call covers at most three threads');
  assert.match(prompt.user, /Thread a\nFrom: Sarah <sarah@corp\.com>\nSubject: Budget review/);
  const parsed = introText.parseIntros({ intros: [
    { thread_id: 't1', line: '"From Sarah: wants to meet about the budget. Want me to read it?"' },
    { thread_id: 'unknown', line: 'x' }, { thread_id: 't1', line: 'duplicate' }, 'junk',
  ] }, [row]);
  assert.deepEqual([...parsed], [['t1', 'From Sarah: wants to meet about the budget.']]);
  assert.equal(introText.cleanIntro('Asks if you can meet', row), 'From Sarah: asks if you can meet.');
  assert.equal(introText.cleanIntro('Want me to read it?', row), null);
  const long = introText.cleanIntro(`From Sarah: ${'word '.repeat(40)}`, row);
  assert.equal(long.split(' ').length, 22);
  assert.ok(long.endsWith('.'));
  assert.equal(introText.cleanIntro('Wants a reply', mine), 'Your message to Sarah: wants a reply.');
  assert.equal(introText.fallbackIntro(row), 'From Sarah: Budget review.');
  assert.equal(introText.introFromBrief({ reason: 'Asks to meet about the budget', receivedAt: row.lastMessageAt }, row), 'From Sarah: Asks to meet about the budget.');
  assert.equal(introText.introFromBrief({ reason: 'Old news', receivedAt: row.lastMessageAt - 5 * MIN }, row), null, 'a newer message makes the brief reason stale');
  assert.equal(introText.parseIntros(null, [row]).size, 0);
});

test('read-aloud parts: paragraphs from the source, quotes stripped, attachments announced, drafts skipped', () => {
  const msg = { ...thread.messages[0], body: 'Hi Greg,\n\nCan we meet\non Thursday?\n\nThanks,\nSarah\n\nOn Mon, Bob wrote:\n> old stuff' };
  assert.deepEqual(readAloud.messageParts(msg), ['Hi Greg,', 'Can we meet on Thursday?', 'Thanks, Sarah', 'Attachment: budget.xlsx.']);
  const longParagraph = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const parts = readAloud.messageParts({ body: longParagraph });
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 700), 'an over-long paragraph is split at sentence ends');
  assert.equal(parts.join(' '), longParagraph, 'nothing is lost or re-worded');
  const m2 = { ...thread.messages[0], id: 'm2' };
  const withDraft = { ...thread, messages: [thread.messages[0], m2, { ...thread.messages[0], id: 'd', labels: ['DRAFT'] }] };
  assert.deepEqual(readAloud.pickMessages(withDraft, 'latest').map((x) => x.id), ['m2']);
  assert.deepEqual(readAloud.pickMessages(withDraft, 'all').map((x) => x.id), ['m1', 'm2']);
  assert.deepEqual(readAloud.pickMessages(withDraft, 'first').map((x) => x.id), ['m1']);
  assert.deepEqual(readAloud.pickMessages(withDraft, 'latest', 'm1').map((x) => x.id), ['m1']);
  assert.deepEqual(readAloud.pickMessages(withDraft, 'latest', 'd'), []);
  const draft = { type: 'reply', to: ['sarah@corp.com', 'new@else.com'], cc: ['cara@corp.com'], subject: 'Re: Budget review', body: 'Sure.\n\nThursday works.', attachments: [{ filename: 'plan.pdf', mimeType: 'application/pdf', size: 1 }] };
  assert.deepEqual(readAloud.draftParts(draft, thread), ['To Sarah and new, copying Cara.', 'Sure.', 'Thursday works.', 'Attachment: plan.pdf.']);
  assert.equal(readAloud.draftParts({ ...draft, type: 'new', cc: undefined, attachments: undefined }, null)[0], 'To sarah and new. Subject: Re: Budget review.');
});

test('recall_session ranking: term coverage over receipts and transcript chunks, optional thread filter', () => {
  const docs = [
    { at: 1, threadId: 't1', source: 'receipt', text: 'Thread t1 — Sam Lee: "Lunch on Friday"\n- 10:42 AM Queued send to sam@x.com\n  Exact text: "Friday works, see you at noon."' },
    { at: 2, threadId: 't2', source: 'transcript', text: 'User: archive it\nAssistant → archive_email({})\nResult: Archived \'Invoice 221\' from Acme.' },
    { at: 3, threadId: 't3', source: 'transcript', text: 'User: who is Dana?\nAssistant: Dana runs finance.' },
  ];
  assert.deepEqual(recall.queryTerms('What did I say to Sam about lunch earlier?'), ['sam', 'lunch']);
  const hits = recall.rankRecall('what did I say to Sam about lunch', docs);
  assert.equal(hits[0].threadId, 't1');
  assert.match(hits[0].snippet, /Friday works, see you at noon/);
  assert.equal(recall.rankRecall('what did we do with the invoice email', docs)[0].threadId, 't2');
  assert.deepEqual(recall.rankRecall('lunch', docs, 't2'), []);
  assert.deepEqual(recall.rankRecall('the of and', docs), []);
  assert.ok(recall.rankRecall('sam invoice dana', docs).length === 3);
  const chunks = sessionLog.logChunksFor({ threadId: 't9', at: 7, receipt: null, logText: Array.from({ length: 300 }, (_, i) => `User: line ${i} of the transcript`).join('\n') });
  assert.ok(chunks.length > 1 && chunks.every((c) => c.text.length <= 4000 && c.threadId === 't9' && c.at === 7));
  assert.deepEqual(chunks.map((c) => c.seq), chunks.map((_, i) => i));
  assert.deepEqual(sessionLog.logChunksFor({ at: 7, receipt: null, logText: '' }), []);
});

test('speech grants: provider order, preference, exclusion; keyterm limits; validated voices', () => {
  const both = { deepgram: true, elevenlabs: true };
  assert.deepEqual(grants.planProviders(STT_PROVIDER_ORDER, both, 'auto'), ['deepgram-flux', 'elevenlabs-scribe', 'webspeech']);
  assert.deepEqual(grants.planProviders(TTS_PROVIDER_ORDER, both, undefined), ['elevenlabs', 'deepgram-aura', 'webspeech']);
  assert.deepEqual(grants.planProviders(STT_PROVIDER_ORDER, both, 'elevenlabs-scribe'), ['elevenlabs-scribe', 'deepgram-flux', 'webspeech']);
  assert.deepEqual(grants.planProviders(TTS_PROVIDER_ORDER, both, 'auto', ['elevenlabs']), ['deepgram-aura', 'webspeech']);
  assert.deepEqual(grants.planProviders(TTS_PROVIDER_ORDER, { deepgram: false, elevenlabs: false }, 'elevenlabs'), ['webspeech']);
  assert.deepEqual(grants.availableProviders(STT_PROVIDER_ORDER, { deepgram: false, elevenlabs: true }), ['elevenlabs-scribe', 'webspeech']);
  const terms = grants.buildKeyterms(['Sarah Chen', 'sarah chen', 'Parth Nikumbh', 'Klarna Support Team', "Mary-Jane O'Neil", 'Al X', 'Bartholomew-Fitzgerald-Montgomery', '12345 Corp']);
  assert.deepEqual(terms, ['FloMail', 'Sarah', 'Chen', 'Parth', 'Nikumbh', 'Klarna', 'Mary-Jane', "O'Neil", 'Corp']);
  const flood = grants.buildKeyterms(Array.from({ length: 200 }, (_, i) => `Person${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))} Surname`));
  assert.equal(flood.length, 50);
  assert.ok(flood.every((t) => t.length <= 20));
  assert.equal(new Set(flood.map((t) => t.toLowerCase())).size, 50);
  const meta = (name) => ({ messages: [{ from: { name, email: 'a@b.c' }, to: [{ name: 'Greg Kestin', email: me }], cc: [] }] });
  assert.deepEqual(grants.keytermNames(meta('Sarah Chen'), [meta('Bob Stone'), null]), ['Sarah Chen', 'Greg Kestin', 'Bob Stone']);
  assert.equal(grants.elevenLabsVoiceId('21m00Tcm4TlvDq8ikWAM'), '21m00Tcm4TlvDq8ikWAM');
  assert.equal(grants.elevenLabsVoiceId('../../evil'), '21m00Tcm4TlvDq8ikWAM');
  assert.equal(grants.auraModel('aura-2-luna-en'), 'aura-2-luna-en');
  assert.equal(grants.auraModel('aura-2-luna-en&x=1'), 'aura-2-thalia-en');
  const parsed = grants.parseTokenRequest({ want: ['tts', 'bogus'], prefer: { tts: 'deepgram-aura', stt: 'nope', ttsSpeed: 1.1 }, exclude: { stt: ['deepgram-flux', 'x'] }, threadId: 'abc/../x' }, 'voice:1');
  assert.deepEqual(parsed.want, ['tts']);
  assert.deepEqual(parsed.prefer, { stt: 'auto', tts: 'deepgram-aura', ttsVoice: undefined, ttsSpeed: 1.1 });
  assert.deepEqual(parsed.exclude, { stt: ['deepgram-flux'], tts: [] });
  assert.equal(parsed.threadId, undefined);
  assert.deepEqual(grants.parseTokenRequest({}, 'voice:1').want, ['stt', 'tts']);
  assert.equal(deepgramTranscript({ results: { channels: [{ alternatives: [{ transcript: ' archive it ' }] }] } }), 'archive it');
  assert.throws(() => deepgramTranscript({ results: {} }));
});

test('turn metrics ring buffer: client timings join their turn; cache-hit ratio', () => {
  const rec = (turnId, path, extra = {}) => ({ at: 1, sessionId: 'voice:x', mode: 'voice', server: { turnId, path, totalMs: 10, ...extra } });
  const client = { turnId: 'a', sttProvider: 'deepgram-flux', ttsProvider: 'elevenlabs', firstAudioMs: 900 };
  const out = diagnostics.appendTurnRecord([rec('a', 'model'), rec('b', 'reflex')], rec('c', 'model'), client);
  assert.deepEqual(out.map((r) => r.server.turnId), ['a', 'b', 'c']);
  assert.deepEqual(out[0].client, client);
  assert.equal(out[1].client, undefined);
  const full = Array.from({ length: 60 }, (_, i) => rec(`t${i}`, 'model'));
  assert.equal(diagnostics.appendTurnRecord(full, rec('new', 'model')).length, 50);
  const turns = [rec('a', 'model', { modelCalls: 1, inputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 100, outputTokens: 20 }), rec('b', 'reflex'), rec('c', 'model', { modelCalls: 2, inputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 30 })];
  assert.deepEqual(diagnostics.summarizeCache(turns), { modelTurns: 2, inputTokens: 300, cacheReadTokens: 1600, cacheWriteTokens: 100, outputTokens: 50, hitRatio: 0.8 });
  assert.equal(diagnostics.summarizeCache([rec('b', 'reflex')]).hitRatio, null);
});

// ---- the real loop, end to end ---------------------------------------------

delete process.env.ANTHROPIC_API_KEY; // intro generation must fall back, never reach the network
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');
const gmail = { threads: new Map(), drafts: [], calls: [] };
function rawMessage(id, threadId, { from, to = `Greg <${me}>`, subject, body, labels = ['INBOX'] }) {
  const headers = [['From', from], ['To', to], ['Subject', subject], ['Date', new Date(T0).toUTCString()], ['Message-ID', `<${id}@mail>`]].map(([name, value]) => ({ name, value }));
  return { id, threadId, labelIds: labels, snippet: body.slice(0, 60), internalDate: String(T0), payload: { mimeType: 'text/plain', headers, body: { data: b64url(body) } } };
}
function addThread(id, from, subject, body, extra = []) {
  gmail.threads.set(id, { id, messages: [rawMessage(`${id}-m1`, id, { from, subject, body }), ...extra] });
}
const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = init.method || 'GET';
  gmail.calls.push({ url: u, method });
  let m;
  if ((m = u.match(/\/threads\/([^/?]+)\?format=full/))) return gmail.threads.has(m[1]) ? json(gmail.threads.get(m[1])) : new Response('not found', { status: 404, statusText: 'Not Found' });
  if ((m = u.match(/\/threads\/([^/?]+)\/modify$/))) {
    const change = JSON.parse(init.body);
    for (const msg of gmail.threads.get(m[1]).messages) msg.labelIds = [...msg.labelIds.filter((l) => !(change.removeLabelIds || []).includes(l)), ...(change.addLabelIds || [])];
    return json({});
  }
  if (/\/drafts\?maxResults/.test(u)) return json({ drafts: gmail.drafts.map((d) => ({ id: d.id, message: { id: d.message.id, threadId: d.message.threadId } })) });
  if ((m = u.match(/\/drafts\/([^/?]+)\?format=full/))) return json(gmail.drafts.find((d) => d.id === m[1]));
  return new Response(`unexpected ${method} ${u}`, { status: 500 });
};
const modifyCalls = () => gmail.calls.filter((c) => /\/modify$/.test(c.url)).length;
addThread('t1', 'Sarah Chen <sarah@corp.com>', 'Budget review', 'Hi Greg,\n\nCan we meet on Thursday about the budget?\n\nOn Mon, Bob wrote:\n> old stuff');
addThread('t2', 'Bob Stone <bob@corp.com>', 'Lunch on Friday', 'Are you free for lunch on Friday?');
addThread('t3', 'Carol Diaz <carol@legal.com>', 'Contract', 'The contract is ready to sign.');
addThread('t4', 'Dana Wu <dana@corp.com>', 'Quarterly numbers', 'Hello Greg,\n\nThe numbers are in. Revenue is up.\n\n-- \nDana Wu\nFinance');

/** A model that answers from a script and records the exact request each call would send. */
function scripted(steps) {
  const calls = [];
  const provider = {
    name: 'scripted',
    async step(params) {
      calls.push(JSON.parse(JSON.stringify(request.buildModelRequest({ system: params.system, tools: toAnthropicTools(params.tools), receipts: params.receipts, messages: params.messages, carry: params.carry }))));
      const next = steps.shift();
      if (!next) throw new Error('the model was called but the script is over');
      if (next.text) params.onText(next.text);
      return { text: next.text || '', toolCalls: next.toolCalls || [], stopReason: 'end_turn', usage: { inputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 0, outputTokens: 5 }, firstTokenMs: 1, carried: [] };
    },
  };
  return { calls, provider };
}
async function turn(params, steps = []) {
  const sink = new CollectSink();
  const model = scripted(steps);
  const result = await runTurn({ uid: 'u1', userEmail: me, userName: 'Greg', mode: 'voice', sessionId: 'voice:test', tz: 'America/New_York', sink, provider: model.provider, ...params });
  assert.equal(steps.length, 0, 'every scripted model step must have been used');
  return { events: sink.events, types: sink.events.map((e) => e.type), calls: model.calls, result, of: (type) => sink.events.filter((e) => e.type === type) };
}
const plain = (messages) => JSON.stringify(request.withoutCacheControl(messages));
const texts = (message) => message.content.filter((b) => b.type === 'text').map((b) => b.text);
const warn = console.warn;
console.warn = () => undefined; // contact/intro helpers warn when their (absent) backends are unreachable

let first;
await testAsync('loop · model reply: events, request layout, one THREAD OPENED block, state leads the utterance', async () => {
  const t = await turn({ userText: 'What is this about?', focusPatch: { folder: 'inbox', threadId: 't1', queue: ['t1', 't2', 't3'], index: 0, queueSource: 'folder' } }, [{ text: 'Sarah wants to meet about the budget.' }]);
  assert.deepEqual(t.types, ['assistant_text', 'assistant_text', 'turn_metrics', 'turn_done']);
  assert.deepEqual(t.events[1], { type: 'assistant_text', text: 'Sarah wants to meet about the budget.', final: true });
  const metrics = t.of('turn_metrics')[0].metrics;
  assert.equal(metrics.path, 'model');
  assert.equal(metrics.modelCalls, 1);
  assert.equal(metrics.modelId, models.VOICE_DEFAULT_MODEL_ID);
  assert.equal(metrics.cacheReadTokens, 90);
  assert.ok(metrics.loadMs >= 0 && metrics.firstTokenMs >= 0 && metrics.totalMs >= metrics.loadMs);
  const req = t.calls[0];
  assert.equal(req.system.length, 1);
  assert.deepEqual(req.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(req.tools.filter((x) => x.cache_control).map((x) => x.name), [req.tools[req.tools.length - 1].name]);
  for (const name of ['read_email_aloud', 'read_draft_aloud', 'recall_session', 'archive_email', 'get_inbox_brief']) assert.ok(req.tools.some((x) => x.name === name), name);
  assert.equal(req.messages.length, 1);
  const blocks = texts(req.messages[0]);
  assert.equal(blocks.length, 4);
  assert.match(blocks[0], /^SESSION RECEIPTS/);
  assert.match(blocks[1], /^THREAD OPENED — this email is now on screen \(email 1 of 3 in the Inbox list\)/);
  assert.match(blocks[1], /Can we meet on Thursday about the budget\?/);
  assert.match(blocks[2], /^<state>\nNow: [^\n]+\(timezone America\/New_York\)\.\nOn screen: thread t1, email 1 of 3 in the Inbox list — in the inbox, not starred\.\nNo draft on screen\.\n<\/state>$/);
  assert.equal(blocks[3], 'What is this about?');
  assert.deepEqual(req.messages[0].content[3].cache_control, { type: 'ephemeral' });
  assert.equal(request.countBreakpoints(req), 3);
  assert.doesNotMatch(req.system[0].text, /Budget review|<state>\nNow/);
  first = req;
});

await testAsync('loop · next turn: the previous request is a byte-identical prefix (what was sent is what is stored)', async () => {
  const t = await turn({ userText: 'And who is Sarah?' }, [{ text: 'She sent it this morning.' }]);
  const req = t.calls[0];
  assert.equal(req.system[0].text, first.system[0].text);
  assert.equal(JSON.stringify(req.tools), JSON.stringify(first.tools));
  assert.deepEqual(req.messages.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.equal(plain(req.messages.slice(0, first.messages.length)), plain(first.messages));
  assert.deepEqual(texts(req.messages[1]), ['Sarah wants to meet about the budget.']);
  assert.equal(texts(req.messages[2]).length, 2, 'state block + utterance; the thread block is not repeated');
  assert.equal(texts(req.messages[2])[1], 'And who is Sarah?');
  assert.equal(req.messages.flatMap((x) => x.content).filter((b) => b.text?.startsWith('THREAD OPENED')).length, 1);
  assert.equal(request.countBreakpoints(req), 3);
  first = req;
});

await testAsync('loop · mid-turn focus change: the next thread is appended after the tool_result, system untouched', async () => {
  const t = await turn({ userText: 'Archive it and tell me what is next' }, [
    { toolCalls: [{ id: 'toolu_a1', name: 'archive_email', args: {} }] },
    { text: 'Archived the budget email. Next, Bob asks about lunch on Friday.' },
  ]);
  assert.equal(t.calls.length, 2);
  const [one, two] = t.calls;
  assert.equal(plain(one.messages.slice(0, first.messages.length)), plain(first.messages));
  assert.equal(two.system[0].text, one.system[0].text);
  assert.equal(plain(two.messages.slice(0, one.messages.length)), plain(one.messages));
  const answer = two.messages[two.messages.length - 1];
  assert.equal(answer.role, 'user');
  assert.equal(answer.content[0].type, 'tool_result');
  assert.equal(answer.content[0].tool_use_id, 'toolu_a1');
  assert.match(answer.content[0].content, /^Archived 'Budget review' from Sarah Chen\. Undoable for five seconds\. Now viewing 'Lunch on Friday' from Bob Stone/);
  assert.match(answer.content[1].text, /^THREAD OPENED — this email is now on screen \(email 1 of 2 in the Inbox list\)/);
  assert.match(answer.content[1].text, /Are you free for lunch on Friday\?/);
  assert.deepEqual(answer.content[1].cache_control, { type: 'ephemeral' });
  assert.equal(request.countBreakpoints(two), 3);
  const order = ['tool_started', 'action', 'focus', 'navigate', 'tool_finished', 'turn_metrics', 'turn_done'].map((type) => t.types.indexOf(type));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order.every((i) => i >= 0));
  assert.ok(t.types.lastIndexOf('assistant_text') > t.types.indexOf('tool_finished'));
  assert.deepEqual(t.of('navigate')[0].target, { kind: 'thread', threadId: 't2' });
  assert.equal(t.of('turn_metrics')[0].metrics.modelCalls, 2);
  assert.equal(modifyCalls(), 1);
  const session = await getSession('u1', 'voice:test');
  assert.equal(session.focus.threadId, 't2');
  assert.equal(session.segment.threadId, 't1', 'nothing is compacted mid-turn');
  assert.equal(session.segment.next.threadId, 't2');
  assert.equal(session.receipts.length, 0);
});

await testAsync('loop · compaction at the next turn start: receipt + log chunk, intro carried into the new segment, 4 breakpoints', async () => {
  const t = await turn({ userText: 'Okay.' }, [{ text: 'Say the word.' }]);
  const session = await getSession('u1', 'voice:test');
  assert.equal(session.receipts.length, 1);
  assert.equal(session.receipts[0].threadId, 't1');
  assert.match(session.receipts[0].text, /^Thread t1 — Sarah Chen <sarah@corp\.com>: "Budget review" — on screen \d+:\d+ [AP]M–\d+:\d+ [AP]M\n- \d+:\d+ [AP]M Archived 'Budget review' from Sarah Chen$/);
  const log = [...store.entries()].filter(([k]) => k.startsWith('users/u1/agentSessions/voice:test/log/')).map(([, v]) => v);
  assert.equal(log.length, 1);
  assert.equal(log[0].threadId, 't1');
  assert.match(log[0].text, /^\[email opened on screen\]\nUser: What is this about\?\nAssistant: Sarah wants to meet about the budget\./);
  assert.match(log[0].text, /Assistant → archive_email\(\{\}\)\nResult: Archived 'Budget review'/);
  assert.doesNotMatch(log[0].text, /<state>|Can we meet on Thursday|Assistant: Archived the budget email/);
  assert.equal(session.segment.threadId, 't2');
  assert.equal(session.segment.next, undefined);
  const req = t.calls[0];
  assert.deepEqual(req.messages.map((x) => x.role), ['user', 'assistant', 'user']);
  const lead = req.messages[0].content;
  assert.match(lead[0].text, /^SESSION RECEIPTS/);
  assert.equal(lead[1].text, session.receipts[0].text);
  assert.deepEqual(lead[1].cache_control, { type: 'ephemeral' }, 'breakpoint on the last receipt');
  assert.match(lead[2].text, /^THREAD OPENED[\s\S]*Lunch on Friday/);
  assert.equal(lead[3].text, '[This email came on screen after the previous action.]');
  assert.deepEqual(texts(req.messages[1]), ['Archived the budget email. Next, Bob asks about lunch on Friday.']);
  assert.equal(texts(req.messages[2])[1], 'Okay.');
  assert.equal(request.countBreakpoints(req), 4);
  assert.equal(req.system[0].text, first.system[0].text, 'the stable prefix survives a thread change');
  first = req;
});

await testAsync('loop · model + tool with a canned continuation: ONE model call, speak{canned} = confirmation + cached intro', async () => {
  store.set('users/u1/threadIntros/t3', { lastMessageId: 't3-m1', intro: 'From Carol: the contract is ready to sign.', at: Date.now() });
  const t = await turn({ userText: 'This one can go to the archive too' }, [{ toolCalls: [{ id: 'toolu_a2', name: 'archive_email', args: {} }] }]);
  assert.equal(t.calls.length, 1);
  assert.equal(plain(t.calls[0].messages.slice(0, first.messages.length)), plain(first.messages));
  assert.deepEqual(t.types, ['tool_started', 'action', 'focus', 'navigate', 'tool_finished', 'speak', 'turn_metrics', 'turn_done']);
  const canned = "Archived — 'Lunch on Friday' from Bob Stone. From Carol: the contract is ready to sign.";
  assert.deepEqual(t.of('speak')[0], { type: 'speak', text: canned, kind: 'canned' });
  assert.equal(t.result.spokenText, canned);
  assert.equal(t.of('turn_metrics')[0].metrics.modelCalls, 1);
  const session = await getSession('u1', 'voice:test');
  const tail = session.segment.messages.slice(-2);
  assert.equal(tail[0].content[0].type, 'tool_result');
  assert.equal(tail[0].content.length, 1, 'the turn ended: no thread block is appended for a model call that never happens');
  assert.deepEqual(tail[1], { role: 'assistant', content: [{ type: 'text', text: canned }] });
  assert.equal(session.segment.next.threadId, 't3');
});

await testAsync('loop · reflex: no model call, same tool + events + history; end of the queue is said', async () => {
  const t = await turn({ userText: 'Archive it.', voice: { turnId: 'turn-6' } });
  assert.equal(t.calls.length, 0);
  assert.deepEqual(t.types, ['tool_started', 'action', 'focus', 'navigate', 'tool_finished', 'speak', 'turn_metrics', 'turn_done']);
  assert.deepEqual(t.of('tool_started')[0], { type: 'tool_started', name: 'archive_email', label: 'Archiving…' });
  assert.deepEqual(t.of('navigate')[0].target, { kind: 'inbox', folder: 'inbox' });
  assert.equal(t.of('speak')[0].text, "Archived — 'Contract' from Carol Diaz. That was the last one.");
  assert.deepEqual(t.of('turn_metrics')[0].metrics.path, 'reflex');
  assert.equal(t.of('turn_metrics')[0].metrics.turnId, 'turn-6');
  assert.equal(t.of('turn_metrics')[0].metrics.modelCalls, undefined);
  assert.equal(modifyCalls(), 3);
  const session = await getSession('u1', 'voice:test');
  assert.equal(session.receipts.length, 2, 'the Bob thread was folded when this turn started');
  const m = session.segment.messages;
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  assert.match(m[0].content[0].text, /^THREAD OPENED[\s\S]*The contract is ready to sign/);
  assert.match(m[1].content[0].text, /^Archived — 'Lunch on Friday'/, 'the intro spoken last turn opens the new segment');
  assert.match(m[2].content[0].text, /^<state>/);
  assert.equal(m[2].content[1].text, 'Archive it.');
  assert.equal(m[3].content[0].type, 'tool_use');
  assert.match(m[3].content[0].id, /^toolu_reflex_[a-z0-9]+$/);
  assert.equal(m[3].content[0].name, 'archive_email');
  assert.equal(m[4].content[0].tool_use_id, m[3].content[0].id);
  assert.deepEqual(m[5].content, [{ type: 'text', text: "Archived — 'Contract' from Carol Diaz. That was the last one." }]);
  assert.equal(session.ledger.filter((e) => e.kind === 'archive').length, 3);
  assert.equal(session.lastAction.kind, 'archive');
});

await testAsync('loop · idempotent archive: a repeated command says "Already archived (time)." and changes nothing', async () => {
  const t = await turn({ userText: 'archive it', focusPatch: { threadId: 't3', queue: ['t3'], index: 0 }, voice: { turnId: 'turn-7' } });
  assert.equal(t.calls.length, 0);
  assert.equal(modifyCalls(), 3, 'Gmail was not called again');
  assert.deepEqual(t.types, ['tool_started', 'tool_finished', 'speak', 'turn_metrics', 'turn_done']);
  assert.equal(t.of('tool_finished')[0].ok, true, 'not an error');
  assert.match(t.of('speak')[0].text, /^Already archived \(\d+:\d+ [AP]M\)\.$/);
});

await testAsync('loop · barge-in: interrupted reply is cut to what was heard; reflex off sends the command to the model; client metrics stored', async () => {
  const client = { turnId: 'turn-7', sttProvider: 'deepgram-flux', ttsProvider: 'elevenlabs', firstAudioMs: 900, bogus: 'x' };
  const voice = parseVoiceExtras({ interrupted: { spokenText: 'Already' }, reflex: false, turnId: 'turn-8', client, junk: 1 }); // as the route parses it
  assert.deepEqual(Object.keys(voice).sort(), ['client', 'interrupted', 'reflex', 'turnId']);
  assert.equal(parseVoiceExtras({ client: { turnId: 'x' }, turnId: 'bad id!' }).client, undefined, 'malformed client metrics are dropped');
  assert.deepEqual([parseTurnEvent('open'), parseTurnEvent('focus_changed'), parseTurnEvent('close')], ['open', 'focus_changed', undefined]);
  const t = await turn({ userText: 'archive it', voice }, [{ text: 'It is already archived.' }]);
  assert.equal(t.calls.length, 1, '"Instant commands" off: even an exact command goes to the model');
  const messages = t.calls[0].messages;
  assert.deepEqual(texts(messages[messages.length - 2]), ['Already [interrupted]']);
  const state = texts(messages[messages.length - 1])[0];
  assert.match(state, /The user cut your previous reply off; they heard only the part before "\[interrupted\]"\./);
  assert.match(state, /thread t3[^\n]*— not in the inbox, not starred/);
  const turns = store.get('users/u1/diagnostics/turns').entries;
  assert.deepEqual(turns.find((r) => r.server.turnId === 'turn-7').client, { turnId: 'turn-7', sttProvider: 'deepgram-flux', ttsProvider: 'elevenlabs', firstAudioMs: 900 });
  assert.equal(turns[turns.length - 1].server.turnId, 'turn-8');
  assert.equal(turns[turns.length - 1].utterance, 'archive it');
  assert.deepEqual(turns.map((r) => r.server.path).slice(-3), ['reflex', 'reflex', 'model']);
});

await testAsync('loop · read_email_aloud: one speak{email} per paragraph from the source, turn ends, interruption is noted', async () => {
  const t = await turn({ userText: 'Read it to me.', focusPatch: { threadId: 't4', queue: ['t4'], index: 0 } });
  assert.equal(t.calls.length, 0);
  assert.deepEqual(t.types, ['tool_started', 'speak', 'speak', 'tool_finished', 'turn_metrics', 'turn_done']);
  assert.deepEqual(t.of('speak'), [
    { type: 'speak', text: 'Hello Greg,', kind: 'email', ref: { threadId: 't4', messageId: 't4-m1', part: 0, parts: 2 }, label: "Reading Dana Wu's message" },
    { type: 'speak', text: 'The numbers are in. Revenue is up.', kind: 'email', ref: { threadId: 't4', messageId: 't4-m1', part: 1, parts: 2 } },
  ]);
  const session = await getSession('u1', 'voice:test');
  const last = session.segment.messages[session.segment.messages.length - 1];
  assert.deepEqual(last, { role: 'user', content: [{ type: 'tool_result', tool_use_id: last.content[0].tool_use_id, content: 'Reading 9 words aloud (the latest message, word for word from the source); the user can interrupt.' }] });
  assert.ok(session.ledger.some((e) => e.kind === 'read' && /aloud \(9 words\)/.test(e.label)));
  const next = await turn({ userText: 'What does she mean by up?', voice: { interrupted: { spokenText: 'Hello Greg, The numbers' } } }, [{ text: 'Revenue grew.' }]);
  const tail = next.calls[0].messages[next.calls[0].messages.length - 1];
  assert.deepEqual(tail.content.map((b) => b.type), ['tool_result', 'text', 'text'], 'the new words share the message that answers the tool call');
  assert.match(tail.content[1].text, /The user interrupted the read-aloud before it finished\./);
});

await testAsync('loop · open / focus_changed: canned greeting or intro, no model, nothing introduced twice', async () => {
  const ev = { sessionId: 'voice:events' };
  const open = await turn({ ...ev, event: 'open' });
  assert.deepEqual(open.types, ['speak', 'turn_metrics', 'turn_done']);
  assert.deepEqual(open.of('speak')[0], { type: 'speak', text: 'Ready when you are.', kind: 'canned' });
  assert.equal(open.of('turn_metrics')[0].metrics.path, 'canned');
  addThread('t5', 'Eve Park <eve@corp.com>', 'Re: Offsite agenda', 'Draft agenda attached, comments welcome.');
  const moved = await turn({ ...ev, event: 'focus_changed', focusPatch: { folder: 'inbox', threadId: 't5', queue: ['t5', 't2'], index: 0, queueSource: 'folder' } });
  assert.deepEqual(moved.types, ['speak', 'turn_metrics', 'turn_done']);
  assert.deepEqual(moved.of('speak')[0], { type: 'speak', text: 'From Eve Park: Offsite agenda.', kind: 'intro', ref: { threadId: 't5' } });
  assert.equal(moved.calls.length, 0);
  const session = await getSession('u1', 'voice:events');
  assert.deepEqual(session.segment.messages.map((x) => x.role), ['user', 'assistant']);
  assert.match(session.segment.messages[0].content[0].text, /^THREAD OPENED[\s\S]*Draft agenda attached/);
  assert.equal(session.segment.messages[0].content[1].text, '[The user opened this email on screen.]');
  assert.deepEqual(session.segment.messages[1].content, [{ type: 'text', text: 'From Eve Park: Offsite agenda.' }]);
  assert.equal(session.receipts.length, 0, 'the list view where nothing was done leaves no receipt …');
  const greetingLog = [...store.entries()].filter(([k]) => k.startsWith('users/u1/agentSessions/voice:events/log/')).map(([, v]) => v.text);
  assert.deepEqual(greetingLog, ['User: [The user opened the voice session.]\nAssistant: Ready when you are.'], '… but its transcript is in the log');
  const again = await turn({ ...ev, event: 'focus_changed' });
  assert.deepEqual(again.types, ['turn_metrics', 'turn_done'], 'already introduced: silence');
  const reopened = await turn({ ...ev, event: 'open' });
  assert.equal(reopened.of('speak')[0].text, 'Ready when you are.');
  // with a fresh inbox brief the greeting on the list view is the brief in one line
  const item = { threadId: 't5', from: 'Eve Park <eve@corp.com>', subject: 'Offsite agenda', reason: 'Wants your comments on the agenda', category: 'needs_you', priority: 90, receivedAt: T0 };
  store.set('users/u1/inboxBrief/current', { brief: { generatedAt: Date.now(), counts: { needs_you: 1, fyi: 0, noise: 0 }, items: [item] } });
  const brief = await turn({ sessionId: 'voice:brief', event: 'open' });
  assert.match(brief.of('speak')[0].text, /^1 needs you: Eve about Offsite agenda\./);
  // prefetch path: the brief's reason seeds the intro (no model), the thread lands in the warm cache
  const made = await intros.ensureIntros({ uid: 'u1', accessToken: 'x', userEmail: me, threadIds: ['t5', 't5', 'missing'] });
  assert.deepEqual([...made], [['t5', 'From Eve Park: Wants your comments on the agenda.']]);
  assert.equal(store.get('users/u1/threadIntros/t5').lastMessageId, 't5-m1');
  assert.equal(threadCache.takeWarmThread('u1', 't5').id, 't5');
  assert.equal(threadCache.takeWarmThread('u1', 't5'), null, 'a warmed thread is handed out once');
  // a text-mode event is not a thing; text mode gets no voice-only tools and no speak events
  const text = await turn({ mode: 'text', sessionId: 'thread:t5', userText: 'Summarize' }, [{ text: 'Eve shared a draft agenda.' }]);
  assert.ok(!text.calls[0].tools.some((x) => x.name === 'read_email_aloud' || x.name === 'read_draft_aloud'));
  assert.ok(!text.types.includes('speak'));
  assert.equal(text.of('turn_metrics')[0].metrics.modelId, 'claude-sonnet-5-5');
  assert.equal(toolsForMode('voice').length, toolsForMode('text').length + 2);
});

await testAsync('loop · an unsent Gmail draft in the thread is adopted: send_email sends it as Gmail holds it; "yes" after a read-back is a reflex', async () => {
  addThread('t7', 'Sarah Chen <sarah@corp.com>', 'Hello', 'See you Thursday?', [rawMessage('t7-d', 't7', { from: `Greg <${me}>`, to: 'sarah@corp.com', subject: 'Re: Hello', body: 'Thanks, see you then.', labels: ['DRAFT'] })]);
  gmail.drafts = [{ id: 'd7', message: rawMessage('t7-d', 't7', { from: `Greg <${me}>`, to: 'sarah@corp.com', subject: 'Re: Hello', body: 'Thanks, see you then.', labels: ['DRAFT'] }) }];
  const dr = { sessionId: 'voice:drafts' };
  const read = await turn({ ...dr, userText: 'Can you read me what I wrote?', focusPatch: { folder: 'inbox', threadId: 't7', queue: ['t7'], index: 0, queueSource: 'folder' } }, [{ toolCalls: [{ id: 'toolu_r1', name: 'read_draft_aloud', args: {} }] }]);
  assert.deepEqual(read.types, ['tool_started', 'draft', 'notice', 'speak', 'speak', 'tool_finished', 'speak', 'turn_metrics', 'turn_done']);
  assert.equal(read.of('draft')[0].draft.gmailDraftId, 'd7');
  assert.equal(read.of('draft')[0].draft.body, 'Thanks, see you then.');
  assert.deepEqual(read.of('notice')[0], { type: 'notice', text: 'Restored your unsent draft' });
  assert.deepEqual(read.of('speak').map((e) => [e.kind, e.text]), [['draft', 'To Sarah Chen.'], ['draft', 'Thanks, see you then.'], ['canned', 'Send it, or change something?']]);
  assert.deepEqual(read.of('speak')[1].ref, { threadId: 't7', part: 1, parts: 2 });
  assert.match(read.calls[0].messages[0].content[1].text, /\[DRAFT — not sent\]/);
  let session = await getSession('u1', 'voice:drafts');
  assert.equal(session.lastOffer.kind, 'send');
  assert.deepEqual(session.segment.messages[session.segment.messages.length - 1].content, [{ type: 'text', text: 'Send it, or change something?' }]);
  const writesBefore = gmail.calls.filter((c) => c.method !== 'GET').length;
  // a fresh session on the same thread: send_email with no session draft adopts and arms the Gmail draft untouched
  const sent = await turn({ sessionId: 'voice:drafts2', userText: 'Go ahead and send the draft that is sitting there', focusPatch: { folder: 'inbox', threadId: 't7', queue: ['t7'], index: 0, queueSource: 'folder' } }, [
    { toolCalls: [{ id: 'toolu_s1', name: 'send_email', args: { confirm: 'confirmed' } }] },
    { text: 'Sent — say undo within five seconds if you change your mind.' },
  ]);
  assert.equal(sent.of('send_pending')[0].pending.draftId, 'd7');
  assert.deepEqual(sent.of('send_pending')[0].pending.to, ['sarah@corp.com']);
  assert.equal(gmail.calls.filter((c) => c.method !== 'GET').length, writesBefore, 'the adopted draft is not rewritten before the send');
  session = await getSession('u1', 'voice:drafts2');
  assert.equal(session.pendingSend.draftId, 'd7');
  assert.equal(session.ledger.find((e) => e.kind === 'send').detail, 'Thanks, see you then.');
  assert.match(sent.calls[1].messages[sent.calls[1].messages.length - 1].content[0].content, /^Send queued to sarah@corp\.com/);
});

console.warn = warn;
globalThis.fetch = realFetch;

console.log(`\n${passed} checks passed`);
