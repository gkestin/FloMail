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
 * pixel never reaches the DOM; cid images resolve; the paper behind a designed email's first text is light
 * (the page colour never comes from a dark box halfway down — fx:07).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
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

/** Mean WCAG luminance of a small 8-bit PNG screenshot (RGB or RGBA; any filter, no interlace). */
function meanLuminance(png) {
  let at = 8;
  let width = 0;
  let height = 0;
  let bpp = 4;
  let depth = 8;
  const idat = [];
  while (at < png.length) {
    const len = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      bpp = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0;
    } else if (type === 'IDAT') idat.push(data);
    at += 12 + len;
  }
  if (!bpp || depth !== 8 || png[28] !== 0) throw new Error('unexpected PNG format');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c;
      const pr = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      px[y * stride + x] = (v + [0, a, b, (a + b) >> 1, pr][f]) & 255;
    }
  }
  const ch = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  let sum = 0;
  for (let i = 0; i < width * height; i++) sum += 0.2126 * ch(px[i * bpp]) + 0.7152 * ch(px[i * bpp + 1]) + 0.0722 * ch(px[i * bpp + 2]);
  return sum / (width * height);
}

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
  // our own head: the CSP meta and <base target="_blank"> (no href; CSP base-uri 'none')
  const scanned = inner.html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '').replace('<base target="_blank">', '');
  const bad = /\son[a-z]+=|javascript:|<iframe|<object|<embed|<form|<svg|<math|<base\s|http-equiv="refresh"/i.exec(scanned);
  check('no handlers / script URLs / frames / forms / svg / base / refresh in the frame', !bad, bad ? JSON.stringify(scanned.slice(Math.max(0, bad.index - 80), bad.index + 80)) : '');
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

console.log('▶ links are checked before the images finish loading (fx:23)');
{
  // the map image is never answered: the frame's load event never fires, as on a slow proxy
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.route(/slow-map/, () => {});
  const page = await ctx.newPage();
  await page.goto(`${server.url}/dev/render-lab?id=${encodeURIComponent('fx:23-link-before-slow-image')}&solo=thread&w=390&token=${token}`);
  await page.waitForFunction(() => window.__fmLab?.ready === true, null, { timeout: 180_000 });
  await page.waitForSelector('iframe[data-testid="fm-email-frame"]', { timeout: 30_000 });
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const a = await f.waitForSelector('a[data-fm-suspicious]', { timeout: 30_000 });
  await page.waitForTimeout(300);
  const state = await f.evaluate(() => document.readyState);
  check('the frame is still waiting for its image (no load event yet)', state !== 'complete', state);
  check('its clicks are already wired', await f.evaluate(() => document.documentElement.hasAttribute('data-fm-wired')));
  const h = await page.$eval('iframe[data-testid="fm-email-frame"]', (e) => e.getBoundingClientRect().height);
  check('…and it is already sized to its content (not stuck at its first height)', h > 160, String(h));
  await a.click();
  await page.waitForTimeout(300);
  check('a mismatched link is checked before the frame has loaded', !!(await page.$('[role="dialog"][aria-label="Check this link"]')));
  await ctx.close();
}

console.log('▶ desktop pane: the sender\'s phone breakpoints are judged against a desktop window (fx:22)');
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${server.url}/dev/render-lab?id=${encodeURIComponent('fx:22-partial-dark-styles')}&solo=thread&w=640&token=${token}`);
  await page.waitForFunction(() => window.__fmLab?.ready === true, null, { timeout: 180_000 });
  await page.waitForSelector('iframe[data-testid="fm-email-frame"]', { timeout: 30_000 });
  await page.waitForTimeout(900);
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const pad = await f.evaluate(() => getComputedStyle(document.querySelector('.panel')).paddingTop);
  check('a 640 px pane on a desktop window keeps the desktop layout (no max-width:600px rules)', pad === '24px', pad);
  await ctx.close();
  const phone = await open('fx:22-partial-dark-styles');
  const fp = await (await phone.page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const padPhone = await fp.evaluate(() => getComputedStyle(document.querySelector('.panel')).paddingTop);
  check('…and a phone still gets the phone layout', padPhone === '16px', padPhone);
  await phone.ctx.close();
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

console.log('▶ the page colour never comes from a dark box halfway down (fx:07, paper)');
for (const scheme of ['light', 'dark']) {
  const { ctx, page } = await open('fx:07-dark-text-no-bg', 390, scheme);
  const frame = await page.$('iframe[data-testid="fm-email-frame"]');
  const f = await frame.contentFrame();
  // the first visible text, its box, and the first opaque background behind it (up to the root)
  const first = await f.evaluate(() => {
    const lum = (c) => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(c);
      const ch = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
      return 0.2126 * ch(+m[1]) + 0.7152 * ch(+m[2]) + 0.0722 * ch(+m[3]);
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n = walker.nextNode();
    while (n && !(n.nodeValue.trim() && n.parentElement.getClientRects().length)) n = walker.nextNode();
    if (!n) return null;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    let bg = 'rgb(255, 255, 255)';
    for (let e = n.parentElement; e; e = e.parentElement) {
      const b = getComputedStyle(e).backgroundColor;
      if (b && !/rgba\(0, 0, 0, 0\)|transparent/.test(b)) {
        bg = b;
        break;
      }
    }
    return { text: n.nodeValue.trim().slice(0, 12), bg, lum: lum(bg), right: r.right, mid: r.top + r.height / 2 };
  });
  check(`fx_07 (${scheme} OS): the style backdrop under the first text is light`, !!first && first.lum >= 0.4, JSON.stringify(first));
  if (first) {
    // the pixels: just after the first line's text, and in the inset beside it
    const box = await frame.boundingBox();
    const at = [box.x + Math.min(first.right + 8, box.width - 4), box.x + 3];
    const lums = [];
    for (const x of at) lums.push(meanLuminance(await page.screenshot({ clip: { x, y: box.y + first.mid - 1, width: 2, height: 2 } })));
    check(`fx_07 (${scheme} OS): the paper behind the first line is light in pixels`, lums.every((l) => l >= 0.4), JSON.stringify(lums.map((l) => +l.toFixed(3))));
  }
  await ctx.close();
}

console.log('▶ a wide data table scrolls on its own; the notice above it is not zoomed (fx:24)');
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${server.url}/dev/render-lab?id=${encodeURIComponent('fx:24-bounce-wide-table')}&solo=thread&w=760&token=${token}`);
  await page.waitForFunction(() => window.__fmLab?.ready === true, null, { timeout: 180_000 });
  await page.waitForSelector('iframe[data-testid="fm-email-frame"]', { timeout: 30_000 });
  await page.waitForTimeout(900);
  const f = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const m = await f.evaluate(() => {
    const box = document.querySelector('table.hops')?.parentElement;
    return { zoom: parseFloat(document.body.style.zoom || '1'), boxed: !!box?.hasAttribute('data-fm-scroll'), scrolls: box ? box.scrollWidth > box.clientWidth : false, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
  });
  check('the hops table is in its own scrolling box', m.boxed && m.scrolls, JSON.stringify(m));
  check('the message is not zoomed for it (desktop pane, 548 px notice)', m.zoom === 1, String(m.zoom));
  check('the frame itself does not scroll sideways', m.sw <= m.cw + 8, `${m.sw} > ${m.cw}`);
  await ctx.close();
  const phone = await open('fx:24-bounce-wide-table');
  const fp = await (await phone.page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
  const zp = await fp.evaluate(() => parseFloat(document.body.style.zoom || '1'));
  check('on a phone the notice is zoomed only for its own 548 px (not to the floor)', zp > 0.6, String(zp));
  await phone.ctx.close();
}

console.log('▶ partial dark styles under a dark OS (fx:22)');
{
  const { ctx, page } = await open('fx:22-partial-dark-styles', 390, 'dark');
  const frame = await page.$('iframe[data-testid="fm-email-frame"]');
  const f = await frame.contentFrame();
  const paper = await f.evaluate(() => ({ theme: document.body.className, panel: getComputedStyle(document.querySelector('.panel') || document.body).backgroundColor }));
  check('designed mail is on paper by default', /fm-paper/.test(paper.theme), paper.theme);
  check("the sender's dark media query does not fire on paper, even with a dark OS", paper.panel === 'rgb(191, 227, 255)', paper.panel);
  const dark = await page.$('button:has-text("Dark")');
  if (dark) {
    await dark.click();
    await page.waitForTimeout(700);
    const f2 = await (await page.$('iframe[data-testid="fm-email-frame"]')).contentFrame();
    const sender = await f2.evaluate(() => ({ theme: document.body.className, panel: getComputedStyle(document.querySelector('.panel') || document.body).backgroundColor }));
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
