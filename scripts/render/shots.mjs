/**
 * Batch screenshots + scorecards for the render lab (docs/RENDERING.md §9).
 *
 *   node scripts/render/shots.mjs                       fixtures (synthetic) → scripts/render/out/ (git-ignored)
 *   RENDER_CORPUS=1 node scripts/render/shots.mjs       + the local corpus (.render-corpus/) → .render-corpus/_shots/
 *   RENDER_ONLY=newsletter                              ids containing a string
 *   RENDER_IDS=<id>,<id>                                exactly these ids (corpus thread ids or fx:<name>)
 *   RENDER_PANES=thread,card,reading                    panes (default all three)
 *   RENDER_URL=http://localhost:3000                    reuse a running dev server
 *
 * Every message × pane × viewport (phone 390×844, desktop 1280×800) × email theme (dark = the app's
 * default for that email, light = paper). Writes PNGs and scorecard.json:
 *   visual: horizontal overflow at the pane width, zoom applied, smallest effective font, low-contrast
 *           text in dark themes, broken images, data tables boxed to scroll on their own, load time;
 *   voice:  URLs / e-mail addresses / markup / header lines / boilerplate words in the spoken script,
 *           sentence lengths, number of skipped blocks by zone.
 * Real mail never leaves the machine: corpus output goes to .render-corpus/_shots (git-ignored).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startNextDev } from '../voice/e2e-server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORPUS = process.env.RENDER_CORPUS === '1';
const OUT = CORPUS ? path.join(root, '.render-corpus', '_shots') : path.join(root, 'scripts', 'render', 'out');
fs.mkdirSync(OUT, { recursive: true });
const ONLY = process.env.RENDER_ONLY;
const IDS = process.env.RENDER_IDS ? new Set(process.env.RENDER_IDS.split(',').map((x) => x.trim()).filter(Boolean)) : null;
const PANES = (process.env.RENDER_PANES || 'thread,card,reading').split(',');
const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
].filter((v) => !process.env.RENDER_VIEWPORTS || process.env.RENDER_VIEWPORTS.split(',').includes(v.name));
const THEMES = (process.env.RENDER_THEMES || 'dark,light').split(',');
const token = crypto.randomBytes(16).toString('hex');
process.env.RENDER_LAB_LOCAL_TOKEN = token;

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'flomail-render-'));
const server = process.env.RENDER_URL ? { url: process.env.RENDER_URL, stop: () => undefined } : await startNextDev(work, '/dev/render-lab');
const browser = await chromium.launch();

async function list() {
  const res = await fetch(`${server.url}/api/dev/render-corpus`, { headers: { 'x-render-lab-token': token } });
  const data = await res.json();
  const ids = data.fixtures.map((f) => `fx:${f}`);
  if (CORPUS) ids.push(...data.corpus.map((c) => c.id));
  if (IDS) return ids.filter((id) => IDS.has(id));
  return ids.filter((id) => !ONLY || id.includes(ONLY) || (CORPUS && data.corpus.find((c) => c.id === id && `${c.subject} ${c.from}`.toLowerCase().includes(ONLY.toLowerCase()))));
}

const VOICE_CHECKS = [
  ['url', /\bhttps?:\/\/|\bwww\.[a-z]/i],
  ['email address', /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/],
  ['markup', /<\/?[a-z][^>]*>|&[a-z]+;|&#\d+;|\{[^}]*:[^}]*\}|\bmso-|\bstyle=/i],
  ['header line', /^(from|to|cc|bcc|sent|date|subject)\s*:/i],
  ['boilerplate', /\bunsubscribe\b|\bview (it )?(in|on) (your )?browser\b|\ball rights reserved\b|\bprivacy policy\b|\bsent from my\b|\bget outlook for\b|\bconfidential(ity)?\b.*\bintended\b|\byou('re| are) receiving this\b/i],
  ['quoted text', /^>|\bwrote:\s*$/i],
  ['qp/encoding debris', /=[0-9A-F]{2}|Ã.|â€|�/],
];

function voiceScore(plan) {
  const issues = [];
  let sentences = 0;
  let longest = 0;
  for (const m of plan.messages)
    for (const b of m.blocks)
      for (const s of b.sentences) {
        sentences++;
        longest = Math.max(longest, s.length);
        for (const [name, re] of VOICE_CHECKS) {
          if (name === 'url' && b.kind === 'paragraph' && /https?:\/\//.test(s)) {
            issues.push({ check: 'url (said as "there\'s a link")', text: s.slice(0, 120) });
            continue;
          }
          if (re.test(s)) issues.push({ check: name, text: s.slice(0, 120) });
        }
      }
  return { words: plan.words, sentences, longest, issues };
}

async function frameMetrics(page) {
  return page.evaluate(() => {
    const out = [];
    for (const f of document.querySelectorAll('iframe[data-testid="fm-email-frame"]')) {
      const doc = f.contentDocument;
      if (!doc?.body) continue;
      const zoom = parseFloat(doc.body.style.zoom || '1') || 1;
      const overflow = doc.documentElement.scrollWidth > f.clientWidth + 2 && getComputedStyle(doc.documentElement).overflowX !== 'hidden';
      let minFont = 99;
      let lowContrast = 0;
      let checked = 0;
      const lum = (c) => {
        const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
        if (!m) return null;
        const ch = (v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return { l: 0.2126 * ch(+m[1]) + 0.7152 * ch(+m[2]) + 0.0722 * ch(+m[3]), a: m[4] === undefined ? 1 : +m[4] };
      };
      const theme = f.closest('[data-theme]')?.getAttribute('data-theme');
      const baseBg = theme === 'paper' ? { l: 1, a: 1 } : { l: 0.0065, a: 1 };
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode()) && checked < 400) {
        if (!n.nodeValue.trim()) continue;
        const el = n.parentElement;
        if (!el || !el.getClientRects().length) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        checked++;
        minFont = Math.min(minFont, parseFloat(cs.fontSize) * zoom);
        const fg = lum(cs.color);
        let bg = null;
        for (let e = el; e && e !== doc.documentElement; e = e.parentElement) {
          const b = lum(getComputedStyle(e).backgroundColor);
          if (b && b.a > 0.5) {
            bg = b;
            break;
          }
          if (getComputedStyle(e).backgroundImage !== 'none') {
            bg = 'image';
            break;
          }
        }
        if (bg === 'image' || !fg) continue;
        const b = bg ?? baseBg;
        const ratio = (Math.max(fg.l, b.l) + 0.05) / (Math.min(fg.l, b.l) + 0.05);
        // Designed mail on paper keeps its own grey labels (as Gmail does): only near-invisible text counts there.
        if (ratio < (theme === 'paper' ? 2 : 3)) lowContrast++;
      }
      const imgs = [...doc.images];
      out.push({
        theme,
        zoom,
        overflow,
        minFont: minFont === 99 ? null : Math.round(minFont * 10) / 10,
        lowContrast,
        textNodes: checked,
        images: imgs.length,
        broken: imgs.filter((i) => i.complete && i.naturalWidth === 0 && i.getAttribute('src')).length,
        height: f.clientHeight,
        // wide data tables given their own sideways-scrolling box (EmailFrame, docs/RENDERING.md §7.8)
        scrollBoxes: doc.querySelectorAll('[data-fm-scroll]').length,
      });
    }
    return out;
  });
}

process.on('exit', () => server.stop());
const ids = await list();
const scorecard = {};
console.log(`${ids.length} messages × ${PANES.length} panes × ${VIEWPORTS.length} viewports × ${THEMES.length} themes → ${path.relative(root, OUT)}`);
for (const id of ids) {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_');
  scorecard[id] = { visual: [], voice: null };
  for (const vp of VIEWPORTS) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.name === 'phone' ? 2 : 1, colorScheme: 'dark' });
    const page = await ctx.newPage();
    for (const theme of THEMES) {
      for (const pane of PANES) {
        if (pane !== 'thread' && theme === 'light') continue; // the voice screen is dark-only
        const w = pane === 'thread' ? (vp.name === 'phone' ? vp.width : 800) : Math.min(vp.width, 430);
        const themeParam = theme === 'light' ? 'paper' : 'auto';
        const url = `${server.url}/dev/render-lab?id=${encodeURIComponent(id)}&solo=${pane}&w=${w}&theme=${themeParam}&token=${token}`;
        const t0 = Date.now();
        try {
          await page.goto(url, { waitUntil: 'domcontentloaded' });
          // The first page of each pane compiles on demand (webpack in a worktree on a busy box: slow).
          await page.waitForFunction(() => window.__fmLab?.ready === true, null, { timeout: 180_000 });
        } catch (e) {
          console.log(`  ${id} ${pane} ${vp.name} ${theme}: not ready (${String(e.message).split('\n')[0]})`);
          scorecard[id].failed = [...(scorecard[id].failed || []), `${pane}/${vp.name}/${theme}`];
          continue;
        }
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
        await page.addStyleTag({ content: 'nextjs-portal, [data-nextjs-toast], [data-next-badge-root] { display: none !important; }' }).catch(() => undefined);
        // every image decoded and painted before the shot (images are decoding="async": a screenshot taken
        // right after load can show their boxes empty)
        await page
          .evaluate(async () => {
            const imgs = [...document.querySelectorAll('iframe[data-testid="fm-email-frame"]')].flatMap((f) => [...(f.contentDocument?.images || [])]);
            await Promise.race([Promise.all(imgs.map((i) => (i.complete && i.naturalWidth ? i.decode().catch(() => undefined) : undefined))), new Promise((r) => setTimeout(r, 8000))]);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          })
          .catch(() => undefined);
        await page.waitForTimeout(400);
        const ms = Date.now() - t0;
        const el = await page.$('[data-testid="lab-solo"]');
        const file = path.join(OUT, `${safe}__${pane}__${vp.name}__${theme}.png`);
        if (el) await el.screenshot({ path: file });
        if (pane === 'thread') scorecard[id].visual.push({ viewport: vp.name, theme, ms, frames: await frameMetrics(page) });
        if (!scorecard[id].voice && pane === 'thread') {
          const plan = await page.evaluate(() => window.__fmLab?.plan);
          if (plan) scorecard[id].voice = voiceScore(plan);
        }
      }
    }
    await ctx.close();
  }
  const v = scorecard[id].visual.flatMap((x) => x.frames);
  const flags = [
    ...v.filter((f) => f.overflow).map(() => 'overflow'),
    ...v.filter((f) => f.minFont !== null && f.minFont < 9).map((f) => `tiny text ${f.minFont}px`),
    ...v.filter((f) => f.lowContrast > 0).map((f) => `low contrast ×${f.lowContrast} (${f.theme})`),
    ...v.filter((f) => f.broken > 0).map((f) => `broken images ×${f.broken}`),
    ...(scorecard[id].voice?.issues || []).map((i) => `voice: ${i.check}`),
    ...(scorecard[id].failed || []).map((f) => `not rendered: ${f}`),
  ];
  scorecard[id].flags = [...new Set(flags)];
  console.log(`${id}  ${scorecard[id].flags.length ? scorecard[id].flags.join(' · ') : 'ok'}`);
}
fs.writeFileSync(path.join(OUT, 'scorecard.json'), JSON.stringify(scorecard, null, 1));
await browser.close();
server.stop();
console.log(`scorecard: ${path.relative(root, path.join(OUT, 'scorecard.json'))}`);
