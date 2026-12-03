/**
 * Voice v2 × the mail pipeline (docs/VOICE-UX-V2.md §3, docs/RENDERING.md §7.7): the focus screen on the
 * synthetic render fixtures (scripts/render/fixtures/eml — designed mail, receipts with tables, an
 * invite, images only, a sign-in code, a link mismatch, a forward, a plain-text promo with tracking
 * URLs, a bounce). Each email arrives as state A (identity + AI summary), then "Show email" (C)
 * puts the sender's content on the stage through EmailBody → ReaderBlocks; two are read aloud (D).
 *
 * The messages are parsed by the real pipeline (eml → parseGmailMessage) and the read plans are the
 * real buildReadPlan's — what the server would send.
 *
 * Checks per email in C: the document never scrolls sideways (phone 390 px); no stylesheet text,
 * markup, raw or tracking URLs in the visible text; no AI text inside the document (§9.1); one
 * emphasized control at most; the summary's quotes mark their passage in the rendered body (§12.7.1).
 * In D: the sentence heard is tinted inside the reader layout (tables too).
 *
 * Screenshots: phone-tour-*.png, desk-tour-*.png.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { aiInsideDocuments, litInEmail } from './e2e-v2-scenarios.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const jiti = createJiti(import.meta.url, {
  alias: {
    '@/lib/server/firebase-admin': path.join(root, 'scripts/stubs/firebase-admin.cjs'),
    '@/lib/server/google-tokens': path.join(root, 'scripts/stubs/google-tokens.cjs'),
    '@': path.join(root, 'src'),
    'server-only': path.join(root, 'scripts/noop.cjs'),
  },
});

/** The tour: fixture, the AI summary for state A (quotes are the sender's words), and what to do. */
const TOUR = [
  {
    fx: '08-receipt-data-table',
    category: 'fyi',
    sentences: [
      { text: 'Your Example Outfitters order shipped.', quote: 'Tracking number: 1Z999AA10123456784' },
      { text: 'It should arrive Monday, November 30.', quote: 'Estimated delivery: Monday, November 30' },
    ],
    read: true,
  },
  {
    fx: '06-newsletter-layout',
    category: 'noise',
    sentences: [
      { text: 'Two new single-origin coffees are in.', quote: 'Our two new single-origin coffees landed this week' },
      { text: 'Grinders are 20% off before Sunday.', quote: 'take 20% off any grinder with code GRIND20' },
    ],
  },
  {
    fx: '09-calendar-invite',
    category: 'needs_you',
    sentences: [{ text: 'Dana invited you to a grant check-in, Tuesday at 3 in Room 204.', quote: 'Quick check-in on the budget section' }],
    ask: 'Accept the Tuesday check-in?',
  },
  { fx: '16-images-only-promo', category: 'noise', sentences: [{ text: 'A Black Friday sale: up to 60% off.' }] },
  {
    fx: '18-verification-code',
    category: 'needs_you',
    sentences: [{ text: 'Your sign-in code is 482917; it expires in 10 minutes.', quote: 'Your one-time sign-in code is' }],
  },
  {
    fx: '13-link-mismatch',
    category: 'fyi',
    sentences: [
      { text: 'It asks you to verify your account within 24 hours.', quote: 'verify your account' },
      { text: 'Its link goes to a different site than it says.' },
    ],
  },
  {
    fx: '05-gmail-forward',
    category: 'fyi',
    sentences: [
      { text: 'You forwarded the registrar’s demo day schedule.', quote: 'FYI — see the schedule below' },
      { text: 'It runs nine to five in Hall B, five teams.', quote: 'Demo day runs 9 to 5 in Hall B' },
    ],
    read: true,
  },
  {
    fx: '19-plain-marketing-urls',
    category: 'noise',
    sentences: [{ text: 'Early-bird registration for the Chicago conference closes Friday.', quote: 'Join 2,000 educators in Chicago' }],
  },
  {
    fx: '24-bounce-wide-table',
    category: 'needs_you',
    sentences: [{ text: 'Your agenda email to Dana bounced: that address does not exist.', quote: 'couldn' }],
  },
];

const ids = TOUR.map((t) => `tour-${t.fx.slice(0, 2)}`);

let built = null;
/** The parsed mail and the per-email events, built once (the real pipeline, through jiti). */
async function build() {
  if (built) return built;
  const { emlToGmailMessage } = await jiti.import(path.join(root, 'src/lib/mail/eml.ts'));
  const { parseGmailMessage } = await jiti.import(path.join(root, 'src/lib/mail/gmail-message.ts'));
  const { buildReadPlan } = await jiti.import(path.join(root, 'src/lib/agent/read-plan.ts'));
  const items = TOUR.map((t, i) => {
    const id = ids[i];
    const raw = fs.readFileSync(path.join(root, 'scripts/render/fixtures/eml', `${t.fx}.eml`));
    const m = { ...parseGmailMessage(emlToGmailMessage(raw, `${id}-m1`)), id: `${id}-m1`, threadId: id, isRead: false, labels: ['INBOX', 'UNREAD'] };
    const thread = { id, subject: m.subject, snippet: m.snippet, lastMessageDate: m.date, participants: [m.from], isRead: false, labels: m.labels, messages: [m] };
    const plan = buildReadPlan(thread, { which: 'latest', tz: 'America/New_York' });
    const name = m.from?.name || m.from?.email || '';
    const summary = { sentences: t.sentences.map((s) => ({ ...s, ...(s.quote ? { messageId: m.id } : {}) })), line: t.sentences[0].text, ...(t.ask ? { ask: t.ask } : {}), category: t.category, scope: 'latest', messageId: m.id };
    const said = `From ${name} — ${summary.sentences.map((s) => s.text).join(' ')}`;
    let from = 0;
    const spans = summary.sentences.map((s) => {
      const at = said.indexOf(s.text, from);
      from = at + s.text.length;
      return [at, from];
    });
    const header = {
      threadId: id,
      from: m.from,
      subject: m.subject,
      date: 0,
      snippet: m.snippet,
      messageCount: 1,
      unread: true,
      starred: false,
      hasAttachments: !!m.hasAttachments,
      latestMessageId: m.id,
      inInbox: true,
      wordCount: plan.words,
      hasUnsubscribe: !!m.listUnsubscribe,
      ...(t.category === 'noise' ? { category: 'noise' } : {}),
      summary,
      readState: { seen: false, newCount: 1 },
    };
    return { t, id, m, thread, plan, header, intro: { type: 'speak', kind: 'intro', text: said, ref: { threadId: id }, summary: { ...summary, spans } } };
  });
  built = items;
  return items;
}

export async function tourMail() {
  return (await build()).map((x) => x.thread);
}

const focus = (threadId, index, handled) => ({ type: 'focus', focus: { folder: 'inbox', threadId, queue: ids, index, queueSource: 'voice', handled } });

export async function tourTurns() {
  const items = await build();
  const turns = [{ request: { event: 'open' }, events: [focus(ids[0], 0, []), { type: 'item', header: items[0].header }, items[0].intro, { type: 'turn_done' }] }];
  items.forEach((x, i) => {
    if (x.t.read) turns.push({ request: { event: 'card_action', voice: { cardAction: { kind: 'read', threadId: x.id } } }, events: [{ type: 'reading', plan: x.plan, startAt: { message: 0, block: 0, sentence: 0 }, reason: 'tool' }, { type: 'turn_done' }] });
    const next = items[i + 1];
    if (!next) return;
    turns.push({
      request: { text: 'Go to the next email.' },
      events: [
        { type: 'tool_started', name: 'navigate', label: 'Next email…', threadId: x.id, action: 'next' },
        focus(next.id, i + 1, ids.slice(0, i + 1)),
        { type: 'navigate', target: { kind: 'thread', threadId: next.id } },
        { type: 'item', header: next.header },
        { type: 'tool_finished', name: 'navigate', label: 'Next email…', ok: true, threadId: x.id, action: 'next' },
        next.intro,
        { type: 'turn_done' },
      ],
    });
  });
  return turns;
}

/**
 * In the page: what C shows — overflow, leaked markup/URLs, controls, the passage marks. The email is shown
 * as designed (§12.9): its text is the frame's (an iframe per HTML message) or the plain-text view's; a
 * plain-text email's own URLs are its text (Gmail and the thread view show them too), not a leak.
 */
function inspectDocument() {
  const doc = document.querySelector('[data-voice-document="email"]');
  const body = doc?.querySelector('[data-doc-body]');
  const frames = body ? [...body.querySelectorAll('iframe')].map((f) => f.contentDocument).filter((d) => d?.body) : [];
  const designed = !!body?.querySelector('[data-designed="1"]');
  const text = body ? [body.innerText, ...frames.map((d) => d.body.innerText)].join('\n') : '';
  const leaks = [];
  if (!designed && /https?:\/\/|www\./i.test(text)) leaks.push('raw URL');
  if (!designed && /utm_|[?&][a-z_]+=/.test(text)) leaks.push('tracking query');
  if (/[{}]|@media|mso-|font-family\s*:|<\/?[a-z]+[\s>]/i.test(text)) leaks.push('markup/CSS');
  if (!designed && /^(From|To|Cc|Date|Subject):/m.test(text)) leaks.push('raw header lines');
  // speech-only forms (they are heard; the screen shows the thing itself)
  if (/\bA table, \d+ rows? by\b/.test(text)) leaks.push('spoken table shape');
  if (/\bButton: /.test(text)) leaks.push('spoken button label');
  const de = document.scrollingElement;
  // Designed mail on a phone bleeds past the document's padding to the card's edges (EmailFrame's bleed), never
  // past the scroller: what must not happen is a sideways scroll.
  const scroller = doc?.closest('[data-scroll="1"]');
  const overflow = { page: de.scrollWidth - innerWidth, doc: scroller ? scroller.scrollWidth - scroller.clientWidth : doc ? doc.scrollWidth - doc.clientWidth : null, wide: [] };
  if (doc) {
    const r = (scroller ?? doc).getBoundingClientRect();
    for (const el of doc.querySelectorAll('*')) {
      const b = el.getBoundingClientRect();
      // (visually hidden text — the invitation card's spoken sentences — and sideways-scrolling tables are not overflow)
      if (b.width > 1 && b.right > r.right + 1 && !el.closest('.fm-rsr, .fm-rtable-x') && getComputedStyle(el).position !== 'fixed') overflow.wide.push(`${el.tagName.toLowerCase()}.${(el.className && String(el.className).slice(0, 30)) || ''} +${Math.round(b.right - r.right)}`);
    }
    overflow.wide = overflow.wide.slice(0, 4);
  }
  const primary = [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent.trim());
  const imgs = body ? [...body.querySelectorAll('img')].map((i) => ({ ok: i.complete && i.naturalWidth > 0, w: Math.round(i.getBoundingClientRect().width), h: Math.round(i.getBoundingClientRect().height) })) : [];
  const after = [...(doc?.querySelectorAll('[data-testid="vf-body-after"] button, [data-testid="vf-body-after"] a') ?? [])].map((b) => b.textContent.trim());
  const subject = document.querySelector('[data-testid="vf-subject"]')?.textContent ?? '';
  const buttons = body ? [...body.querySelectorAll('p[data-button="1"] .fm-rlink'), ...frames.flatMap((d) => [...d.querySelectorAll('a')])].map((a) => a.textContent.trim()).filter(Boolean) : [];
  const warn = body ? [...body.querySelectorAll('p[data-warn="1"]')].map((p) => getComputedStyle(p).color) : [];
  return { text: text.replace(/\s+/g, ' ').slice(0, 400), leaks, overflow, primary, imgs, after, subject, buttons, warn };
}

export function tourScenarios({ sleep, waitTrace, turnsDone, shot }) {
  return [
    {
      id: 'v2-tour',
      ui: 'v2',
      mail: () => built.map((x) => x.thread),
      turns: () => tourTurnsSync(),
      title: 'v2 × mail pipeline tour: receipts, newsletter, invite, images only, a code, a link mismatch, a forward, a promo with tracking URLs, a bounce — A, C (Show email), D (read)',
      async run({ page, flux, desktop }) {
        const results = [];
        const items = (await build()).slice(0, Number(process.env.VOICE_E2E_TOUR_N) || undefined);
        let done = 1;
        for (let i = 0; i < items.length; i++) {
          const x = items[i];
          const tag = x.t.fx.slice(0, 2);
          // A — the summary speaks; nothing of the body on screen.
          await page.waitForFunction((id) => document.querySelector('[data-testid="vf-document"]')?.getAttribute('data-thread-id') === id || document.querySelector(`[data-thread-id="${id}"]`), x.id, { timeout: 20_000 }).catch(() => undefined);
          await waitTrace(page, turnsDone(done), 25_000);
          await sleep(500);
          if (i === 0) await shot(page, `tour-${tag}-a`, desktop);
          // C — Show email.
          const show = await page.$('[data-testid="vf-show-email"]');
          if (show) await show.click();
          await page.waitForSelector('[data-voice-document="email"] [data-doc-body]', { timeout: 8000 }).catch(() => undefined);
          await sleep(900);
          await shot(page, `tour-${tag}-c`, desktop);
          const d = await page.evaluate(inspectDocument);
          const bad = await page.evaluate(aiInsideDocuments);
          if (x.t.fx.startsWith('06')) results.push({ name: '06 C: the newsletter\'s button is a link chip with its label (not "Button: …" text)', pass: d.buttons.some((b) => /Shop new arrivals/.test(b)), detail: JSON.stringify(d.buttons) });
          if (x.t.fx.startsWith('13')) results.push({ name: '13 C: the link warning stands out (amber), not a grey aside', pass: d.warn.length === 1 && d.warn[0] === 'rgb(251, 191, 36)', detail: JSON.stringify(d.warn) });
          if (x.t.fx.startsWith('09')) results.push({ name: '09: the invitation\'s subject line drops its time and invitee (the card says when)', pass: d.subject.startsWith('Invitation: Grant proposal check-in') && !/@|\d{4}/.test(d.subject), detail: d.subject });
          results.push({
            name: `${x.t.fx} C: the sender's content, no markup/URL leaks, nothing wider than the document, ≤ 1 emphasized control, no AI text in it`,
            pass: !!d.text && d.leaks.length === 0 && d.overflow.page <= 1 && d.overflow.wide.length === 0 && d.primary.length <= 1 && bad.length === 0,
            detail: JSON.stringify({ leaks: d.leaks, overflow: d.overflow, primary: d.primary, ai: bad, after: d.after, imgs: d.imgs.length, text: d.text.slice(0, 140) }),
          });
          // Verification: a summary sentence with a quote marks its passage in the rendered body.
          const qi = x.header.summary.sentences.findIndex((s) => s.quote);
          if (qi >= 0) {
            if (!desktop) {
              await page.click('[data-testid="vf-summary-chip"]').catch(() => undefined);
              await sleep(250);
              await page.click('[data-testid="vf-summary-expand"]').catch(() => undefined);
              await sleep(250);
            }
            await page.locator('[data-testid="vf-summary-sentence"]').nth(qi).click({ timeout: 3000 }).catch(() => undefined);
            await sleep(500);
            // The email as designed loads in a frame after the stage swaps back to it: the mark comes within ~1–2 s.
            let marked = null;
            for (let k = 0; k < 15 && !marked; k++) {
              marked = (await page.evaluate(litInEmail, ['vf-passage', false])) ?? (await page.evaluate(() => document.querySelector('[data-vmark]')?.textContent ?? null));
              if (!marked) await sleep(200);
            }
            const q = x.header.summary.sentences[qi].quote;
            results.push({ name: `${x.t.fx} §12.7.1 the summary's quote marks its passage in the rendered email`, pass: !!marked && marked.toLowerCase().includes(q.toLowerCase().slice(0, 20)), detail: `"${q}" → ${marked ? `"${marked.slice(0, 80)}"` : 'nothing marked'}` });
            if (i === 0 || x.t.fx.startsWith('05')) await shot(page, `tour-${tag}-verify`, desktop);
          }
          if (x.t.read) {
            await page.click('[data-testid="vf-read"]').catch(() => undefined);
            done += 1;
            await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 10_000 }).catch(() => undefined);
            await sleep(x.t.fx.startsWith('08') ? 5200 : 3800);
            await shot(page, `tour-${tag}-d`, desktop);
            const r = await page.evaluate(() => {
              const on = document.querySelector('[data-testid="vf-reading"] [data-on]');
              return { state: document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state'), on: on?.textContent?.slice(0, 80) ?? null, inTable: !!on?.closest('table'), leaks: /https?:\/\/|[{}]|utm_/.test(document.querySelector('[data-testid="vf-reading"]')?.innerText ?? '') };
            });
            // §12.9: over the email as designed the sentence heard is a highlight in its document (frame or not).
            r.designed = await page.evaluate(() => document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-designed') ?? null);
            if (!r.on) r.on = await page.evaluate(litInEmail, ['vf-read', false]);
            results.push({ name: `${x.t.fx} D: read aloud over the email (designed, or the reader layout when too little of it is found), the sentence heard lit, no leaks`, pass: r.state === 'reading' && !!r.on && (r.designed === 'on' || !r.leaks), detail: JSON.stringify(r) });
            flux.say('Stop.', 600);
            await sleep(1800);
          }
          if (i < items.length - 1) {
            flux.say('Go to the next email.', 1100);
            done += 1;
          }
        }
        return results;
      },
    },
  ];
}

let syncTurns = null;
function tourTurnsSync() {
  return syncTurns;
}
/** e2e-focus awaits this before the run (scenario.prepare): the turns are built from the parsed mail. */
export async function prepareTour() {
  await build();
  syncTurns = await tourTurns();
}
