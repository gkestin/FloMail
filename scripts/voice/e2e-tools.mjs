/**
 * The tools-layer contract fixtures (scripts/voice/fixtures/contract/tools/*.json, the server's C0)
 * are PARTIAL: "types and order exact; given fields must match; others unchecked". The focus E2E
 * replays them to the real client, which needs whole events — this fills in what a fixture leaves
 * out (ids, headers, intros, plans, times) from its own setup, the way the server would, and never
 * changes a field the fixture gives.
 */
import fs from 'node:fs';
import path from 'node:path';

const UNDOABLE = new Set(['archive', 'move_to_inbox', 'star', 'unstar', 'snooze', 'unsnooze', 'batch', 'label', 'unlabel', 'follow_up', 'mark_read', 'mark_unread']);

function person(raw) {
  const m = /^(.*?)\s*<(.+)>$/.exec(raw || '');
  return m ? { name: m[1], email: m[2] } : { email: raw || 'someone@example.com' };
}

function words(text) {
  return (text || '').split(/\s+/).filter(Boolean).length;
}

/** A read plan in full from a partial one (version, words, hash, message fields). */
function fullPlan(plan, fallbackThreadId) {
  const messages = (plan.messages || []).map((m) => ({ images: 0, ...m, words: m.words ?? m.blocks.reduce((n, b) => n + words(b.sentences.join(' ')), 0) }));
  const total = messages.reduce((n, m) => n + m.words, 0);
  return { version: 1, which: 'all', ...plan, threadId: plan.threadId || fallbackThreadId, messages, words: plan.words ?? total, hash: plan.hash ?? `${total}:${(plan.threadId || fallbackThreadId).replace(/[^a-z0-9]/gi, '').slice(-6)}` };
}

export function loadToolsFixture(dir, name) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'tools', `${name}.json`), 'utf8'));
}

/**
 * Whole events for every turn of a tools fixture. Returns `turns` (request + events, for installBrain)
 * and `commits` (the events of a client commit of a pending item, for __mockCommitPending).
 */
export function completeToolsFixture(fx) {
  const setup = fx.setup;
  const now = Date.parse(setup.now);
  const threads = new Map(setup.threads.map((t) => [t.id, t]));
  const intros = setup.intros || {};
  let seq = 0;
  const id = (prefix) => `${prefix}-${(++seq).toString(36)}`;
  let focus = null;
  let resultsId = null;
  let pendingId = null;
  let webId = null;
  const pages = new Map();
  const readingPlans = new Map();
  const started = new Map(); // tool name → callId of the latest run without a finish
  // Read plans first: a page event's plan is the reading event's (the fixture gives it in full there).
  for (const turn of fx.turns) for (const e of turn.events || []) if (e.type === 'reading' && e.plan?.messages) readingPlans.set(e.plan.threadId, e.plan);

  const headerOf = (threadId, given = {}) => {
    const t = threads.get(threadId);
    const from = t ? person(t.from) : { email: 'someone@example.com' };
    const labels = t?.labels || [];
    return {
      threadId,
      from,
      subject: t?.subject || '(no subject)',
      date: t?.date ? Date.parse(t.date) : now - 3_600_000,
      snippet: (t?.body || '').slice(0, 120),
      messageCount: 1,
      unread: labels.includes('UNREAD'),
      starred: labels.includes('STARRED'),
      hasAttachments: false,
      latestMessageId: `${threadId}-m1`,
      inInbox: labels.includes('INBOX'),
      wordCount: words(t?.body),
      ...given,
    };
  };
  const rowOf = (row, i) => {
    const t = threads.get(row.threadId);
    const labels = t?.labels || [];
    const badges = labels.includes('SPAM') ? ['spam'] : labels.includes('TRASH') ? ['trash'] : labels.includes('INBOX') ? ['inbox'] : labels.includes('SENT') ? ['sent'] : ['archived'];
    const subject = t?.subject || row.label || '(no subject)';
    return {
      ref: `r${i + 1}`,
      threadId: row.threadId,
      messageId: `${row.threadId}-m1`,
      from: t ? person(t.from) : { name: 'Registrar', email: 'registrar@college.edu' },
      date: t?.date ? Date.parse(t.date) : now - (i + 1) * 86_400_000,
      subject,
      label: subject.replace(/^(re|fwd?):\s*/i, '').replace(/^\[[^\]]+\]\s*/, '').split(/\s+/).slice(0, 5).join(' '),
      snippet: (t?.body || '').replace(/\s+/g, ' ').slice(0, 90),
      messageCount: 1,
      unread: labels.includes('UNREAD'),
      hasAttachments: false,
      badges,
      ...row,
    };
  };

  const turns = [];
  const commits = [];
  for (const turn of fx.turns) {
    const events = [];
    let turnWeb = null;
    for (const raw of turn.events || []) {
      const e = JSON.parse(JSON.stringify(raw));
      switch (e.type) {
        case 'item':
          e.header = headerOf(e.header.threadId, e.header);
          break;
        case 'speak':
          if (e.text === undefined) {
            const tid = e.ref?.threadId;
            e.text = e.kind === 'intro' ? intros[tid] || `From ${headerOf(tid).from.name || 'them'} — ${headerOf(tid).subject}.` : e.kind === 'ack' ? '' : 'Okay.';
          }
          break;
        case 'assistant_text':
          if (e.text === undefined) e.text = 'Here’s a reply saying Thursday at two works.';
          if (turnWeb && e.webId === undefined) e.webId = turnWeb;
          break;
        case 'tool_started':
          e.label = e.label || 'Working…';
          e.callId = e.callId || id('call');
          started.set(e.name, e.callId);
          break;
        case 'tool_status':
          break;
        case 'tool_finished':
          e.label = e.label || 'Working…';
          if (!e.callId && started.has(e.name)) e.callId = started.get(e.name);
          started.delete(e.name);
          break;
        case 'results': {
          resultsId = id('res');
          const r = e.results;
          e.results = { id: resultsId, query: {}, hasMore: false, confident: false, at: now, ...r, rows: (r.rows || []).map(rowOf), total: r.total ?? (r.rows || []).length };
          resultsId = e.results.id; // the fixture's own id when it gives one
          break;
        }
        case 'results_closed':
          e.id = e.id || resultsId;
          break;
        case 'web_results':
          webId = id('web');
          turnWeb = webId;
          e.id = e.id || webId;
          webId = e.id;
          turnWeb = e.id;
          break;
        case 'page': {
          const plan = fullPlan(readingPlans.get(e.page.plan?.threadId) || { ...e.page.plan, messages: [] }, `page:${e.page.ref}`);
          e.page = { ...e.page, plan };
          pages.set(e.page.ref, e.page);
          break;
        }
        case 'reading':
          e.plan = fullPlan(e.plan, e.plan.threadId);
          if (!e.startAt) e.startAt = { message: 0, block: 0, sentence: 0 };
          break;
        case 'focus': {
          if (!raw.focus) {
            // A bare focus (an undo that did not move it): the focus unchanged.
            e.focus = focus;
            break;
          }
          // A partial focus is the previous one with these fields changed (the server always sends it whole);
          // one with its own queue is whole.
          const base = focus || { folder: 'inbox', queue: [], index: -1, queueSource: 'voice', handled: [] };
          const f = e.focus.queue ? { folder: 'inbox', ...e.focus } : { ...base, ...e.focus };
          if (f.index === undefined) f.index = f.threadId ? f.queue.indexOf(f.threadId) : -1;
          if (!f.queueSource) f.queueSource = 'voice';
          if (!f.handled) f.handled = [];
          if (f.subject === 'results' || f.queueSource === 'results') f.resultsId = f.resultsId || resultsId;
          else delete f.resultsId;
          // Walking a results queue keeps the levels under it.
          if (!e.focus.stack && f.queueSource === 'results' && base.queueSource === 'results' && base.stack) f.stack = base.stack;
          if (f.stack) f.stack = f.stack.map((level) => ({ folder: 'inbox', ...level, ...(level.subject === 'results' || level.queueSource === 'results' ? { resultsId: level.resultsId || resultsId } : {}) }));
          e.focus = f;
          focus = f;
          break;
        }
        case 'pending_action':
          pendingId = id('pu');
          e.pending = { id: pendingId, commitAt: now + 10_000, ...e.pending };
          pendingId = e.pending.id;
          break;
        case 'pending_committed':
        case 'pending_cancelled':
          e.id = e.id || pendingId;
          break;
        case 'offer':
          if (e.offer) {
            const oid = e.offer.id || id('offer');
            e.offer = { id: oid, ...e.offer, cardAction: { ...e.offer.cardAction, ...(e.offer.cardAction.kind === 'accept_offer' && !e.offer.cardAction.ref ? { ref: oid } : {}) } };
          }
          break;
        case 'send_pending': {
          const t = e.pending.threadId ? threads.get(e.pending.threadId) : null;
          e.pending = { draftId: 'd-fx', to: ['parth@example.edu'], subject: t ? `Re: ${t.subject}` : 'Re: Thanks for the class', commitAt: now + 120_000, createdAt: now, ...e.pending };
          break;
        }
        case 'draft':
          e.draft = { type: 'reply', body: 'Hi Parth — Thursday at two works.\n\nGreg', ...e.draft };
          break;
        case 'action':
          e.label = e.label || `${e.action} ${e.threadIds.join(', ')}`;
          if (UNDOABLE.has(e.action) && !e.undo) e.undo = { id: id('u'), expiresAt: now + 600_000 };
          break;
        case 'undone':
          e.label = e.label || `Undid ${e.kind}`;
          break;
        case 'turn_metrics':
          e.metrics = e.metrics || { path: 'model', totalMs: 0 };
          break;
        default:
          break;
      }
      events.push(e);
    }
    if (!turn.request) {
      commits.push({ kind: turn.commit?.kind || 'unsubscribe', events, advanceMs: turn.advanceMs });
      continue;
    }
    turns.push({ request: turn.request, events });
  }
  return { turns, commits, pages };
}

/** The mailbox of a tools fixture (the harness' list): its threads with their own dates. */
export function toolsMail(fx) {
  return fx.setup.threads.map((t) => {
    const from = person(t.from);
    const date = t.date || new Date(Date.parse(fx.setup.now) - 3_600_000).toISOString();
    const labels = t.labels || [];
    const message = {
      id: `${t.id}-m1`,
      threadId: t.id,
      snippet: t.body.slice(0, 120),
      subject: t.subject,
      from,
      to: [{ email: 'greg@example.com' }],
      date,
      body: t.body,
      isRead: !labels.includes('UNREAD'),
      labels,
      listUnsubscribe: t.headers?.['List-Unsubscribe'],
    };
    return { id: t.id, subject: t.subject, snippet: message.snippet, lastMessageDate: date, participants: [from], isRead: message.isRead, labels, messages: [message] };
  });
}
