/**
 * Browser half of the render tests (docs/RENDERING.md §10): the real EmailFrame in Chromium, on the
 * synthetic fixtures, through the dev lab.
 *
 *   node scripts/render/e2e-render.mjs          (RENDER_URL=http://localhost:3000 to reuse a server)
 *
 * Asserts: no script runs from any fixture (no dialog, no console marker); the frame is sandboxed
 * without allow-scripts and carries a deny-by-default CSP; nothing executable survives in the frame
 * DOM; no fixed/sticky positioning; quotes are collapsed behind "•••" and expand on click; designed
 * mail fits a 390 px phone without horizontal overflow (zoom); link mismatch is flagged; the tracking
 * pixel never reaches the DOM; cid images resolve.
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
const token = crypto.randomBytes(16).toString('hex');
process.env.RENDER_LAB_LOCAL_TOKEN = token;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'flomail-render-e2e-'));
const server = process.env.RENDER_URL ? { url: process.env.RENDER_URL, stop: () => undefined } : await startNextDev(work, '/dev/render-lab');
const browser = await chromium.launch();
let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fails.push(name);
    console.log(`  FAIL  ${name} ${detail}`);
  }
};

async function open(id, w = 390, colorScheme = 'light') {
  const ctx = await browser.newContext({ viewport: { width: w, height: 844 }, colorScheme });
  const page = await ctx.newPage();
  const dialogs = [];
  page.on('dialog', async (d) => {
    dialogs.push(d.message());
    await d.dismiss();
  });
  await page.goto(`${server.url}/dev/render-lab?id=${encodeURIComponent(id)}&solo=thread&w=${w}&token=${token}`);
  await page.waitForFunction(() => window.__fmLab?.ready === true, null, { timeout: 180_000 });
  await page.waitForSelector('iframe[data-testid="fm-email-frame"], [data-testid="fm-plain"], [data-testid="fm-reaction"]', { timeout: 30_000 });
  await page.waitForTimeout(900);
  return { ctx, page, dialogs };
}

console.log('▶ hostile HTML (fx:11)');
{
  const { ctx, page, dialogs } = await open('fx:11-broken-hostile');
  const frame = await page.$('iframe[data-testid="fm-email-frame"]');
  const sandbox = await frame.getAttribute('sandbox');
  check('sandbox has no allow-scripts', !/allow-scripts/.test(sandbox || ''), sandbox);
  check('sandbox keeps the frame same-origin only for sizing', /allow-same-origin/.test(sandbox || ''));
  const srcdoc = await frame.getAttribute('srcdoc');
  check('CSP default-src none in the document', /Content-Security-Policy" content="default-src 'none'/.test(srcdoc));
  check('no dialog fired', dialogs.length === 0, JSON.stringify(dialogs));
  const inner = await (await frame.contentFrame()).evaluate(() => {
    const html = document.documentElement.outerHTML;
    const fixed = [...document.querySelectorAll('*')].filter((e) => ['fixed', 'sticky'].includes(getComputedStyle(e).position)).length;
    return { html, fixed, scripts: document.scripts.length };
  });
  check('no script elements', inner.scripts === 0);
  check('no handlers / script URLs / frames / forms / svg / base / refresh in the frame', !/\son[a-z]+=|javascript:|<iframe|<object|<embed|<form|<svg|<math|<base\s|http-equiv="refresh"/i.test(inner.html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')));
  check('nothing is fixed or sticky (cannot overlay the app)', inner.fixed === 0, String(inner.fixed));
  check('no @import or remote stylesheet', !/@import|<link/i.test(inner.html));
  await ctx.close();
}

console.log('▶ quotes (fx:02)');
{
  const { ctx, page } = await open('fx:02-gmail-reply-chain');
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const hidden = await f.evaluate(() => getComputedStyle(document.querySelector('[data-fm-zone="quote"]')).display === 'none');
  check('quoted history collapsed', hidden);
  check('"•••" chip present', !!(await f.$('.fm-chip')));
  await f.click('.fm-chip');
  await page.waitForTimeout(200);
  check('chip expands the quote', await f.evaluate(() => getComputedStyle(document.querySelector('[data-fm-zone="quote"]')).display !== 'none'));
  await ctx.close();
}

console.log('▶ designed newsletter at 390 px (fx:06)');
{
  const { ctx, page } = await open('fx:06-newsletter-layout');
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const m = await f.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, imgs: [...document.images].map((i) => i.getAttribute('src') || i.getAttribute('data-fm-blocked') || '') }));
  check('no horizontal overflow at phone width', m.sw <= m.cw + 2, `${m.sw} > ${m.cw}`);
  check('tracking pixel never reaches the DOM', !m.imgs.some((s) => /open\.beanmail/.test(s)));
  check('preheader hidden', await f.evaluate(() => [...document.querySelectorAll('[data-fm-zone="preheader"]')].every((e) => getComputedStyle(e).display === 'none')));
  check('paper theme for designed mail', (await page.$eval('[data-theme]', (e) => e.getAttribute('data-theme'))) === 'paper');
  await ctx.close();
}

console.log('▶ fixed-width promo zooms to fit (fx:16)');
{
  const { ctx, page } = await open('fx:16-images-only-promo');
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const z = await f.evaluate(() => parseFloat(document.body.style.zoom || '1'));
  check('zoom applied below 1', z < 1, String(z));
  await ctx.close();
}

console.log('▶ links (fx:13)');
{
  const { ctx, page } = await open('fx:13-link-mismatch');
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const a = await f.$('a[data-fm-suspicious]');
  check('mismatched link flagged', !!a);
  const rel = await f.$eval('a', (x) => x.getAttribute('rel'));
  check('links open with noopener noreferrer', /noopener/.test(rel) && /noreferrer/.test(rel));
  await a.click();
  await page.waitForTimeout(200);
  check('a warning shows the real destination before opening', !!(await page.$('[role="dialog"][aria-label="Check this link"]')));
  await ctx.close();
}

console.log('▶ cid image (fx:04) and conversational dark theme (fx:07 forced native)');
{
  const { ctx, page } = await open('fx:04-apple-forward-cid');
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  await page.waitForTimeout(500);
  const src = await f.$eval('img', (i) => i.getAttribute('src') || '');
  check('cid: image resolved', /^(data:image|blob:)/.test(src), src.slice(0, 40));
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(`${server.url}/dev/render-lab?id=fx:07-dark-text-no-bg&solo=thread&w=390&theme=native&token=${token}`);
  await page.waitForFunction(() => window.__fmLab?.ready === true, null, { timeout: 180_000 });
  await page.waitForTimeout(900);
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const low = await f.evaluate(() => {
    const lum = (c) => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(c);
      const ch = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
      return 0.2126 * ch(+m[1]) + 0.7152 * ch(+m[2]) + 0.0722 * ch(+m[3]);
    };
    const bgOf = (e) => {
      for (; e; e = e.parentElement) {
        const b = getComputedStyle(e).backgroundColor;
        if (b && !/rgba\(0, 0, 0, 0\)|transparent/.test(b)) return lum(b);
      }
      return lum('rgb(19,19,22)');
    };
    let bad = 0;
    for (const el of document.querySelectorAll('p, li, td, span, font, div')) {
      if (!el.textContent.trim() || el.children.length > 3) continue;
      const fg = lum(getComputedStyle(el).color);
      const bg = bgOf(el);
      if ((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) < 3) bad++;
    }
    return bad;
  });
  check('dark text on no background is readable in the dark theme', low === 0, `${low} low-contrast elements`);
  await ctx.close();
}

console.log('▶ partial dark styles under a dark OS (fx:22)');
{
  const { ctx, page } = await open('fx:22-partial-dark-styles', 390, 'dark');
  const frame = await page.$('iframe[data-testid="fm-email-frame"]');
  const f = await frame.contentFrame();
  const paper = await f.evaluate(() => ({ theme: document.body.className, panel: getComputedStyle(document.querySelector('[data-test="panel"]') || document.body).backgroundColor }));
  check('designed mail is on paper by default', /fm-paper/.test(paper.theme), paper.theme);
  check("the sender's dark media query does not fire on paper, even with a dark OS", paper.panel === 'rgb(191, 227, 255)', paper.panel);
  const dark = await page.$('button:has-text("Dark")');
  if (dark) {
    await dark.click();
    await page.waitForTimeout(700);
    const f2 = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
    const sender = await f2.evaluate(() => ({ theme: document.body.className, panel: getComputedStyle(document.querySelector('[data-test="panel"]') || document.body).backgroundColor }));
    check('"Dark" uses the sender\'s own dark styles', /fm-sender/.test(sender.theme) && sender.panel === 'rgb(11, 31, 58)', JSON.stringify(sender));
  } else check('"Dark" button present', false);
  await ctx.close();
}

console.log('▶ reaction (fx:21)');
{
  const { ctx, page } = await open('fx:21-gmail-reaction');
  const chip = await page.$('[data-testid="fm-reaction"]');
  check('a Gmail reaction shows as a chip, not as an email', !!chip && !(await page.$('iframe[data-testid="fm-email-frame"]')));
  await ctx.close();
}

await browser.close();
server.stop();
console.log(`\n${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
