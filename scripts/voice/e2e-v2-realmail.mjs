/**
 * Voice v2 on REAL mail, without touching Gmail: the messages of a local corpus exported read-only from
 * the label `flomail-read-in-chrome` (`.render-corpus/<thread>/<message>.gmail.json` + meta.json, the
 * format of scripts/render/export-label.mjs) through the real focus screen, with the brain and the
 * speech vendors mocked (no model, no Gmail, no action can run: every turn is scripted here).
 *
 *   VOICE_E2E_CORPUS=.render-corpus VOICE_E2E_ONLY=v2-real-1,v2-real-2 node scripts/voice/e2e-focus.mjs
 *   VOICE_E2E_CORPUS_READ=<thread ids>   threads also read aloud (D); default: a mix picked by kind
 *
 * Off unless VOICE_E2E_CORPUS is set (the corpus is git-ignored; nothing of it is committed). The
 * screenshots go to VOICE_E2E_SHOTS — keep them inside the git-ignored corpus folder.
 *
 * Per thread: A (a placeholder summary; long emails) or B (a short email read in place), then C (Show
 * email) with checks — no markup / CSS / raw or tracking URLs / heard-only forms / bidi controls in the
 * visible text, nothing wider than the document, no AI text inside it — "Original ›" opens the email as
 * designed (a frame with content), and for the picked threads D (Read): the sentence heard tinted,
 * never ahead of the audio.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { aiInsideDocuments } from './e2e-v2-scenarios.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORPUS = process.env.VOICE_E2E_CORPUS ? path.resolve(process.env.VOICE_E2E_CORPUS) : null;
const CHUNK = 12;
const SHORT_WORDS = 60; // INTRO_VERBATIM_MAX_WORDS: a short email is read in place (B)

let built = null;

async function build() {
  if (built || !CORPUS) return built;
  const jiti = createJiti(import.meta.url, { alias: { '@/lib/server/firebase-admin': path.join(root, 'scripts/stubs/firebase-admin.cjs'), '@/lib/server/google-tokens': path.join(root, 'scripts/stubs/google-tokens.cjs'), '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts/noop.cjs') } });
  const { parseGmailMessage } = await jiti.import(path.join(root, 'src/lib/mail/gmail-message.ts'));
  const { buildReadPlan } = await jiti.import(path.join(root, 'src/lib/agent/read-plan.ts'));
  const { readerText } = await jiti.import(path.join(root, 'src/lib/agent/intro-text.ts'));
  const dirs = fs
    .readdirSync(CORPUS)
    .filter((d) => /^[0-9a-f]{16}$/.test(d) && fs.existsSync(path.join(CORPUS, d, 'meta.json')))
    .sort();
  const threads = [];
  for (const id of dirs) {
    const meta = JSON.parse(fs.readFileSync(path.join(CORPUS, id, 'meta.json'), 'utf8'));
    const ids = (meta.order?.length ? meta.order : fs.readdirSync(path.join(CORPUS, id)).filter((f) => f.endsWith('.gmail.json')).map((f) => f.replace('.gmail.json', ''))).filter((m) => fs.existsSync(path.join(CORPUS, id, `${m}.gmail.json`)));
    const messages = [];
    for (const mid of ids) {
      try {
        const m = parseGmailMessage(JSON.parse(fs.readFileSync(path.join(CORPUS, id, `${mid}.gmail.json`), 'utf8')));
        messages.push({ ...m, threadId: id });
      } catch (e) {
        console.log(`  (skipped ${id}/${mid}: ${e.message})`);
      }
    }
    if (!messages.length) continue;
    messages.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const last = messages[messages.length - 1];
    const thread = { id, subject: last.subject, snippet: last.snippet, lastMessageDate: last.date, participants: [last.from], isRead: true, labels: last.labels ?? ['INBOX'], messages };
    let plan;
    try {
      plan = buildReadPlan(thread, { which: 'latest', tz: 'America/New_York' });
    } catch (e) {
      console.log(`  (no plan for ${id}: ${e.message})`);
      continue;
    }
    const words = plan.words;
    const name = last.from?.name || last.from?.email || '';
    const short = words > 0 && words <= SHORT_WORDS && messages.length === 1;
    const kind = classify(last);
    const quotes = short ? [] : quotesOf(readerText(last));
    const sentences = quotes.length ? quotes.map((q, qi) => ({ text: `Summary point ${qi + 1} (mocked).`, quote: q, messageId: last.id })) : [{ text: 'A placeholder summary: this test mocks the model.' }];
    const summary = short ? null : { sentences, line: 'A placeholder summary.', category: kind === 'personal' ? 'needs_you' : kind === 'promo' || kind === 'newsletter' ? 'noise' : 'fyi', scope: 'latest', messageId: last.id };
    const header = {
      threadId: id,
      from: last.from,
      subject: last.subject,
      date: 0,
      snippet: last.snippet,
      messageCount: messages.length,
      unread: false,
      starred: false,
      hasAttachments: !!last.hasAttachments,
      latestMessageId: last.id,
      inInbox: true,
      wordCount: words,
      hasUnsubscribe: !!last.listUnsubscribe,
      ...(summary?.category === 'noise' ? { category: 'noise' } : {}),
      ...(summary ? { summary } : {}),
      readState: { seen: true, newCount: 0 },
    };
    const said = summary ? `From ${name} — ${summary.sentences.map((x) => x.text).join(' ')}` : null;
    let from = 0;
    const spans = summary ? summary.sentences.map((x) => {
      const at = said.indexOf(x.text, from);
      from = at + x.text.length;
      return [at, from];
    }) : [];
    const intro = summary ? { type: 'speak', kind: 'intro', text: said, ref: { threadId: id }, summary: { ...summary, spans } } : { type: 'reading', plan, startAt: { message: 0, block: 0, sentence: 0 }, reason: 'intro', lead: `From ${name} —` };
    threads.push({ id, thread, plan, header, intro, short, kind, meta, last });
  }
  built = threads;
  return built;
}

/**
 * Quotes as the summarizer would pick them: exact pieces of the text it is given (intro-text readerText —
 * the server keeps only quotes found there): the start of an early, a middle and a late sentence, and a
 * table row as that text writes it ("a | b | c") when there is one.
 */
function quotesOf(text) {
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const sentences = lines.flatMap((l) => (/ \| /.test(l) ? [] : l.match(/[^.!?]+[.!?]*/g) ?? [])).map((x) => x.trim()).filter((x) => x.split(/\s+/).length >= 4);
  const pick = [sentences[0], sentences[Math.floor(sentences.length / 2)], sentences[sentences.length - 1]].filter(Boolean);
  const out = [...new Set(pick)].map((x) => x.split(/\s+/).slice(0, 8).join(' ').replace(/[,;:]$/, ''));
  const row = lines.find((l) => / \| /.test(l) && l.split(' | ').length >= 2);
  if (row) out.push(row.split(' | ').slice(0, 3).join(' | '));
  return out.slice(0, 4);
}

/** A rough kind, for the report and for picking what to read aloud. */
function classify(m) {
  const f = `${m.from?.name ?? ''} ${m.from?.email ?? ''}`.toLowerCase();
  const s = (m.subject || '').toLowerCase();
  if (/amazon/.test(f)) return 'amazon';
  if (/uber/.test(f) && /receipt|order/.test(s)) return 'uber-receipt';
  if (/receipt|order|invoice|funded|purchase/.test(s)) return 'receipt';
  if (/invitation:|invite/.test(s) || m.calendar) return 'invite';
  if (/undeliverable|delivery status/.test(s)) return 'bounce';
  if (m.listUnsubscribe && /%|off|deal|sale|savings|coupon|black friday|free/.test(s)) return 'promo';
  if (m.listUnsubscribe) return 'newsletter';
  return 'personal';
}

const focusEv = (ids, i) => ({ type: 'focus', focus: { folder: 'inbox', threadId: ids[i], queue: ids, index: i, queueSource: 'voice', handled: ids.slice(0, i) } });

function chunkTurns(items, toRead) {
  const ids = items.map((x) => x.id);
  const first = items[0];
  const turns = [{ request: { event: 'open' }, events: [focusEv(ids, 0), { type: 'item', header: first.header }, first.intro, { type: 'turn_done' }] }];
  items.forEach((x, i) => {
    if (toRead.has(x.id) && !x.short) {
      turns.push({ request: { event: 'card_action', voice: { cardAction: { kind: 'read', threadId: x.id } } }, events: [{ type: 'reading', plan: x.plan, startAt: { message: 0, block: 0, sentence: 0 }, reason: 'tool' }, { type: 'turn_done' }] });
      turns.push({ request: { text: 'Who sent this?' }, events: [{ type: 'assistant_text', text: `It is from ${x.last.from?.name || x.last.from?.email || 'the sender'}.`, final: true, threadId: x.id }, { type: 'turn_done' }] });
    }
    const next = items[i + 1];
    if (!next) return;
    turns.push({
      request: { text: 'Go to the next email.' },
      events: [
        { type: 'tool_started', name: 'navigate', label: 'Next email…', threadId: x.id, action: 'next' },
        focusEv(ids, i + 1),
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

/** In the page: the stage's document — leaks, overflow, the facts a receipt must keep. */
function inspect(sel) {
  const doc = document.querySelector(sel);
  const body = doc?.querySelector('[data-doc-body]') ?? doc;
  const text = body ? body.innerText : '';
  const leaks = [];
  if (/https?:\/\/|www\.[a-z0-9-]+\./i.test(text)) leaks.push('raw URL');
  if (/utm_|[?&][a-z_]{2,}=[^\s]/i.test(text)) leaks.push('tracking query');
  if (/[{}]|@media|mso-|font-family\s*:|<\/?[a-z][a-z0-9]*[\s>]|&[a-z]+;|&#\d+;/i.test(text)) leaks.push('markup/CSS/entities');
  if (/^(From|To|Cc|Date|Subject|Sent):\s/m.test(text)) leaks.push('raw header lines');
  if (/\bA table, \d+ rows? by\b/.test(text)) leaks.push('spoken table shape');
  if (/\bButton: /.test(text)) leaks.push('spoken button label');
  if (/[‪-‮⁦-⁩]/.test(text)) leaks.push('bidi control characters');
  if (/�|Ã©|â€/.test(text)) leaks.push('encoding debris');
  const wide = [];
  if (doc) {
    const r = doc.getBoundingClientRect();
    for (const el of doc.querySelectorAll('*')) {
      const b = el.getBoundingClientRect();
      if (b.width > 1 && b.right > r.right + 1 && !el.closest('.fm-rsr, .fm-rtable-x') && getComputedStyle(el).position !== 'fixed') wide.push(`${el.tagName.toLowerCase()} +${Math.round(b.right - r.right)}`);
    }
  }
  return {
    text: text.replace(/\s+/g, ' ').trim(),
    leaks,
    pageOverflow: document.scrollingElement.scrollWidth - innerWidth,
    wide: wide.slice(0, 3),
    primary: [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent.trim()),
    original: !!doc?.querySelector('[data-testid="vf-body-original"], [data-testid="vf-reading-original"]'),
  };
}

export function realMailScenarios({ sleep, waitTrace, turnsDone, shot, trace, sentenceHeardTimes, highlightNeverAhead }) {
  if (!CORPUS) return [];
  return Array.from({ length: 12 }, (_, k) => ({
    id: `v2-real-${k + 1}`,
    ui: 'v2',
    _k: k,
    mail: () => built.slice(k * CHUNK, (k + 1) * CHUNK).map((x) => x.thread),
    turns: () => {
      const items = built.slice(k * CHUNK, (k + 1) * CHUNK);
      return chunkTurns(items, readSet(items));
    },
    title: `v2 on real mail (label corpus), threads ${k * CHUNK + 1}–${(k + 1) * CHUNK}: A/B, C (Show email), Original, D (read) for a few`,
    skip: () => !built || k * CHUNK >= built.length,
    async run({ page, flux, desktop }) {
      const results = [];
      const items = built.slice(k * CHUNK, (k + 1) * CHUNK);
      const toRead = readSet(items);
      const report = [];
      let done = 1;
      for (let i = 0; i < items.length; i++) {
        const x = items[i];
        const tag = `${String(k * CHUNK + i + 1).padStart(3, '0')}-${x.kind}-${x.id}`;
        await waitTrace(page, turnsDone(done), 30_000);
        await sleep(400);
        const row = { id: x.id, kind: x.kind, subject: x.last.subject.slice(0, 70), short: x.short, words: x.plan.words };
        let sel = '[data-voice-document="email"]';
        if (x.short) {
          // B: the short email is shown and read in place; then it stays as the email (with "Original ›").
          await sleep(1200);
          await shot(page, `real-${tag}-b`, desktop);
          const settled = await page.waitForSelector('[data-testid="vf-body-original"]', { timeout: 25_000 }).then(() => true).catch(() => false);
          await sleep(300);
          // After the read in place the stage holds the email itself (EmailBody, with "Original ›"), not the read's plan.
          const after = await page.evaluate(() => ({ plan: !!document.querySelector('[data-plan="1"]'), original: !!document.querySelector('[data-testid="vf-body-original"]'), status: document.querySelector('[data-testid="vf-status"]')?.textContent ?? null, reading: !!document.querySelector('[data-testid="vf-reading"]') }));
          if (!settled) await shot(page, `real-${tag}-b-after`, desktop);
          results.push({ name: `${tag} B: after the read in place, the email stays with "Original ›"`, pass: settled, detail: JSON.stringify(after) });
        } else {
          const show = await page.$('[data-testid="vf-show-email"]');
          if (show) await show.click();
          await page.waitForSelector('[data-voice-document="email"] [data-doc-body]', { timeout: 8000 }).catch(() => undefined);
          await sleep(700);
          await shot(page, `real-${tag}-c`, desktop);
        }
        const d = await page.evaluate(inspect, sel);
        const ai = await page.evaluate(aiInsideDocuments);
        row.c = { leaks: d.leaks, wide: d.wide, pageOverflow: d.pageOverflow, primary: d.primary, ai };
        // Receipts that promise a day keep it; order numbers stay in order (as in the source text).
        const src = `${x.last.body || ''}`;
        // (an Amazon progress tracker's "Ordered · Shipped · Delivered" labels are chrome, not the promise)
        const arriving = /\b(Arriving|Estimated delivery|Delivered (?:today|yesterday|on))\b[^.\n]{0,40}/i.exec(src);
        if (x.kind === 'amazon' && arriving) row.arriving = d.text.includes(arriving[1]) ? 'kept' : `MISSING "${arriving[0].trim().slice(0, 50)}"`;
        const order = /\b\d{3}-\d{7}-\d{7}\b/.exec(src);
        if (order) row.order = d.text.includes(order[0]) ? 'in order' : d.text.includes(order[0].split('-').reverse().join('-')) ? 'REVERSED' : 'not shown';
        const ok = !!d.text && d.leaks.length === 0 && d.wide.length === 0 && d.pageOverflow <= 1 && d.primary.length <= 1 && ai.length === 0 && (!row.arriving || row.arriving === 'kept') && row.order !== 'REVERSED';
        results.push({ name: `${tag} ${x.short ? 'B' : 'C'}: clean text, fits, ≤ 1 primary, no AI text in the email${row.arriving ? `, "${arriving[1]}" ${row.arriving}` : ''}${row.order ? `, order no. ${row.order}` : ''}`, pass: ok, detail: JSON.stringify({ ...row.c, words: x.plan.words, text: d.text.slice(0, 90) }) });
        // Pointing into the email (§12.7.1): each summary sentence's quote (taken from the summarizer's text) marks its passage.
        const qs = (x.header.summary?.sentences ?? []).filter((q) => q.quote);
        if (qs.length) {
          const found = [];
          for (let qi = 0; qi < x.header.summary.sentences.length; qi++) {
            const q = x.header.summary.sentences[qi];
            if (!q.quote) continue;
            if (!desktop) {
              await page.click('[data-testid="vf-summary-chip"]', { timeout: 1200 }).catch(() => undefined);
              await sleep(200);
              await page.click('[data-testid="vf-summary-expand"]', { timeout: 1200 }).catch(() => undefined);
              await sleep(200);
            }
            await page.locator('[data-testid="vf-summary-sentence"]').nth(qi).click({ timeout: 2000 }).catch(() => undefined);
            await sleep(450);
            const marked = await page.evaluate(() => {
              const h = window.CSS?.highlights?.get('vf-passage');
              const r = h ? [...h][0] : null;
              if (!r) return null;
              const el = r.startContainer.parentElement;
              const box = el?.getBoundingClientRect();
              const hidden = !!el?.closest('.fm-rsr') || !box || box.width < 2;
              return { text: r.toString(), hidden };
            });
            // (whitespace ignored: a range across table cells reads "Subtotal$18.98")
            const fold = (t) => t.toLowerCase().replace(/[|\s]+/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—−]/g, '-').replace(/…|\.{2,}/g, '.');
            const ok = !!marked && !marked.hidden && fold(marked.text).includes(fold(q.quote).slice(0, 20));
            found.push(ok ? 'ok' : `MISS "${q.quote.slice(0, 40)}"${marked?.hidden ? ' (marked hidden text)' : ''}`);
            if (qi === 0) await shot(page, `real-${tag}-verify`, desktop);
          }
          row.quotes = found;
          results.push({ name: `${tag} §12.7.1 summary quotes (from the summarizer's text) mark their passage in the shown email`, pass: found.every((f) => f === 'ok'), detail: found.join(' · ') });
          if (!desktop) {
            // back to the email (the chip state) for the next steps
            await page.keyboard.press('Escape').catch(() => undefined);
            await sleep(200);
          }
        }
        // "Original ›": the email as designed, in its sheet.
        const orig = await page.$('[data-testid="vf-body-original"]');
        if (orig) {
          await orig.click();
          const opened = await page.waitForSelector('[data-testid="vf-original-sheet"]', { timeout: 5000 }).then(() => true).catch(() => false);
          await sleep(1400);
          const sheet = await page.evaluate(() => {
            const s = document.querySelector('[data-testid="vf-original-sheet"]');
            const f = s?.querySelector('iframe');
            const h = f ? f.getBoundingClientRect().height : 0;
            const txt = s ? s.innerText.replace(/\s+/g, ' ').length : 0;
            return { frame: !!f, h: Math.round(h), txt, overflow: s ? s.scrollWidth - s.clientWidth : 0 };
          });
          await shot(page, `real-${tag}-original`, desktop);
          row.original = sheet;
          results.push({ name: `${tag} "Original ›" opens the email as designed`, pass: opened && ((sheet.frame && sheet.h > 16) || sheet.txt > 10) && sheet.overflow <= 1, detail: JSON.stringify(sheet) });
          await page.click('[data-testid="vf-original-close"]', { timeout: 2000 }).catch(() => page.keyboard.press('Escape'));
          await sleep(300);
        } else if (!x.short) {
          results.push({ name: `${tag} "Original ›" is offered after the email`, pass: false, detail: 'no Original control' });
        }
        // D: read aloud — the sentence heard is tinted, never ahead of the audio.
        if (toRead.has(x.id) && !x.short) {
          const t0 = await page.evaluate(() => window.__dom.length);
          await page.click('[data-testid="vf-read"]', { timeout: 3000 }).catch(() => undefined);
          done += 1;
          await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 10_000 }).catch(() => undefined);
          await sleep(6500);
          await shot(page, `real-${tag}-d`, desktop);
          const dimAt = await page.evaluate(() => window.__dom.length);
          const r = await page.evaluate((s) => {
            const v = document.querySelector('[data-testid="vf-reading"]');
            const t = v ? v.innerText : '';
            return { state: v?.getAttribute('data-state'), on: v?.querySelector('[data-on]')?.textContent?.slice(0, 80) ?? null, leak: /https?:\/\/|[{}]|utm_|\bA table, \d+ rows? by\b|\bButton: /.test(t), dom: window.__dom.slice(s) };
          }, t0);
          const probe = await page.evaluate(() => window.__voiceProbe());
          const heard = sentenceHeardTimes(await trace(page), probe.audio.schedule);
          const timing = highlightNeverAhead(r.dom, heard);
          row.d = { on: r.on, timing: timing.detail };
          results.push({ name: `${tag} D: read in the reader layout, the sentence heard tinted (a short one may have ended), never ahead`, pass: !r.leak && !/EARLY/.test(timing.detail) && (!!r.on || /^\d+ sentences/.test(timing.detail)), detail: `${JSON.stringify({ on: r.on, leak: r.leak })} · ${timing.detail}` });
          // E′: a question mid-read — the answer in the lane; everything of the email steps back (pictures, tables, chips
          // and codes too), the identity line stays; then "Back to the email —" and the read goes on.
          if (r.state === 'reading') {
            flux.say('Who sent this?', 1000);
            await page.waitForSelector('[data-testid="vf-lane-ai"][data-speaking]', { timeout: 12_000 }).catch(() => undefined);
            await sleep(450);
            await shot(page, `real-${tag}-e2`, desktop);
            const dim = await page.evaluate(() => {
              const body = document.querySelector('[data-testid="vf-reading"] [data-doc-body]');
              const op = (el) => {
                let o = 1;
                for (let e = el; e && e !== document.body; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
                return o;
              };
              const kids = body ? [...body.children].filter((el) => !el.matches('[data-mk="1"], [data-on="1"]') && !el.querySelector('[data-mk="1"], [data-on="1"]') && el.getBoundingClientRect().height > 2) : [];
              const worst = kids.map((el) => ({ tag: `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0].slice(0, 14) : ''}`, o: Math.round(op(el) * 100) / 100 })).sort((a, b) => b.o - a.o)[0] ?? null;
              const id = document.querySelector('[data-testid="vf-identity"]');
              return { worst, identity: id ? Math.round(op(id) * 100) / 100 : null, kinds: [...new Set(kids.map((k) => k.tagName.toLowerCase() + (k.querySelector('img') ? '+img' : '') + (k.querySelector('table') ? '+table' : '')))].join(',') };
            });
            const limit = desktop ? 0.86 : 0.61;
            row.dim = dim;
            results.push({ name: `${tag} E′: while the answer is heard the email steps back (≤ ${limit}) — every kind of block — and the identity stays at 1`, pass: !!dim.worst && dim.worst.o <= limit && dim.identity === 1, detail: JSON.stringify(dim) });
            // (the sampler's history: a short answer can be over, and "Back to the email —" said, before this line runs)
            const back = await page.waitForFunction((from) => window.__dom.slice(from).some((d) => /Back to the email/.test(d.onText ?? '')), dimAt, { timeout: 15_000 }).then(() => true).catch(() => false);
            await sleep(1500);
            const resumed = await page.evaluate(() => document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state'));
            results.push({ name: `${tag} E′ → "Back to the email —", the read goes on`, pass: back && resumed === 'reading', detail: JSON.stringify({ back, resumed }) });
            done += 1;
          }
          flux.say('Stop.', 600);
          await sleep(1600);
        }
        report.push(row);
        if (i < items.length - 1) {
          flux.say('Go to the next email.', 1100);
          done += 1;
        }
      }
      fs.writeFileSync(path.join(process.env.VOICE_E2E_SHOTS || '.', `real-report-${k + 1}-${desktop ? 'desk' : 'phone'}.json`), JSON.stringify(report, null, 1));
      return results;
    },
  }));
}

/** Which threads of a chunk are also read aloud: VOICE_E2E_CORPUS_READ, else the first of each kind. */
function readSet(items) {
  const asked = (process.env.VOICE_E2E_CORPUS_READ || '').split(',').filter(Boolean);
  if (asked.length) return new Set(items.filter((x) => asked.includes(x.id)).map((x) => x.id));
  const seen = new Set();
  const out = new Set();
  for (const x of items) {
    if (x.short || seen.has(x.kind)) continue;
    if (['amazon', 'uber-receipt', 'receipt', 'personal', 'newsletter', 'invite'].includes(x.kind)) {
      seen.add(x.kind);
      out.add(x.id);
    }
  }
  return out;
}

export async function prepareRealMail() {
  await build();
}
