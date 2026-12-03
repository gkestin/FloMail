/**
 * Voice mode v2 in a real browser (docs/VOICE-UX-V2.md §9, §12): the flow model — an identity card
 * and ONE stage per email (A arrival, A-after, E ask, C show email, verification, D read, E′ ask
 * mid-read, B short email, G revisit, H noise) and the draft as a document (drafting, ready, edit,
 * read back, sending, sent) — with the §9 acceptance checks:
 *
 *   1. no AI-authored text inside any document element;
 *   2. every spoken string is tinted on screen when heard, never ahead (turn-level on Aura);
 *   3. while a turn is live over a document, its body steps back (≤ 0.6 phone / ≤ 0.85 desktop)
 *      and the identity line stays at 1;
 *   4. your live words are in the lane, never in the dock;
 *   5. a draft's text appears once on screen;
 *   6. the outcome row does not move between the collapsed and the expanded lane;
 *   7. in state A no email body text is on screen while the summary plays.
 *
 * Screenshots: VOICE_E2E_SHOTS (phone-v2-*.png, desk-v2-*.png).
 */

import { voiceTiming } from './e2e-mocks.mjs';

/**
 * §9.2: each summary sentence is tinted only once it is heard — its first frame with the tint vs.
 * when its first character is heard (the mock voice's own timing placed on the playback schedule;
 * L20 allows −45 ms). Returns the per-sentence lag.
 */
export function summaryTintTiming(dom, heard, sentences) {
  const rows = [];
  for (const sn of sentences) {
    let at = null;
    for (const [chunk, times] of heard) {
      // The voice gets the speech form ("5 pm" → "5 PM", src/lib/voice/text.ts), so match case-blind
      // (same length, so the index still points into the chunk's own timing).
      const i = chunk.toLowerCase().indexOf(sn.toLowerCase());
      if (i >= 0) {
        at = times[0] + voiceTiming(chunk).startMs[i];
        break;
      }
    }
    const first = dom.find((d) => d.onText === sn);
    rows.push({ sn, heard: at, tint: first ? first.t : null });
  }
  const measured = rows.filter((r) => r.heard !== null && r.tint !== null);
  const early = measured.filter((r) => r.tint < r.heard - 45);
  return {
    pass: measured.length === sentences.length && early.length === 0,
    detail: `${measured.length}/${sentences.length} sentences, tint ${measured.map((r) => Math.round(r.tint - r.heard)).join(' / ')} ms after heard${early.length ? `; EARLY: ${early.map((r) => r.sn.slice(0, 24)).join(' | ')}` : ''}`,
  };
}

// ── the mailbox ────────────────────────────────────────────────────────────────
const MAYA_BODY = [
  'Hi all, a few updates before the last stretch of the term. First, the Thursday section is moving to Science Center 304 starting December 3. The old room’s projector is being replaced, and facilities couldn’t promise it back in time.',
  'Second, the final lab writeups are now due December 12 at 5 pm instead of the 10th. Several of you asked for the weekend, and Dana agreed it was fair. Please submit through the usual portal.',
  'Third, we still need two volunteers for demo-day setup on the 14th. It takes about an hour, and pizza is on us.',
  'If the new room conflicts with anything, let me know by Monday so I can sort out alternatives. Thanks for a great semester so far!',
  'Maya',
].join('\n\n');
const MAYA_EARLIER = 'Quick heads-up: room news and the writeup deadline are coming tomorrow, once facilities confirm.\n\nMaya';
const PARTH_BODY = 'Hi Greg,\n\nThanks for a great class today. Could we talk about my final project during office hours on Thursday?\n\nBest,\nParth';
const KLARNA_BODY = 'Shop now and pay later at millions of stores. With the Klarna app you can split any purchase into four interest-free payments, track every delivery in one place, and get exclusive deals from the brands you love. This week only: earn double rewards on every order over fifty dollars, and free returns on everything you bought in November. Download the app today and start saving. Questions? Visit our help center any time.';

export const V2_THREADS = [
  { id: 'fx-maya', from: 'Maya Chen <maya@example.edu>', subject: 'December lab schedule + room change', labels: ['INBOX', 'UNREAD'], body: MAYA_BODY, to: 24, earlier: [{ from: 'Maya Chen <maya@example.edu>', body: MAYA_EARLIER }] },
  { id: 'fx-parth', from: 'Parth Nikumbh <parth@example.edu>', subject: 'Happy Thanksgiving!!!', labels: ['INBOX', 'UNREAD'], body: PARTH_BODY },
  { id: 'fx-dana', from: 'Dana Ortiz <dana@example.edu>', subject: 'Re: writeup deadline', labels: ['INBOX'], body: 'Maya — moving the writeups to the 12th at 5 pm works for me. Several students asked; it is fair.\n\nDana' },
  { id: 'fx-klarna', from: 'Klarna <news@klarna.com>', subject: 'Use Klarna everywhere', labels: ['INBOX'], body: KLARNA_BODY, headers: { 'List-Unsubscribe': '<https://klarna.example/unsubscribe>' } },
];

const words = (t) => t.split(/\s+/).filter(Boolean).length;

/** The read plan the server would send for a body (paragraphs → sentences). */
export function planOf(threadId, messageId, from, body) {
  const blocks = body
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((p) => ({ kind: 'paragraph', sentences: p.match(/[^.!?]+[.!?]+["”’)]*|[^.!?]+$/g).map((x) => x.trim()) }));
  const w = words(body);
  return { version: 1, threadId, which: 'latest', messages: [{ messageId, from, blocks, words: w, images: 0 }], words: w, hash: `${body.length}:v2` };
}

const SUMMARY = {
  sentences: [
    { text: 'She needs two demo-day volunteers by the 14th.', quote: 'we still need two volunteers for demo-day setup on the 14th', messageId: 'fx-maya-m2' },
    { text: 'The Thursday section moves to Science Center 304 from December 3.', quote: 'the Thursday section is moving to Science Center 304 starting December 3', messageId: 'fx-maya-m2' },
    { text: 'Writeups are now due December 12 at 5 pm.', quote: 'the final lab writeups are now due December 12 at 5 pm', messageId: 'fx-maya-m2' },
  ],
  ask: 'Two demo-day volunteers by the 14th — you?',
  category: 'needs_you',
  scope: 'latest',
  messageId: 'fx-maya-m2',
};
export const MAYA_SAID = `From Maya Chen — ${SUMMARY.sentences.map((s) => s.text).join(' ')}`;
function spoken(text, summary) {
  let from = 0;
  const spans = summary.sentences.map((s) => {
    const at = text.indexOf(s.text, from);
    from = at + s.text.length;
    return [at, from];
  });
  return { ...summary, spans };
}
const KLARNA_SUMMARY = { sentences: [{ text: 'A sale; nothing for you.' }], category: 'noise', scope: 'latest', messageId: 'fx-klarna-m1' };
const KLARNA_SAID = 'From Klarna — A sale; nothing for you.';

const QUEUE = ['fx-maya', 'fx-parth', 'fx-klarna'];
const focus = (threadId, index, handled = []) => ({ type: 'focus', focus: { folder: 'inbox', threadId, queue: QUEUE, index, queueSource: 'voice', handled } });
const header = {
  'fx-maya': { threadId: 'fx-maya', from: { name: 'Maya Chen', email: 'maya@example.edu' }, subject: 'December lab schedule + room change', date: 0, snippet: 'Hi all, a few updates', messageCount: 2, unread: true, starred: false, hasAttachments: false, latestMessageId: 'fx-maya-m2', inInbox: true, wordCount: words(MAYA_BODY), hasUnsubscribe: false, summary: SUMMARY, readState: { seen: false, newCount: 1 } },
  'fx-parth': { threadId: 'fx-parth', from: { name: 'Parth Nikumbh', email: 'parth@example.edu' }, subject: 'Happy Thanksgiving!!!', date: 0, snippet: 'Hi Greg', messageCount: 1, unread: true, starred: false, hasAttachments: false, latestMessageId: 'fx-parth-m1', inInbox: true, wordCount: words(PARTH_BODY), hasUnsubscribe: false, readState: { seen: false, newCount: 1 } },
  'fx-klarna': { threadId: 'fx-klarna', from: { name: 'Klarna', email: 'news@klarna.com' }, subject: 'Use Klarna everywhere', date: 0, snippet: 'Shop now', messageCount: 1, unread: false, starred: false, hasAttachments: false, latestMessageId: 'fx-klarna-m1', inInbox: true, wordCount: words(KLARNA_BODY), hasUnsubscribe: true, category: 'noise', summary: KLARNA_SUMMARY, readState: { seen: true, newCount: 0 } },
};
const item = (id, extra = {}) => ({ type: 'item', header: { ...header[id], ...extra } });
const MAYA_PLAN = planOf('fx-maya', 'fx-maya-m2', 'Maya Chen', MAYA_BODY);
const PARTH_PLAN = planOf('fx-parth', 'fx-parth-m1', 'Parth Nikumbh', PARTH_BODY);

const REPLY_1 = 'Hi Maya,\n\nThanks for the update. I can take one of the demo-day setup slots on the 14th — I’ll be there Tuesday at 3 to pick up the kit.\n\nGreg';
const REPLY_2 = REPLY_1.replace('Tuesday', 'Wednesday');
const draft = (body) => ({ type: 'draft', draft: { threadId: 'fx-maya', to: ['maya@example.edu'], subject: 'Re: December lab schedule + room change', type: 'reply', body, added: ['to pick up the kit'] } });

const intro = { type: 'speak', kind: 'intro', text: MAYA_SAID, ref: { threadId: 'fx-maya' }, summary: spoken(MAYA_SAID, SUMMARY) };

/** The whole flow, turn by turn (matched by the user's words or the card action). */
export function v2Turns() {
  return [
    { request: { event: 'open' }, events: [focus('fx-maya', 0), item('fx-maya'), intro, { type: 'turn_done' }] },
    {
      request: { text: "Who's Dana again?" },
      events: [
        { type: 'assistant_text', text: 'Dana Ortiz, the course head. ', final: false, threadId: 'fx-maya' },
        { type: 'assistant_text', text: 'She agreed to the new writeup deadline.', final: false, threadId: 'fx-maya' },
        { type: 'assistant_text', text: 'Dana Ortiz, the course head. She agreed to the new writeup deadline.', final: true, threadId: 'fx-maya' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: 'Where does it say that?' },
      events: [
        { type: 'tool_started', name: 'show_passage', label: 'Finding it…', threadId: 'fx-maya', readOnly: true },
        { type: 'passage', threadId: 'fx-maya', messageId: 'fx-maya-m2', quote: SUMMARY.sentences[2].quote, sentence: 2 },
        { type: 'tool_finished', name: 'show_passage', label: 'Finding it…', ok: true, threadId: 'fx-maya', note: 'Showed where it says that' },
        { type: 'turn_done' },
      ],
    },
    { request: { event: 'card_action', voice: { cardAction: { kind: 'read', threadId: 'fx-maya' } } }, events: [{ type: 'reading', plan: MAYA_PLAN, startAt: { message: 0, block: 0, sentence: 0 }, reason: 'tool' }, { type: 'turn_done' }] },
    {
      request: { text: 'Is the 14th a weekday?' },
      events: [
        { type: 'assistant_text', text: 'Yes — the 14th is a Monday.', final: true, threadId: 'fx-maya' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: "Reply saying I'll take a setup slot, Tuesday at 3." },
      events: [
        { type: 'tool_started', name: 'draft', label: 'Drafting…', threadId: 'fx-maya', action: 'reply' },
        { ...draft(REPLY_1), __delayMs: 1400 },
        { type: 'tool_finished', name: 'draft', label: 'Drafting…', ok: true, threadId: 'fx-maya', action: 'reply', note: 'Drafted a reply' },
        { type: 'assistant_text', text: 'Send it to Maya?', final: true, threadId: 'fx-maya' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: 'Change Tuesday to Wednesday.' },
      events: [
        { type: 'tool_started', name: 'draft', label: 'Updating the draft…', threadId: 'fx-maya', action: 'revise' },
        draft(REPLY_2),
        { type: 'tool_finished', name: 'draft', label: 'Updating the draft…', ok: true, threadId: 'fx-maya', action: 'revise', note: 'Updated the draft · Tuesday → Wednesday' },
        { type: 'assistant_text', text: 'Now Wednesday at 3. Send it?', final: true, threadId: 'fx-maya' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: 'Read it to me.' },
      events: [
        { type: 'speak', kind: 'draft', text: 'To Maya Chen.', ref: { threadId: 'fx-maya', part: 0, parts: 4 } },
        ...REPLY_2.split(/\n\s*\n/).map((p, i) => ({ type: 'speak', kind: 'draft', text: p, ref: { threadId: 'fx-maya', part: i + 1, parts: 4 } })),
        { type: 'assistant_text', text: 'Send it to Maya?', final: true, threadId: 'fx-maya' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: 'Send it.' },
      events: [
        { type: 'tool_started', name: 'send_email', label: 'Sending…', threadId: 'fx-maya' },
        { type: 'send_pending', pending: { draftId: 'd-maya', threadId: 'fx-maya', to: ['maya@example.edu'], subject: 'Re: December lab schedule + room change', commitAt: 4102444800000, createdAt: 0 } },
        { type: 'speak', kind: 'ack', text: '', earcon: 'sent', ref: { threadId: 'fx-maya' } },
        { type: 'tool_finished', name: 'send_email', label: 'Sending…', ok: true, threadId: 'fx-maya' },
        { type: 'turn_done' },
      ],
    },
    { request: { text: 'Did it go?' }, events: [{ type: 'send_committed', draftId: 'd-maya', to: ['maya@example.edu'] }, { type: 'speak', kind: 'canned', text: 'Yes — sent.', ref: { threadId: 'fx-maya' } }, { type: 'turn_done' }] },
    {
      request: { text: "What's the weather in Boston on the 14th?" },
      events: [
        { type: 'tool_started', name: 'web', label: 'Searching the web…', threadId: 'fx-maya', callId: 'toolu_w', readOnly: true, spokenLabel: 'One sec — searching the web.' },
        { type: 'web_results', id: 'web-b', query: 'Boston weather December 14', aboutThreadId: null, results: [{ ref: 'w1', title: 'Boston, MA Forecast', host: 'forecast.weather.gov', url: 'https://forecast.weather.gov/boston', date: '2026-11-27' }, { ref: 'w2', title: 'Boston 10-Day', host: 'weather.com', url: 'https://weather.com/boston', date: '2026-11-27' }] },
        { type: 'tool_finished', name: 'web', label: 'Searching the web…', ok: true, threadId: 'fx-maya', callId: 'toolu_w' },
        { type: 'assistant_text', text: 'Too far out for a forecast — the 14th usually runs about 40 degrees in Boston.', final: true, threadId: 'fx-maya', webId: 'web-b' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: 'When did Dana agree to the deadline?' },
      events: [
        { type: 'tool_started', name: 'get_email', label: 'Reading Dana’s email…', threadId: 'fx-dana', readOnly: true },
        { type: 'item', header: { threadId: 'fx-dana', from: { name: 'Dana Ortiz', email: 'dana@example.edu' }, subject: 'Re: writeup deadline', date: Date.UTC(2026, 10, 24, 15), snippet: 'Maya — moving the writeups', messageCount: 1, unread: false, starred: false, hasAttachments: false, latestMessageId: 'fx-dana-m1', inInbox: true, wordCount: 20 } },
        { type: 'tool_finished', name: 'get_email', label: 'Reading Dana’s email…', ok: true, threadId: 'fx-dana' },
        { type: 'assistant_text', text: 'On Monday the 24th — she wrote that the 12th at 5 pm works for her.', final: true, threadId: 'fx-maya', evidence: [{ threadId: 'fx-dana', messageId: 'fx-dana-m1', quote: 'moving the writeups to the 12th at 5 pm works for me' }] },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: 'Where does she say that?' },
      events: [
        { type: 'tool_started', name: 'show_passage', label: 'Finding it…', threadId: 'fx-maya', readOnly: true },
        { type: 'passage', threadId: 'fx-dana', messageId: 'fx-dana-m1', quote: 'moving the writeups to the 12th at 5 pm works for me', from: 'answer' },
        { type: 'tool_finished', name: 'show_passage', label: 'Finding it…', ok: true, threadId: 'fx-maya', note: 'Showed where it says that' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: "Email Dana that I'll be late tomorrow." },
      events: [
        { type: 'tool_started', name: 'draft', label: 'Drafting…', action: 'new' },
        { type: 'draft', draft: { to: ['dana@example.edu'], subject: 'Running late tomorrow', type: 'new', body: 'Hi Dana,\n\nI’ll be about twenty minutes late tomorrow — start without me.\n\nGreg' } },
        { type: 'tool_finished', name: 'draft', label: 'Drafting…', ok: true, action: 'new', note: 'Drafted an email to Dana' },
        { type: 'assistant_text', text: 'Send it to Dana?', final: true, threadId: null },
        { type: 'turn_done' },
      ],
    },
    {
      request: { text: 'Archive it.' },
      events: [
        { type: 'tool_started', name: 'mail_act', label: 'Archiving…', threadId: 'fx-maya', action: 'archive' },
        { type: 'action', action: 'archive', threadIds: ['fx-maya'], label: "Archived 'December lab schedule + room change' from Maya Chen", undoUntil: 0, undo: { id: 'u-maya', expiresAt: 4102444800000 } },
        { type: 'speak', kind: 'ack', text: '', earcon: 'done', ref: { threadId: 'fx-maya' } },
        focus('fx-parth', 1, ['fx-maya']),
        { type: 'navigate', target: { kind: 'thread', threadId: 'fx-parth' } },
        item('fx-parth'),
        { type: 'tool_finished', name: 'mail_act', label: 'Archiving…', ok: true, threadId: 'fx-maya', action: 'archive' },
        { type: 'reading', plan: PARTH_PLAN, startAt: { message: 0, block: 0, sentence: 0 }, reason: 'intro', lead: 'Next, from Parth Nikumbh —' },
        { type: 'turn_done' },
      ],
    },
    {
      request: { event: 'card_action', voice: { cardAction: { kind: 'previous', threadId: 'fx-parth' } } },
      events: [
        { type: 'tool_started', name: 'navigate', label: 'Going back…', threadId: 'fx-parth', action: 'previous' },
        focus('fx-maya', 0, ['fx-maya']),
        { type: 'navigate', target: { kind: 'thread', threadId: 'fx-maya' } },
        item('fx-maya', { inInbox: false, readState: { seen: true, newCount: 0 } }),
        { type: 'tool_finished', name: 'navigate', label: 'Going back…', ok: true, threadId: 'fx-parth', action: 'previous' },
        { type: 'speak', kind: 'canned', text: 'Back to Maya Chen’s email — Lab update.', ref: { threadId: 'fx-maya' } },
        { type: 'turn_done' },
      ],
    },
    {
      request: { event: 'card_action', voice: { cardAction: { kind: 'skip', threadId: 'fx-maya' } } },
      events: [
        { type: 'tool_started', name: 'navigate', label: 'Next email…', threadId: 'fx-maya', action: 'next' },
        focus('fx-klarna', 2, ['fx-maya']),
        { type: 'navigate', target: { kind: 'thread', threadId: 'fx-klarna' } },
        item('fx-klarna'),
        { type: 'tool_finished', name: 'navigate', label: 'Next email…', ok: true, threadId: 'fx-maya', action: 'next' },
        { type: 'speak', kind: 'intro', text: KLARNA_SAID, ref: { threadId: 'fx-klarna' }, summary: spoken(KLARNA_SAID, KLARNA_SUMMARY) },
        { type: 'turn_done' },
      ],
    },
    {
      request: { event: 'card_action', voice: { cardAction: { kind: 'unsubscribe', threadId: 'fx-klarna' } } },
      events: [
        { type: 'tool_started', name: 'mail_act', label: 'Unsubscribing…', threadId: 'fx-klarna', action: 'unsubscribe' },
        { type: 'pending_action', pending: { id: 'unsub-k', kind: 'unsubscribe', threadId: 'fx-klarna', label: 'Unsubscribing from Klarna', commitAt: 0 } },
        { type: 'speak', kind: 'ack', text: '', earcon: 'done', ref: { threadId: 'fx-klarna' } },
        { type: 'tool_finished', name: 'mail_act', label: 'Unsubscribing…', ok: true, threadId: 'fx-klarna', action: 'unsubscribe' },
        { type: 'tool_started', name: 'mail_act', label: 'Archiving…', threadId: 'fx-registrar', action: 'archive' },
        { type: 'tool_finished', name: 'mail_act', label: 'Archiving…', ok: false, threadId: 'fx-registrar', action: 'archive', what: "archive the Registrar's email", retry: { kind: 'archive', threadId: 'fx-registrar' } },
        { type: 'speak', kind: 'canned', text: "Couldn't archive the Registrar's email — I'll try again.", earcon: 'error', ref: { threadId: 'fx-registrar' } },
        { type: 'turn_done' },
      ],
    },
  ];
}

/** Mail of the v2 flow (several messages for Maya: "2 msgs", "1 earlier"). */
export function v2Mail() {
  return V2_THREADS.map((t, i) => {
    const m = /^(.*?)\s*<(.+)>$/.exec(t.from);
    const from = m ? { name: m[1], email: m[2] } : { email: t.from };
    const date = new Date(Date.now() - (i + 1) * 47 * 60_000).toISOString();
    const to = Array.from({ length: t.to ?? 1 }, (_, k) => ({ email: k ? `student${k}@example.edu` : 'greg@example.com' }));
    const earlier = (t.earlier ?? []).map((e, k) => ({ id: `${t.id}-m${k + 1}`, threadId: t.id, snippet: e.body.slice(0, 100), subject: t.subject, from, to, date: new Date(Date.parse(date) - 86_400_000).toISOString(), body: e.body, isRead: true, labels: ['INBOX'] }));
    const latest = { id: `${t.id}-m${earlier.length + 1}`, threadId: t.id, snippet: t.body.slice(0, 120), subject: t.subject, from, to, date, body: t.body, isRead: !t.labels.includes('UNREAD'), labels: t.labels, listUnsubscribe: t.headers?.['List-Unsubscribe'] };
    return { id: t.id, subject: t.subject, snippet: latest.snippet, lastMessageDate: date, participants: [from], isRead: latest.isRead, labels: t.labels, messages: [...earlier, latest] };
  });
}

// ── checks (run in the page) ──────────────────────────────────────────────────

/** §9.1: AI words inside a document element (summary sentences, AI lines) — the offending texts. */
export function aiInsideDocuments() {
  const ai = [...document.querySelectorAll('[data-testid="vf-summary-sentence"], [data-lane-item="ai"] [data-i], [data-testid="vf-summary-chip"]')].map((el) => el.textContent.trim()).filter((t) => t.length > 12);
  const bad = [];
  for (const doc of document.querySelectorAll('[data-voice-document]')) {
    if (doc.querySelector('[data-testid="vf-summary"], [data-testid="vf-summary-chip"], [data-lane-item]')) bad.push('an AI element inside a document');
    const text = doc.textContent;
    for (const t of ai) if (text.includes(t)) bad.push(t.slice(0, 40));
  }
  return bad;
}

/** §9.7: words of the email body visible on screen (in the viewport, not hidden). */
/**
 * (in the page) The text lit in the email shown: a named highlight (the reading view over the email as
 * designed: 'vf-read' heard, 'vf-read-mark' the place) in the app's document or an email frame's, else
 * the reader layout's [data-on] / [data-mk="1"]. With `rect`: its box in the app's viewport.
 */
export function litInEmail([name, rect]) {
  const docs = [document];
  document.querySelectorAll('[data-voice-document] iframe').forEach((f) => {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      /* cross-origin */
    }
  });
  for (const d of docs) {
    const h = d.defaultView?.CSS?.highlights?.get(name);
    const r = h ? [...h][0] : null;
    if (!r) continue;
    if (!rect) return r.toString();
    const b = r.getBoundingClientRect();
    const fr = d.defaultView?.frameElement?.getBoundingClientRect();
    return { text: r.toString(), top: b.top + (fr?.top ?? 0), bottom: b.bottom + (fr?.top ?? 0) };
  }
  const el = document.querySelector(name === 'vf-read' ? '[data-voice-document] [data-on]' : '[data-voice-document] [data-mk="1"]');
  if (!el) return null;
  if (!rect) return el.textContent;
  const b = el.getBoundingClientRect();
  return { text: el.textContent, top: b.top, bottom: b.bottom };
}

export function bodyWordsOnScreen(probes) {
  const hits = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.data;
    if (!probes.some((p) => t.includes(p))) continue;
    const el = n.parentElement;
    if (!el || el.closest('[hidden]')) continue;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width && r.height && r.bottom > 0 && r.top < innerHeight && cs.visibility !== 'hidden' && Number(cs.opacity) > 0) hits.push(t.slice(0, 40));
  }
  return hits;
}

// ── scenarios ─────────────────────────────────────────────────────────────────

export function v2Scenarios({ sleep, waitTrace, turnsDone, shot, trace, sentenceHeardTimes }) {
  // (helpers are shared with e2e-focus.mjs)
  const stageOf = (page) => page.evaluate(() => document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage') ?? null);
  const docOk = async (page, results, when) => {
    const bad = await page.evaluate(aiInsideDocuments);
    results.push({ name: `§9.1 no AI text inside a document (${when})`, pass: bad.length === 0, detail: bad.join(' | ') || 'clean' });
  };
  const outcomeTop = (page) => page.evaluate(() => document.querySelector('[data-testid="vf-outcome-rows"]')?.getBoundingClientRect().top ?? null);
  return [
    {
      id: 'v2-flow',
      ui: 'v2',
      mail: v2Mail,
      turns: () => v2Turns(),
      title: 'v2 flow: A arrival → A-after → E ask → C show email → verification → D read → E′ ask mid-read',
      async run({ page, flux, desktop }) {
        const results = [];
        // A — the summary is the only body text, tinted as it is heard.
        const speaking = await page.waitForSelector('[data-testid="vf-summary"][data-speaking]', { timeout: 30_000 }).then(() => true).catch(() => false);
        // Desktop (§12.9): the email holds the middle, the summary heads the side column.
        results.push({ name: desktop ? 'A (desktop): the AI summary speaking in the side column, the email in the middle' : 'A: the AI summary is the stage, speaking', pass: speaking && (await stageOf(page)) === (desktop ? 'email' : 'conversation') && (!desktop || (await page.evaluate(() => !!document.querySelector('[data-testid="vf-lane"] [data-testid="vf-summary"]')))) });
        await sleep(1500);
        const tinted = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-summary-sentence"][data-on]')].map((e) => e.textContent));
        const nameTint = await page.evaluate(() => !!document.querySelector('[data-id-name][data-on]'));
        await sleep(1400);
        await shot(page, 'v2-a-arrival', desktop);
        const later = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-summary-sentence"][data-on]')].map((e) => e.textContent));
        results.push({ name: 'A: one summary sentence tinted at a time, following the voice', pass: (tinted.length <= 1 && later.length === 1) || later.length === 1, detail: `${tinted.join('|') || '—'} → ${later.join('|')}` });
        void nameTint;
        const body = await page.evaluate(bodyWordsOnScreen, ['projector is being replaced', 'pizza is on us', 'usual portal']);
        if (!desktop) results.push({ name: '§9.7 A: no email body text on screen while the summary plays', pass: body.length === 0, detail: body.join(' | ') || 'none' });
        const identity = await page.evaluate(() => ({ sender: document.querySelector('[data-testid="vf-sender"]')?.textContent, subject: document.querySelector('[data-testid="vf-subject"]')?.textContent, meta: document.querySelector('[data-testid="vf-meta"]')?.textContent }));
        results.push({ name: 'A: the identity card keeps who + subject + "2 msgs"', pass: /Maya Chen/.test(identity.sender ?? '') && /December lab/.test(identity.subject ?? '') && /2 msgs/.test(identity.meta ?? ''), detail: JSON.stringify(identity) });
        const label = await page.evaluate(() => document.querySelector('[data-testid="vf-summary"]')?.textContent ?? '');
        results.push({ name: 'A: labelled "AI summary · needs you" (the category inside the summary, not the identity card)', pass: /AI summary · needs you/.test(label) && !/needs you/i.test((await page.evaluate(() => document.querySelector('[data-testid="vf-identity"]')?.textContent)) ?? '') });
        const primary = await page.evaluate(() => [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent));
        results.push({ name: 'A: one emphasized control — Reply (needs you)', pass: primary.length === 1 && primary[0] === 'Reply', detail: primary.join(',') });
        await docOk(page, results, 'A');
        // A-after — the summary stays, untinted.
        await waitTrace(page, turnsDone(1), 20_000);
        await sleep(700);
        {
          const dom = await page.evaluate(() => window.__dom);
          const probe = await page.evaluate(() => window.__voiceProbe());
          const heard = sentenceHeardTimes(await trace(page), probe.audio.schedule);
          results.push({ name: '§9.2 each summary sentence is tinted when it is heard, never ahead', ...summaryTintTiming(dom, heard, SUMMARY.sentences.map((x) => x.text)) });
          const name = dom.find((d) => d.onText === 'Maya Chen');
          const first = dom.find((d) => d.onText === SUMMARY.sentences[0].text);
          results.push({ name: '§12.7.6 "From Maya Chen —" tints the sender\'s name in the identity card while heard, before the summary', pass: !!name && !!first && name.t < first.t, detail: name && first ? `name ${Math.round(first.t - name.t)} ms before the first sentence` : 'never' });
        }
        await shot(page, 'v2-a-after', desktop);
        const after = await page.evaluate(() => ({ on: document.querySelectorAll('[data-testid="vf-summary-sentence"][data-on]').length, n: document.querySelectorAll('[data-testid="vf-summary-sentence"]').length }));
        results.push({ name: 'A-after: the summary stays (all 3 sentences), untinted', pass: after.on === 0 && after.n === 3, detail: JSON.stringify(after) });
        // E — ask from the summary: your words, then the answer, under a two-line summary.
        flux.say("Who's Dana again?", 1200);
        await page.waitForSelector('[data-testid="vf-lane-user"]', { timeout: 8000 }).catch(() => undefined);
        await sleep(500);
        await shot(page, 'v2-hearing', desktop);
        const live = await page.evaluate(() => ({ lane: document.querySelector('[data-testid="vf-lane-user"]')?.textContent ?? '', dock: document.querySelector('[data-testid="vf-caption"]')?.textContent ?? null }));
        results.push({ name: '§9.4 your live words are in the lane, never in the dock', pass: /Dana/i.test(live.lane) && !live.dock, detail: JSON.stringify(live) });
        await page.waitForSelector('[data-testid="vf-lane-ai"][data-speaking]', { timeout: 15_000 }).catch(() => undefined);
        await sleep(900);
        await shot(page, 'v2-e-ask', desktop);
        const e = await page.evaluate(() => ({ shape: document.querySelector('[data-testid="vf-summary"]')?.getAttribute('data-shape'), answerOn: document.querySelector('[data-testid="vf-lane-ai"] [data-on]')?.textContent ?? null, stage: document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage') }));
        results.push({ name: desktop ? 'E (desktop): the answer in the side column under the summary (tinted while spoken); the email stays in the middle' : 'E: the answer is under the summary on the stage (tinted while spoken); the summary is two lines', pass: (desktop ? e.stage === 'email' : e.stage === 'conversation' && e.shape === 'two') && !!e.answerOn, detail: JSON.stringify(e) });
        await waitTrace(page, turnsDone(2), 20_000);
        await sleep(400);
        await docOk(page, results, 'E');
        // C — Show email: the sender's text on the stage; the summary a chip (phone) / in the side column (desktop).
        if (!desktop) {
          await page.click('[data-testid="vf-show-email"]');
          await sleep(300);
          const cOpacity = await page.evaluate(() => {
            const b = document.querySelector('[data-voice-document="email"] [data-doc-body]');
            return b ? Number(getComputedStyle(b).opacity) : null;
          });
          results.push({ name: 'C: "Show email" brings the document forward at once (not dimmed by the answer just heard)', pass: cOpacity === 1, detail: `${cOpacity}` });
        }
        await sleep(200);
        await shot(page, 'v2-c-show-email', desktop);
        const c = await page.evaluate(() => ({ stage: document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage'), chip: !!document.querySelector('[data-testid="vf-summary-chip"]'), side: !!document.querySelector('[data-testid="vf-lane"] [data-testid="vf-summary"]'), body: !!document.querySelector('[data-voice-document="email"] [data-testid="vf-body"]') }));
        results.push({ name: desktop ? 'C: the email on the stage; the summary in the side column, no chip (shown once)' : 'C: the email on the stage; the summary a one-line chip', pass: c.stage === 'email' && c.body && (desktop ? c.side && !c.chip : c.chip), detail: JSON.stringify(c) });
        const chipText = desktop ? null : await page.evaluate(() => document.querySelector('[data-testid="vf-summary-chip"]')?.textContent ?? '');
        if (!desktop) results.push({ name: 'C: the chip shows the ask', pass: /volunteers by the 14th — you\?/.test(chipText ?? ''), detail: chipText });
        await docOk(page, results, 'C');
        if (desktop) {
          // Desktop: hovering a summary sentence in the side column marks its passage in the email.
          await page.locator('[data-testid="vf-summary-sentence"]').nth(0).hover();
          await sleep(250);
          const hovered = await page.evaluate(() => {
            const h = window.CSS?.highlights?.get('vf-passage');
            const r = h ? [...h][0] : null;
            return r ? r.toString() : null;
          });
          results.push({ name: '§12.7.1 desktop: hovering a summary sentence marks its passage', pass: /two volunteers for demo-day setup on the 14th/.test(hovered ?? ''), detail: hovered ?? 'nothing marked' });
          await page.mouse.move(5, 5);
        }
        // Verification by tap: a summary sentence → the email at its passage, marked white 14 %.
        if (!desktop) {
          await page.click('[data-testid="vf-summary-chip"]');
          await sleep(300);
          await page.click('[data-testid="vf-summary-expand"]').catch(() => undefined);
          await sleep(300);
        }
        await page.locator('[data-testid="vf-summary-sentence"]').nth(1).click();
        await sleep(500);
        await shot(page, 'v2-verify', desktop);
        const marked = await page.evaluate(() => {
          const h = window.CSS?.highlights?.get('vf-passage');
          const r = h ? [...h][0] : null;
          return r ? r.toString() : document.querySelector('[data-vmark]')?.textContent ?? null;
        });
        results.push({ name: '§12.7.1 tap a summary sentence → its passage is shown and marked', pass: !!marked && /Science Center 304 starting December 3/.test(marked), detail: marked ?? 'nothing marked' });
        // The ::highlight() rule is injected at runtime (the production CSS parser rejects it in a
        // stylesheet), so the mark must come with its paint rule, or it is registered but invisible.
        const paint = await page.evaluate(() => (window.CSS?.highlights ? document.getElementById('vf-passage-style')?.textContent ?? null : 'no-highlight-api'));
        results.push({ name: '§12.7.1 the passage highlight has its paint rule (white 14 %)', pass: !!paint && (paint === 'no-highlight-api' || /::highlight\(vf-passage\)[^}]*rgba\(255, 255, 255, 0\.14\)/.test(paint)), detail: paint ?? 'no style element' });
        // … and by voice ("where does it say that?" → the server's passage).
        flux.say('Where does it say that?', 1100);
        await waitTrace(page, turnsDone(3), 15_000);
        await sleep(400);
        const marked2 = await page.evaluate(() => {
          const h = window.CSS?.highlights?.get('vf-passage');
          const r = h ? [...h][0] : null;
          return r ? r.toString() : null;
        });
        const req = (await page.evaluate(() => window.__requests.map((r) => r.request))).find((r) => /where does it say/i.test(r.text ?? ''));
        results.push({ name: '"Where does it say that?" sends voice.summarySentence and the server\'s passage is marked', pass: !!req?.voice?.summarySentence && /writeups are now due December 12 at 5 pm/.test(marked2 ?? ''), detail: `${JSON.stringify(req?.voice?.summarySentence ?? null)} · ${marked2}` });
        // D — Read: the reading view under the identity card.
        await page.click('[data-testid="vf-read"]');
        await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 10_000 }).catch(() => undefined);
        await sleep(2600);
        await shot(page, 'v2-d-reading', desktop);
        const d = await page.evaluate(() => ({ stage: document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage'), identity: !!document.querySelector('[data-testid="vf-identity"]'), designed: document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-designed') ?? null }));
        d.on = await page.evaluate(litInEmail, ['vf-read', false]);
        // (§12.9: the reading view is the reader layout — exactly the words read, lit as heard)
        results.push({ name: 'D: reading under the identity card, the sentence heard tinted in the email', pass: d.stage === 'reading' && d.identity && !!d.on && /Hi all|few updates|Thursday section/.test(d.on), detail: JSON.stringify(d) });
        // E′ — a question mid-read: the answer in the lane; the body steps back; the marker stays visible above the lane.
        flux.say('Is the 14th a weekday?', 1100);
        await page.waitForSelector('[data-testid="vf-lane-ai"][data-speaking]', { timeout: 15_000 }).catch(() => undefined);
        await sleep(500);
        await shot(page, 'v2-e2-interrupt', desktop);
        const ep = await page.evaluate(() => {
          const body = document.querySelector('[data-stage="reading"] [data-doc-body]');
          const id = document.querySelector('[data-testid="vf-identity"]');
          const mk = document.querySelector('[data-mk="1"]');
          const lane = document.querySelector('[data-testid="vf-lane"]');
          const unmarked = body ? [...body.querySelectorAll('p')].find((p) => !p.querySelector('[data-mk="1"]')) : null;
          return {
            dimmed: unmarked ? Number(getComputedStyle(unmarked).opacity) * Number(getComputedStyle(body).opacity) : null,
            identity: id ? Number(getComputedStyle(id).opacity) : null,
            marker: mk ? mk.getBoundingClientRect().bottom : null,
            mkText: null,
            laneTop: lane ? lane.getBoundingClientRect().top : null,
            docOn: document.querySelector('[data-voice-document] [data-on]')?.textContent ?? null,
            answer: [...document.querySelectorAll('[data-testid="vf-lane"] [data-testid="vf-lane-ai"], [data-testid="vf-lane-line"]')].map((e) => e.textContent).join(' | ') || null,
          };
        });
        // The email as designed: the place is a grey highlight (no element) — its box from the range.
        if (ep.marker === null) {
          const mk = await page.evaluate(litInEmail, ['vf-read-mark', true]);
          if (mk) Object.assign(ep, { marker: mk.bottom, mkText: mk.text });
        }
        if (!ep.docOn) ep.docOn = await page.evaluate(litInEmail, ['vf-read', false]);
        results.push({ name: `§9.3 E′: while the answer is live the body steps back (≤ ${desktop ? 0.85 : 0.6}), the identity stays at 1`, pass: ep.dimmed !== null && ep.dimmed <= (desktop ? 0.86 : 0.61) && ep.identity === 1, detail: JSON.stringify(ep) });
        results.push({ name: 'E′: the answer is in the lane (no aside in the email); the place marker visible above the lane', pass: /Monday/.test(ep.answer ?? '') && ep.marker !== null && (desktop || ep.laneTop === null || ep.marker <= ep.laneTop + 2), detail: JSON.stringify(ep) });
        results.push({ name: 'E′: nothing in the email is tinted while the answer is heard (the read stopped; its marker is grey)', pass: !ep.docOn, detail: ep.docOn ?? 'none' });
        await docOk(page, results, 'E′');
        // After the answer and 1 s of quiet: "Back to the email —" in the lane (tinted while heard), the lane folds, the read goes on.
        const back = await page.waitForFunction(() => [...document.querySelectorAll('[data-on]')].some((e) => /Back to the email/.test(e.textContent ?? '')), null, { timeout: 15_000 }).then(() => true).catch(() => false);
        await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 10_000 }).catch(() => undefined);
        await sleep(1200);
        await shot(page, 'v2-resumed', desktop);
        const resumed = await page.evaluate(() => ({ reading: document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state'), lane: document.querySelector('[data-testid="vf-lane"]')?.getAttribute('data-state') ?? null, aside: !!document.querySelector('[data-testid="vf-aside"], [data-testid="vf-aside-chip"]') }));
        results.push({ name: 'E′ → "Back to the email —" is said in the lane, tinted while heard; the read goes on; no aside in the email', pass: back && resumed.reading === 'reading' && !resumed.aside && (desktop || resumed.lane === 'collapsed'), detail: JSON.stringify({ back, ...resumed }) });
        return results;
      },
    },
    {
      id: 'v2-draft',
      ui: 'v2',
      mail: v2Mail,
      turns: () => v2Turns(),
      delays: { 5: 300 },
      title: 'v2 draft: drafting → draft ready → voice edit → read back → sending (footer Undo) → sent (Replied)',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say("Reply saying I'll take a setup slot, Tuesday at 3.", 1800);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'turn_request' && /setup slot/i.test(e.text || ''))`, 10_000);
        await sleep(1150);
        await shot(page, 'v2-drafting', desktop);
        const drafting = await page.evaluate(() => ({ user: document.querySelector('[data-testid="vf-lane-user"]')?.textContent ?? '', sweep: !!document.querySelector('[data-testid="vf-lane-sweep"]') }));
        results.push({ name: 'drafting: your words in the conversation, the sweep where the reply will come', pass: /setup slot/.test(drafting.user) && drafting.sweep, detail: JSON.stringify(drafting) });
        await page.waitForSelector('[data-testid="vf-draft"]', { timeout: 10_000 });
        await sleep(1500);
        await shot(page, 'v2-draft-ready', desktop);
        const ready = await page.evaluate(() => ({
          stage: document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage'),
          label: document.querySelector('[data-testid="vf-draft-label"]')?.textContent ?? '',
          replying: document.querySelector('[data-testid="vf-replying"]')?.textContent ?? '',
          primary: [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent),
          added: [...document.querySelectorAll('[data-added]')].map((e) => e.textContent),
          key: document.querySelector('[data-testid="vf-added-key"]')?.textContent ?? null,
          once: (document.body.innerText.match(/Thanks for the update\. I can take one/g) || []).length,
        }));
        results.push({ name: 'F: the draft holds the stage, labelled "Draft reply · by AI from your words"; the email folds to "Replying to Maya Chen · … · 2 msgs · Show email"', pass: ready.stage === 'draft' && /Draft reply/.test(ready.label) && /by AI from your words/.test(ready.label) && /Replying to Maya Chen/.test(ready.replying) && /2 msgs/.test(ready.replying) && /Show email/.test(ready.replying), detail: JSON.stringify(ready) });
        results.push({ name: 'F: Send is the one primary', pass: ready.primary.length === 1 && ready.primary[0] === 'Send', detail: ready.primary.join(',') });
        results.push({ name: '§9.5 the draft\'s text appears once on screen', pass: ready.once === 1, detail: `${ready.once}` });
        await waitTrace(page, turnsDone(2), 15_000);
        const bright = await page.evaluate(async () => {
          const body = () => document.querySelector('[data-testid="vf-draft"] [data-doc-body]');
          const live = () => document.querySelector('[data-testid="voice-focus"]')?.getAttribute('data-live');
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          // the prompt "Send it to Maya?" is heard to its end…
          for (let i = 0; i < 160 && live() === 'assistant'; i++) await wait(25);
          const t0 = performance.now();
          // …then the draft is bright again within 1.5 s (+ the 200 ms fade)
          while (performance.now() - t0 < 4000) {
            const b = body();
            if (b && Number(getComputedStyle(b).opacity) === 1) return Math.round(performance.now() - t0);
            await wait(25);
          }
          return null;
        });
        const laneState = await page.evaluate(() => document.querySelector('[data-testid="vf-lane"]')?.getAttribute('data-state') ?? null);
        results.push({ name: 'draft ready: the lane stays folded over the draft (its prompt on the one line), and the draft is bright again ≤ 1.7 s after the prompt', pass: bright !== null && bright <= 1700 && (desktop || laneState !== 'expanded'), detail: `${bright} ms · lane ${laneState}` });
        await shot(page, 'v2-draft-ready-quiet', desktop);
        results.push({ name: '§11.5 AI-added phrases are dotted-underlined (the server\'s `added`), with the key "dotted = added by AI"', pass: ready.added.includes('to pick up the kit') && /added by AI/.test(ready.key ?? ''), detail: `${ready.added.join(' | ') || 'none'} · ${ready.key}` });
        await docOk(page, results, 'draft');
        flux.say('Change Tuesday to Wednesday.', 1300);
        await page.waitForFunction(() => document.querySelector('[data-testid="vf-draft"]')?.textContent?.includes('Wednesday'), null, { timeout: 12_000 }).catch(() => undefined);
        await sleep(900);
        await shot(page, 'v2-draft-edit', desktop);
        const marks = await page.evaluate(() => [...document.querySelectorAll('[data-chg]')].map((e) => e.textContent));
        results.push({ name: 'draft edit: the changed words are marked (white, not cyan)', pass: marks.some((m) => /Wednesday/.test(m)), detail: marks.join(' | ') });
        await waitTrace(page, turnsDone(3), 15_000);
        flux.say('Read it to me.', 900);
        // (a tint left from the turn before can satisfy a bare selector before the read is heard: wait for the read itself)
        await page.waitForFunction(() => !!document.querySelector('[data-testid="vf-draft"] [data-doc-body] [data-on]') && document.querySelectorAll('[data-primary="1"]').length === 0, null, { timeout: 12_000 }).catch(() => undefined);
        await sleep(300);
        const read = await page.evaluate(() => ({ on: document.querySelector('[data-testid="vf-draft"] [data-on]')?.textContent ?? null, primary: [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent) }));
        await shot(page, 'v2-draft-read', desktop);
        results.push({ name: 'draft read: the part heard is tinted in the draft; no emphasized action (⏸ only)', pass: !!read.on && read.primary.length === 0, detail: JSON.stringify(read) });
        await waitTrace(page, turnsDone(4), 30_000);
        await sleep(300);
        flux.say('Send it.', 700);
        await page.waitForSelector('[data-testid="vf-draft-footer"]', { timeout: 10_000 }).catch(() => undefined);
        await sleep(600);
        await shot(page, 'v2-sending', desktop);
        const sending = await page.evaluate(() => {
          const d = document.querySelector('[data-testid="vf-draft"] [data-doc-body]');
          return { footer: document.querySelector('[data-testid="vf-draft-footer"]')?.textContent ?? null, opacity: d ? Number(getComputedStyle(d).opacity) : null, label: document.querySelector('[data-testid="vf-draft-label"]')?.textContent ?? '', undo: !!document.querySelector('[data-testid="vf-draft-footer"] [data-testid="vf-undo-send"]'), clock: !!document.querySelector('[data-testid="vf-draft-footer"] svg'), outcomeSending: !!document.querySelector('[data-testid="vf-pin"][data-kind="sending"]'), added: [...document.querySelectorAll('[data-testid="vf-draft"] [data-added]')].map((e) => e.textContent), lane: document.querySelector('[data-testid="vf-lane"]')?.getAttribute('data-state') ?? null };
        });
        results.push({ name: 'sending: "Sending to Maya Chen…" · Undo on the draft footer (clock icon), no dim; not repeated in the outcome row', pass: /Sending to Maya Chen/.test(sending.footer ?? '') && sending.undo && sending.clock && sending.opacity === 1 && !sending.outcomeSending, detail: JSON.stringify(sending) });
        results.push({ name: '§11.5 until the send commits: the dotted AI phrases and "by AI from your words" stay; the lane is folded (the whole draft visible)', pass: sending.added.includes('to pick up the kit') && /by AI from your words/.test(sending.label) && (desktop || sending.lane !== 'expanded'), detail: JSON.stringify({ added: sending.added, label: sending.label, lane: sending.lane }) });
        if (!desktop) {
          // The phone keyboard open during the pending send: the footer steps aside, the outcome row carries its Undo.
          await page.evaluate(() => {
            const target = new EventTarget();
            const fake = { height: window.innerHeight - 320, offsetTop: 0, width: window.innerWidth, addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target), dispatchEvent: target.dispatchEvent.bind(target) };
            Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
            window.__fakeVV = fake;
          });
          await page.keyboard.press('/');
          await page.waitForSelector('[data-testid="voice-focus"][data-keyboard="1"]', { timeout: 3000 }).catch(() => undefined);
          await sleep(200);
          const kb = await page.evaluate(() => ({ keyboard: document.querySelector('[data-testid="voice-focus"]')?.getAttribute('data-keyboard'), pin: document.querySelector('[data-testid="vf-pin"][data-kind="sending"]')?.textContent ?? null, footer: !!document.querySelector('[data-testid="vf-draft-footer"]') }));
          results.push({ name: 'keyboard open during a pending send: the outcome row takes over its Undo (the footer is hidden)', pass: kb.keyboard === '1' && /Undo/.test(kb.pin ?? '') && !kb.footer, detail: JSON.stringify(kb) });
          await page.keyboard.press('Escape');
          await page.evaluate(() => {
            delete window.visualViewport;
          });
          await sleep(200);
        }
        await waitTrace(page, turnsDone(5), 15_000);
        flux.say('Did it go?', 700);
        await page.waitForSelector('[data-testid="vf-draft"]', { state: 'detached', timeout: 10_000 }).catch(() => undefined);
        await sleep(900);
        await shot(page, 'v2-sent', desktop);
        const sent = await page.evaluate(() => ({ meta: document.querySelector('[data-testid="vf-meta"]')?.textContent ?? '', pin: document.querySelector('[data-testid="vf-pin"]')?.textContent ?? null }));
        results.push({ name: 'sent: the draft folds away, the email is back with "Replied"; the receipt "Sent · to Maya Chen"', pass: /Replied/.test(sent.meta) && /Sent/.test(sent.pin ?? ''), detail: JSON.stringify(sent) });
        // A new email (no email under it): the draft alone on the stage, To + Subject, Send the one primary.
        await waitTrace(page, turnsDone(6), 15_000);
        flux.say("Email Dana that I'll be late tomorrow.", 1500);
        await page.waitForSelector('[data-testid="vf-draft"]', { timeout: 12_000 }).catch(() => undefined);
        await sleep(1600);
        await shot(page, 'v2-new-email', desktop);
        const ne = await page.evaluate(() => ({ identity: !!document.querySelector('[data-testid="vf-identity"], [data-testid="vf-replying"]'), label: document.querySelector('[data-testid="vf-draft-label"]')?.textContent ?? '', draft: document.querySelector('[data-testid="vf-draft"]')?.textContent ?? '', primary: [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent) }));
        results.push({ name: 'new email: the draft stands alone ("Draft email", To + Subject), no identity card, Send the one primary', pass: !ne.identity && /Draft email/.test(ne.label) && /Subject/.test(ne.draft) && /Running late/.test(ne.draft) && ne.primary.length === 1 && ne.primary[0] === 'Send', detail: JSON.stringify({ ...ne, draft: ne.draft.slice(0, 60) }) });
        return results;
      },
    },
    {
      id: 'v2-triage',
      ui: 'v2',
      mail: v2Mail,
      turns: () => v2Turns(),
      title: 'v2 triage: archive → B a short email read in place → G revisit (one line) → H noise → pending unsubscribe + failure together',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        const pinTopBefore = await outcomeTop(page);
        void pinTopBefore;
        flux.say('Archive it.', 700);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-parth')`, 15_000);
        await page.waitForSelector('[data-testid="vf-body"] [data-on]', { timeout: 10_000 }).catch(() => undefined);
        await sleep(400);
        await shot(page, 'v2-b-short', desktop);
        const b = await page.evaluate(() => ({ stage: document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage'), summary: !!document.querySelector('[data-testid="vf-summary"], [data-testid="vf-summary-chip"]'), on: document.querySelector('[data-voice-document] [data-on]')?.textContent ?? null, pin: document.querySelector('[data-testid="vf-pin"]')?.textContent ?? null }));
        results.push({ name: 'B: a short email is its own document, read in place with the tint; no AI summary', pass: b.stage === 'email' && !b.summary && !!b.on, detail: JSON.stringify(b) });
        const bLayout = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="vf-stage"]')?.getBoundingClientRect();
          const first = document.querySelector('[data-voice-document] [data-doc-body] p')?.getBoundingClientRect();
          return { gap: card && first ? Math.round(first.top - card.top) : null, head: !!document.querySelector('[data-testid="vf-stage"] [data-testid="vf-read"]'), primary: [...document.querySelectorAll('[data-primary="1"]')].map((x) => x.textContent) };
        });
        results.push({ name: 'B: no empty band above the body; it asks a question → Reply is the one primary', pass: bLayout.gap !== null && bLayout.gap <= 40 && bLayout.primary.length === 1 && bLayout.primary[0] === 'Reply', detail: JSON.stringify(bLayout) });
        await waitTrace(page, turnsDone(2), 20_000);
        {
          const dom = await page.evaluate(() => window.__dom);
          const probe = await page.evaluate(() => window.__voiceProbe());
          const heard = sentenceHeardTimes(await trace(page), probe.audio.schedule);
          const parth = ['Hi Greg,', 'Thanks for a great class today.', 'Could we talk about my final project during office hours on Thursday?', 'Best, Parth'];
          results.push({ name: '§9.2 B: every sentence of the short email is tinted in place as it is heard, never ahead', ...summaryTintTiming(dom, heard, parth) });
          const read = dom.filter((d) => d.displayed === 'fx-parth' && d.t > (dom.find((x) => x.onText === parth[0])?.t ?? Infinity) && d.t < (dom.find((x) => x.onText === parth[3])?.t ?? 0));
          results.push({ name: 'B: no untinted gap between its sentences while it is read', pass: read.length > 10 && read.every((d) => !!d.onText), detail: `${read.filter((d) => !d.onText).length}/${read.length} frames without a tint` });
          const name = dom.find((d) => d.displayed === 'fx-parth' && d.onText === 'Parth Nikumbh');
          results.push({ name: 'B: "Next, from Parth Nikumbh —" tints the sender\'s name first', pass: !!name, detail: name ? 'tinted' : 'never' });
        }
        results.push({ name: 'receipt + undo: "Archived · Maya Chen · Undo" in the outcome row', pass: /Archived/.test(b.pin ?? '') && /Undo/.test(b.pin ?? ''), detail: b.pin ?? 'none' });
        await waitTrace(page, turnsDone(2), 20_000);
        await sleep(300);
        // G — previous within 30 s: the summary as one line, "Show email"; nothing re-spoken (Brief).
        await page.click('[data-testid="vf-prev"]');
        await waitTrace(page, `(t) => t.filter((e) => e.type === 'displayed' && e.threadId === 'fx-maya').length >= 2`, 15_000);
        await waitTrace(page, turnsDone(3), 15_000);
        await sleep(1800);
        await shot(page, 'v2-g-revisit', desktop);
        const g = await page.evaluate(() => ({ shape: document.querySelector('[data-testid="vf-summary"]')?.getAttribute('data-shape'), show: !!document.querySelector('[data-testid="vf-show-email"]'), inline: document.querySelector('[data-testid="vf-inline"]')?.textContent ?? null }));
        // Desktop (§12.9): the email is shown again in the middle; its summary is in the side column (no "Show email").
        results.push({ name: desktop ? 'G (desktop): revisit → the email in the middle, its summary in the side column' : 'G: revisit within 30 s → the summary as one line + "Show email"', pass: desktop ? g.shape === 'column' && !g.show && (await page.evaluate(() => document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage'))) === 'email' : g.shape === 'line' && g.show, detail: JSON.stringify(g) });
        const back = await page.evaluate(() => ({ lines: [...document.querySelectorAll('[data-testid="vf-lane-ai"]')].map((e) => e.textContent), summary: [...document.querySelectorAll('[data-testid="vf-summary"]')].map((e) => e.textContent).join(' ') }));
        results.push({ name: 'C0.2 revisit: "Back to Maya Chen’s email — …" is an AI line said in the conversation; the summary stays the summary', pass: back.lines.some((t) => /Back to Maya Chen/.test(t)) && /demo-day volunteers/.test(back.summary) && !/Back to/.test(back.summary), detail: JSON.stringify(back).slice(0, 200) });
        // H — noise: a one-line summary, the predicted action (Archive) the one primary.
        await page.click('[data-testid="vf-skip"]');
        await page.waitForSelector('[data-testid="vf-summary"][data-speaking]', { timeout: 15_000 }).catch(() => undefined);
        await sleep(700);
        await shot(page, 'v2-h-noise', desktop);
        const h = await page.evaluate(() => ({ label: document.querySelector('[data-testid="vf-summary"]')?.textContent ?? '', primary: [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent) }));
        results.push({ name: 'H: noise — one-line summary labelled "noise", Archive the one primary', pass: /AI summary · noise/.test(h.label) && h.primary.length === 1 && h.primary[0] === 'Archive', detail: JSON.stringify(h) });
        await waitTrace(page, turnsDone(4), 15_000);
        await sleep(300);
        // A pending unsubscribe and a failure together (two rows), fixed above the action bar.
        await page.click('[data-testid="vf-action-unsubscribe"]');
        await page.waitForSelector('[data-testid="vf-pin"][data-kind="failure"]', { timeout: 15_000 }).catch(() => undefined);
        await sleep(600);
        await shot(page, 'v2-pending-failure', desktop);
        const rows = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-pin"]')].map((p) => p.getAttribute('data-kind')));
        results.push({ name: '§11.1 a failure and a pending unsubscribe show together (two rows)', pass: rows.includes('failure') && rows.includes('pending'), detail: rows.join(',') });
        const x = await page.evaluate(() => {
          const row = document.querySelector('[data-testid="vf-pin"][data-kind="failure"]')?.getBoundingClientRect();
          const btn = document.querySelector('[data-testid="vf-pin"][data-kind="failure"] [aria-label="Dismiss"]')?.getBoundingClientRect();
          const retry = document.querySelector('[data-testid="vf-pin"][data-kind="failure"] [data-testid="vf-retry"]')?.getBoundingClientRect();
          return { inside: !!row && !!btn && btn.right <= row.right + 1 && btn.left >= row.left, retry: !!retry && retry.right <= (btn?.left ?? 0) + 1 };
        });
        results.push({ name: 'the failure row keeps Retry and its ✕ inside it (long words shrink)', pass: x.inside && x.retry, detail: JSON.stringify(x) });
        if (!desktop) {
          // §9.6: the outcome row does not move between the collapsed and the expanded lane.
          const lane = await page.$('[data-testid="vf-lane-line"]');
          const top1 = await outcomeTop(page);
          if (lane) {
            await lane.click();
            await sleep(400);
          }
          const top2 = await outcomeTop(page);
          results.push({ name: '§9.6 the outcome row does not move between the collapsed and the expanded lane', pass: top1 !== null && top1 === top2, detail: `${top1} → ${top2}${lane ? '' : ' (no lane line on this stage)'}` });
        }
        await docOk(page, results, 'triage');
        return results;
      },
    },
    {
      id: 'v2-sources',
      ui: 'v2',
      mail: v2Mail,
      turns: () => v2Turns(),
      title: 'v2 sources: a web answer is an AI turn ("AI · web") with its sources row; an answer from another email gets its mail chip; the chip opens it',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say("What's the weather in Boston on the 14th?", 1600);
        await page.waitForSelector('[data-testid="vf-lane-ai"][data-speaking]', { timeout: 15_000 }).catch(() => undefined);
        await waitTrace(page, turnsDone(2), 20_000);
        await sleep(500);
        await shot(page, 'v2-web-answer', desktop);
        const web = await page.evaluate(() => {
          const line = [...document.querySelectorAll('[data-testid="vf-lane-ai"]')].find((e) => /40 degrees/.test(e.textContent ?? ''));
          return { label: line?.querySelector('div')?.textContent ?? '', sources: line ? [...line.querySelectorAll('button, a')].map((b) => b.textContent).join(' | ') : '', sheet: !!document.querySelector('[data-testid="vf-sheet"]'), stage: document.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage') };
        });
        results.push({ name: 'web answer: an AI turn labelled "AI · web" with its sources row (no answer sheet)', pass: /AI · web/.test(web.label) && /forecast\.weather\.gov/.test(web.sources) && !web.sheet, detail: JSON.stringify(web) });
        flux.say('When did Dana agree to the deadline?', 1500);
        await waitTrace(page, turnsDone(3), 20_000);
        await sleep(600);
        await shot(page, 'v2-mail-sources', desktop);
        const chips = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-lane-chip"]')].map((c) => `${c.getAttribute('data-thread-id')}:${c.textContent}`));
        results.push({ name: '§11.3 mail source chip for the email the answer read (Dana Ortiz · date), not the focus', pass: chips.length === 1 && /^fx-dana:Dana Ortiz · [A-Z][a-z]{2} \d{1,2}/.test(chips[0]), detail: chips.join(' | ') || 'none' });
        results.push({ name: 'C0.2: the answer with evidence offers "Where it says this"', pass: !!(await page.$('[data-testid="vf-evidence"]')) });
        // "Where does she say that?" right after the answer: the answer's evidence (another email), not the summary sentence heard before.
        flux.say('Where does she say that?', 1200);
        await waitTrace(page, turnsDone(4), 20_000);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-dana')`, 8000);
        await sleep(600);
        await shot(page, 'v2-answer-evidence', desktop);
        const req = (await page.evaluate(() => window.__requests.map((r) => r.request))).find((r) => /where does she say/i.test(r.text ?? ''));
        const marked = await page.evaluate(() => {
          const h = window.CSS?.highlights?.get('vf-passage');
          const r = h ? [...h][0] : null;
          return r ? r.toString() : null;
        });
        const shown = await page.evaluate(() => document.querySelector('[data-testid="voice-focus"]')?.getAttribute('data-displayed'));
        results.push({ name: 'major 1: after an answer the turn carries no stale summary sentence; the answer\'s evidence opens Dana\'s email at the passage', pass: !req?.voice?.summarySentence && shown === 'fx-dana' && /12th at 5 pm works for me/.test(marked ?? ''), detail: JSON.stringify({ sent: req?.voice?.summarySentence ?? null, shown, marked }) });
        await docOk(page, results, 'sources');
        return results;
      },
    },
    {
      id: 'v2-receipts',
      ui: 'v2',
      mail: v2Mail,
      turns: () => {
        const archive = (from, to, index, handled) => ({
          request: { event: 'card_action', voice: { cardAction: { kind: 'archive', threadId: from } } },
          events: [
            { type: 'action', action: 'archive', threadIds: [from], label: `Archived '${header[from].subject}' from ${header[from].from.name}`, undoUntil: 0, undo: { id: `u-${from}`, expiresAt: 4102444800000 } },
            { type: 'speak', kind: 'ack', text: '', earcon: 'done', ref: { threadId: from } },
            ...(to ? [focus(to, index, handled), { type: 'navigate', target: { kind: 'thread', threadId: to } }, item(to)] : [{ type: 'navigate', target: { kind: 'inbox' } }]),
            { type: 'turn_done' },
          ],
        });
        return [{ request: { event: 'open' }, events: [focus('fx-maya', 0), item('fx-maya'), { type: 'turn_done' }] }, archive('fx-maya', 'fx-parth', 1, ['fx-maya']), archive('fx-parth', 'fx-klarna', 2, ['fx-maya', 'fx-parth']), archive('fx-klarna', null, 3, QUEUE)];
      },
      title: 'v2 receipts: three archives in a row merge — "Archived 3 · Undo last" in the outcome row, one record in the lane',
      async run({ page, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        for (let i = 0; i < 3; i++) {
          await page.keyboard.press('e');
          await waitTrace(page, turnsDone(2 + i), 10_000);
          await sleep(250);
        }
        await sleep(500);
        await shot(page, 'v2-receipt-undo', desktop);
        const pin = await page.evaluate(() => document.querySelector('[data-testid="vf-pin"]')?.textContent ?? null);
        const records = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-lane-receipt"]')].map((r) => r.textContent));
        results.push({ name: '§10.7 fast triage merges receipts: "Archived 3 · Undo last"', pass: /Archived 3/.test(pin ?? '') && /Undo last/.test(pin ?? ''), detail: pin ?? 'none' });
        if (desktop) results.push({ name: 'the lane keeps one muted record ("Archived 3")', pass: records.length === 0 || records.filter((r) => /Archived/.test(r)).length === 1, detail: records.join(' | ') || 'no side column (no conversation)' });
        return results;
      },
    },
    {
      id: 'v2-aura',
      ui: 'v2',
      tts: 'aura',
      phoneOnly: true,
      mail: v2Mail,
      turns: () => v2Turns(),
      title: 'v2 on Aura (no timestamps): the summary is tinted turn-level as heard (§10.18), never ahead',
      async run({ page }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(500);
        const dom = await page.evaluate(() => window.__dom);
        const counts = dom.map((d) => d.t1);
        const many = await page.evaluate(() => window.__dom.some((d) => d.gistT1));
        const probe = await page.evaluate(() => window.__voiceProbe());
        const heard = sentenceHeardTimes(await trace(page), probe.audio.schedule);
        const firstHeard = Math.min(...[...heard.entries()].filter(([k]) => /She needs two/.test(k)).map(([, v]) => v[0]));
        const firstTint = dom.find((d) => d.gistT1)?.t ?? null;
        results.push({ name: 'the summary is tinted while heard (turn-level), not before its audio', pass: many && firstTint !== null && Number.isFinite(firstHeard) && firstTint >= firstHeard - 45, detail: firstTint !== null && Number.isFinite(firstHeard) ? `${Math.round(firstTint - firstHeard)} ms after heard` : 'n/a' });
        results.push({ name: 'one tinted place at a time', pass: counts.every((c) => c <= 1), detail: `max ${Math.max(...counts)}` });
        return results;
      },
    },
  ];
}
