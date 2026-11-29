/**
 * The visual render of an HTML email (docs/RENDERING.md §7) — BROWSER ONLY (DOMPurify on the real
 * DOM). Input: the analyzer's annotated HTML (zones marked) and the email's own CSS. Output: a
 * complete srcdoc for a sandboxed iframe (no scripts; CSP default-src 'none').
 *
 * Every rewrite happens INSIDE DOMPurify's hooks, on nodes, never on the sanitized string
 * (post-sanitize string rewriting is what broke Tuta / Skiff): image URLs through the proxy or held
 * back, cid: images resolved, links opened safely with their real destination as the tooltip,
 * colours adapted for the dark theme where the mode asks for it.
 */
import DOMPurify from 'dompurify';
import { adaptBackground, adaptText, luminance, parseColor, readableOn, type RGBA } from './color';
import { sanitizeDeclarations, sanitizeStylesheet, type DeclTransform } from './css';
import { linkInfo } from './links';

/**
 * native   — conversational mail in the app's dark theme (colours adapted)
 * paper    — designed mail as designed, on a light card (Gmail web's choice)
 * sender   — designed mail that ships its own dark styles (prefers-color-scheme), shown dark
 * recolor  — designed mail recoloured for dark on request (Outlook-style; images untouched)
 */
export type FrameTheme = 'native' | 'paper' | 'sender' | 'recolor';

export interface VisualOptions {
  theme: FrameTheme;
  /** load: remote images through `imageUrl`; block: held back (a "Show images" bar is shown). */
  images: 'load' | 'block';
  imageUrl: (url: string) => string;
  /** cid: → a data:/blob: URL when known now (others are resolved after load by the frame). */
  cid: (contentId: string) => string | null;
  /** Remote images load straight from the sender (render lab without a proxy). CSP then allows https:. */
  directImages?: boolean;
  lang?: string;
  rtl?: boolean;
  /**
   * The app's origin for the CSP's img-src (proxied images). `'self'` inside an about:srcdoc frame is
   * not resolved the same way by every engine (WebKit in the iOS shell); an explicit origin is.
   */
  imageOrigin?: string;
  /** The window width the email's width media queries are judged against (desktop); unset: the frame's own. */
  viewport?: number;
}

/** The only data-fm-* attributes that may enter the frame: the analyzer's (senders' are stripped in clean()). */
const ANALYZER_ATTRS = new Set(['data-fm-zone', 'data-fm-body', 'data-fm-button']);
/** Set by the hooks below, never taken from the input. */
const HOOK_ATTRS = ['data-fm-suspicious', 'data-fm-blocked', 'data-fm-cid'];

/** A URL placed inside url("…"): no quote, backslash or newline can end the string. */
function cssString(u: string): string {
  return u.replace(/["\\\n\r]/g, (c) => encodeURIComponent(c));
}

export interface VisualResult {
  srcdoc: string;
  /** Remote images held back. */
  blockedImages: number;
  /** cid: images still to resolve (data-fm-cid on the img). */
  pendingCids: string[];
  /** Links whose visible text names a different site than the destination. */
  suspicious: number;
}

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;

export function baseCss(theme: FrameTheme): string {
  const common = `
html,body{margin:0;padding:0;height:auto!important;min-height:0!important}
body{-webkit-text-size-adjust:100%;text-size-adjust:100%;overflow-wrap:break-word;word-wrap:break-word}
img[data-fm-blocked],img[data-fm-cid]{background:rgba(127,127,127,.12);min-width:24px;min-height:24px}
pre{white-space:pre-wrap!important;overflow-wrap:anywhere}
:where([data-fm-button]){display:inline-block;box-sizing:border-box;max-width:100%}
[data-fm-zone=preheader]{display:none!important}
body:not(.fm-show-quote) [data-fm-zone=quote]{display:none!important}
.fm-chip{display:inline-flex;align-items:center;gap:6px;margin:10px 0 4px;padding:2px 10px;height:20px;border-radius:10px;font:600 13px/20px ${FONT};letter-spacing:1px;cursor:pointer;border:0}
`;
  if (theme === 'native') {
    return `${common}
:root{color-scheme:dark!important}
html,body{background:transparent}
body{color:#e6e6e8;font:15px/1.55 ${FONT};padding:2px 0 4px}
a{color:#7cb4ff}
blockquote{margin:8px 0;padding:0 0 0 12px;border-left:2px solid rgba(255,255,255,.2);color:rgba(230,230,232,.78)}
hr{border:0;border-top:1px solid rgba(255,255,255,.12)}
img{max-width:100%}
table{border-collapse:collapse;max-width:100%}
td,th{border-color:rgba(255,255,255,.14)}
div,p,blockquote,table,td,section,article,header,footer,ul,ol,li{min-width:0!important}
/* a long link in a cell, and Outlook link-preview cards, may break anywhere; figures never do (a wide table scrolls) */
td a,th a,[class^=LPBorder] td{overflow-wrap:anywhere}
div,p,blockquote,table,section,article{max-width:100%!important}
[data-fm-zone=signature],[data-fm-zone=mua]{opacity:.62;font-size:.92em}
[data-fm-zone=quote]{opacity:.9}
[data-fm-zone=forward] blockquote,blockquote[data-fm-zone=forward]{color:inherit;opacity:1;border-left-color:rgba(124,180,255,.45)}
.fm-chip{background:rgba(255,255,255,.1);color:rgba(255,255,255,.75)}
p.MsoNormal,li.MsoNormal,div.MsoNormal{margin:0}
`;
  }
  // Designed mail keeps its images as sized: no percentage max-width inside layout tables (it lets an
  // auto-width cell collapse to 0 — a logo or icon vanishes) and a height attribute is honoured (an icon
  // sized by height alone stays that size, as in Gmail). Loose images still fit; the frame zooms to fit
  // and gives a shrunk image its aspect ratio back.
  const designedImages = 'img:not(td img){max-width:100%}';
  if (theme === 'sender') {
    return `${common}
${designedImages}
:root{color-scheme:dark!important}
.fm-chip{background:rgba(127,127,127,.25);color:inherit}
`;
  }
  // paper / recolor: the email as designed (recolor adapts its colours in the hooks); a small inset so
  // text never touches the card's rounded edge — the page behind it takes the email's own background
  return `${common}
${designedImages}
:root{color-scheme:${theme === 'recolor' ? 'dark' : 'light'}!important}
html{background:${theme === 'recolor' ? '#131316' : '#ffffff'}}
body{font-family:${FONT};padding:8px 10px!important;box-sizing:border-box!important;color:${theme === 'recolor' ? '#e6e6e8' : '#000000'}}
.fm-chip{background:rgba(0,0,0,.08);color:#444}
`;
}

function cssUrl(value: string, opts: VisualOptions, counter: { blocked: number }): string | null {
  const total = (value.match(/url\s*\(/gi) || []).length;
  let seen = 0;
  // no backreference, bounded body: linear on hostile input (the old pattern was cubic)
  const out = value.replace(/url\(\s*(?:"([^"]{0,4000})"|'([^']{0,4000})'|([^)"'\s][^)\s]{0,4000}))\s*\)/gi, (_m, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
    const u = (dq ?? sq ?? bare ?? '').trim();
    seen++;
    if (/^cid:/i.test(u)) {
      const r = opts.cid(u.slice(4));
      return r ? `url("${cssString(r)}")` : 'none';
    }
    if (/^https?:/i.test(u)) {
      if (opts.images === 'block') {
        counter.blocked++;
        return 'none';
      }
      return `url("${cssString(opts.imageUrl(u))}")`;
    }
    if (/^data:image\/(png|jpe?g|gif|webp)/i.test(u)) return `url("${cssString(u)}")`;
    return 'none';
  });
  // a url( we couldn't read is never passed through unrewritten
  return seen === total ? out : null;
}

function makeTransform(opts: VisualOptions, counter: { blocked: number }): DeclTransform {
  const adapt = opts.theme === 'native' || opts.theme === 'recolor';
  return (prop, value) => {
    let v = value;
    if (/url\s*\(/i.test(v)) {
      const r = cssUrl(v, opts, counter);
      if (r === null) return null;
      v = r;
    }
    if (!adapt) return v;
    const trimmed = v.trimEnd();
    const important = /!important$/i.test(trimmed) ? ' !important' : '';
    const bare = important ? trimmed.slice(0, -'!important'.length).trimEnd() : trimmed;
    if (prop === 'color') return (adaptText(bare) ?? bare) + important;
    if (prop === 'background-color' || prop === 'bgcolor') return (adaptBackground(bare) ?? bare) + important;
    if (prop === 'background' && !/url\(|gradient/i.test(bare)) {
      const c = parseColor(bare.split(/\s+/)[0]);
      return c ? (adaptBackground(bare.split(/\s+/)[0]) ?? bare) + important : v;
    }
    if (/^border(-(top|right|bottom|left))?(-color)?$/.test(prop)) {
      return v.replace(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi, (c) => {
        const p = parseColor(c);
        if (!p) return c;
        const lum = (p.r + p.g + p.b) / 765;
        return lum > 0.6 ? 'rgba(255,255,255,.16)' : c;
      });
    }
    return v;
  };
}

// ── the page behind the email (docs/RENDERING.md §7.2) ─────────────────────────

/** Whitespace and the invisible fillers preheaders are padded with. */
const BLANK = /[\s­͏​-‍⁠﻿]+/g;
/** Table structure walked through on the way down the outer chain (not a level of its own). */
const PASS_THROUGH = /^(tbody|thead|tfoot|tr)$/;
/** How deep the outer chain of wrappers is followed (levels below the body). */
const CHAIN_DEPTH = 3;
/** A wrapper's colour paints the page only when it is at least this light (WCAG relative luminance). */
const MIN_PAGE_LUMINANCE = 0.4;
/** The body's background properties, moved from data-fm-body onto the frame's own body (painted under the inset). */
const BODY_BACKGROUND = ['background-color', 'background-image', 'background-size', 'background-position', 'background-repeat', 'background-origin', 'background-clip'];

function rgb(c: RGBA): string {
  return `rgb(${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)})`;
}

/** Visible text length (the hidden preheader left out). */
function textLength(el: Element): number {
  let n = (el.textContent || '').replace(BLANK, '').length;
  for (const p of Array.from(el.querySelectorAll('[data-fm-zone="preheader"]'))) n -= (p.textContent || '').replace(BLANK, '').length;
  return Math.max(0, n);
}

/** An element's own opaque background colour: its inline style, else its bgcolor attribute. */
function ownBackground(el: Element): RGBA | null {
  const inline = (el as HTMLElement).style?.getPropertyValue('background-color') || '';
  const c = inline ? parseColor(inline) : parseColor(el.getAttribute('bgcolor'));
  return c && c.a >= 0.5 ? c : null;
}

/** As wide as the page: a 100% table / box, the only cell of a full-width table's row, or a block box with no width of its own. */
function fullWidth(el: Element, depth = 0): boolean {
  const tag = el.tagName.toLowerCase();
  const st = (el as HTMLElement).style;
  const max = st?.getPropertyValue('max-width') || '';
  if (max && max !== 'none' && max !== '100%') return false;
  const w = (el.getAttribute('width') || '').trim();
  const sw = st?.getPropertyValue('width') || '';
  if (/^100(\.0+)?%$/.test(w) || /^100(\.0+)?%$/.test(sw)) return true;
  if (w || (sw && sw !== 'auto')) return false;
  if (tag === 'td' || tag === 'th') {
    const row = el.parentElement;
    const cells = row ? Array.from(row.children).filter((c) => /^t[dh]$/i.test(c.tagName)) : [];
    const table = row?.closest('table');
    return cells.length === 1 && !!table && depth < 4 && fullWidth(table, depth + 1);
  }
  if (!/^(div|center|section|article|main|header|footer)$/.test(tag)) return false; // a table without a width shrinks to fit
  return !/left|right/.test(st?.getPropertyValue('float') || '') && !/inline/.test(st?.getPropertyValue('display') || '');
}

/**
 * The child box that holds most of the email's text (≥ 60% of `total`), when what comes before it is at
 * most a line ("View in browser": ≤ 20% of the text, ≤ 120 characters). The hidden preheader is skipped.
 */
function mainBox(el: Element, total: number): Element | null {
  let before = 0;
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3) {
      before += (n.nodeValue || '').replace(BLANK, '').length;
    } else if (n.nodeType === 1) {
      const e = n as Element;
      if (e.getAttribute('data-fm-zone') === 'preheader') continue;
      const len = textLength(e);
      if (len >= total * 0.6) return e;
      before += len;
    }
    if (before > Math.min(120, total * 0.2)) return null;
  }
  return null;
}

/**
 * Moves data-fm-body's background (colour, gradient, image — already rewritten by the sanitizer) onto the
 * frame's own body, so it runs under the inset as Gmail shows it (no frame of the solid fallback colour
 * around a gradient). Returns the declarations for the body's style attribute.
 */
function moveBodyBackground(wrap: HTMLElement): string {
  const st = wrap.style;
  if (!st) return '';
  const image = st.getPropertyValue('background-image');
  if (!(image && image !== 'none' && image !== 'initial') && !ownBackground(wrap)) return '';
  const out: string[] = [];
  for (const p of BODY_BACKGROUND) {
    const v = st.getPropertyValue(p);
    if (v && !/^(initial|inherit|unset|revert)/i.test(v)) out.push(`${p}:${v}`);
  }
  st.removeProperty('background');
  for (const p of [...BODY_BACKGROUND, 'background-attachment']) st.removeProperty(p);
  if (!st.cssText.trim()) wrap.removeAttribute('style');
  return out.join(';');
}

/**
 * The page behind the inset. The body's own background (data-fm-body: bgcolor / background / style moved
 * there by the analyzer) whatever its colour. Otherwise a wrapper's colour, looked for only down the outer
 * chain — the box holding most of the email's text with at most a line before it, at most CHAIN_DEPTH
 * levels — and only a full-width, light one: a dark tip box or footer band halfway down never paints the
 * paper (fx_07). `pictured`: the body's background has an image or gradient (moved onto the frame's body).
 */
function pageBackground(root: Element, move: boolean): { color: string | null; bodyStyle: string; pictured: boolean } {
  const wrap = Array.from(root.children).find((c) => c.hasAttribute('data-fm-body')) as HTMLElement | undefined;
  const own = wrap ? ownBackground(wrap) : null;
  const bodyStyle = wrap && move ? moveBodyBackground(wrap) : '';
  const pictured = /(?:^|;)background-image:(?!\s*none\b)/i.test(bodyStyle);
  if (own) return { color: rgb(own), bodyStyle, pictured };
  const top = wrap ?? root;
  const total = textLength(top);
  let el: Element = top;
  for (let depth = 0, steps = 0; depth < CHAIN_DEPTH && steps < 16; steps++) {
    const next = mainBox(el, total);
    if (!next) break; // no wrapper of the email
    el = next;
    if (PASS_THROUGH.test(el.tagName.toLowerCase())) continue;
    depth++;
    const c = ownBackground(el);
    if (c) return { color: fullWidth(el) && luminance(c) >= MIN_PAGE_LUMINANCE ? rgb(c) : null, bodyStyle, pictured };
  }
  return { color: null, bodyStyle, pictured };
}

/** A value for a double-quoted HTML attribute. */
function attrValue(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** The srcdoc for one email. */
export function buildSrcdoc(annotatedHtml: string, emailCss: string[], opts: VisualOptions): VisualResult {
  const purify = DOMPurify(window);
  const counter = { blocked: 0 };
  let suspicious = 0;
  const pendingCids: string[] = [];
  const transform = makeTransform(opts, counter);
  const adapt = opts.theme === 'native' || opts.theme === 'recolor';

  purify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (ANALYZER_ATTRS.has(data.attrName)) data.forceKeepAttr = true;
  });
  purify.addHook('afterSanitizeAttributes', (node) => {
    const el = node as Element;
    if (!el.getAttribute) return;
    for (const a of HOOK_ATTRS) el.removeAttribute(a);
    const tag = el.tagName.toLowerCase();
    // inline style: safe + rewritten
    const style = el.getAttribute('style');
    if (style !== null) {
      const clean = sanitizeDeclarations(style, transform);
      if (clean) el.setAttribute('style', clean);
      else el.removeAttribute('style');
    }
    if (adapt) {
      const bg = el.getAttribute('bgcolor');
      if (bg) {
        const nb = adaptBackground(bg);
        if (nb) el.setAttribute('bgcolor', nb === 'transparent' ? '' : nb);
        if (nb && nb !== 'transparent' && !/(^|;)\s*color\s*:/i.test(el.getAttribute('style') || '')) {
          el.setAttribute('style', `${el.getAttribute('style') ? `${el.getAttribute('style')};` : ''}color:${readableOn(nb, null)}`);
        }
      }
      if (tag === 'font') {
        const c = el.getAttribute('color');
        if (c) el.setAttribute('color', adaptText(c) ?? c);
      }
      for (const a of ['text', 'link', 'vlink', 'alink']) el.removeAttribute(a);
    }
    const bgImg = el.getAttribute('background');
    if (bgImg) {
      if (/^https?:/i.test(bgImg) && opts.images === 'load') el.setAttribute('background', opts.imageUrl(bgImg));
      else {
        if (/^https?:/i.test(bgImg)) counter.blocked++;
        el.removeAttribute('background');
      }
    }
    if (tag === 'img') {
      el.removeAttribute('srcset');
      el.setAttribute('referrerpolicy', 'no-referrer');
      el.setAttribute('decoding', 'async');
      const src = el.getAttribute('src') || '';
      if (/^cid:/i.test(src)) {
        let id = src.slice(4);
        try {
          id = decodeURIComponent(id);
        } catch {
          /* keep the raw id */
        }
        const resolved = opts.cid(id);
        if (resolved) el.setAttribute('src', resolved);
        else {
          el.setAttribute('data-fm-cid', id);
          el.removeAttribute('src');
          pendingCids.push(id);
        }
      } else if (/^https?:/i.test(src)) {
        if (opts.images === 'load') el.setAttribute('src', opts.imageUrl(src));
        else {
          counter.blocked++;
          el.setAttribute('data-fm-blocked', src);
          el.removeAttribute('src');
        }
      } else if (!/^(data:image\/|blob:)/i.test(src)) el.removeAttribute('src');
      // A small image sized by its width attribute (an icon, a receipt's illustration) keeps that width: with
      // max-width:100% its min-content width is 0 and an auto-layout table squeezes its cell away (Gmail shows it)
      const w = parseInt(el.getAttribute('width') || '', 10);
      const st = el.getAttribute('style') || '';
      if (w > 0 && w <= 160 && !/max-width/i.test(st)) el.setAttribute('style', `${st}${st && !/;\s*$/.test(st) ? ';' : ''}max-width:none`);
    }
    if (tag === 'a' || tag === 'area') {
      const href = el.getAttribute('href');
      if (href) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
        const info = linkInfo(el.textContent || '', href);
        el.setAttribute('title', info.display);
        if (info.suspicious) {
          suspicious++;
          el.setAttribute('data-fm-suspicious', info.realHost);
        }
      }
    }
  });

  // RETURN_DOM: the sanitized body of DOMPurify's own inert document (never imported into the app's, where
  // an <img> would start loading), looked at for the page colour, then serialized exactly as DOMPurify does.
  const root = purify.sanitize(annotatedHtml, {
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'select', 'textarea', 'option', 'iframe', 'frame', 'frameset', 'object', 'embed', 'svg', 'math', 'script', 'link', 'meta', 'base', 'video', 'audio', 'source', 'template', 'dialog', 'portal'],
    ADD_ATTR: ['target', 'bgcolor', 'background', 'align', 'valign', 'cellpadding', 'cellspacing', 'border', 'color', 'face', 'size', 'nowrap', 'frame', 'rules', 'summary', 'abbr', 'headers', 'scope', 'hspace', 'vspace', 'start', 'type', 'dir', 'lang', 'role', 'width', 'height', 'referrerpolicy', 'decoding'],
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|sms|cid):|data:image\/(?:png|jpe?g|gif|webp|bmp|avif);|blob:|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
    ADD_DATA_URI_TAGS: ['img'],
    RETURN_DOM: true,
    RETURN_TRUSTED_TYPE: false,
  }) as Element | null;
  purify.removeAllHooks();

  const theme = opts.theme;
  // native mail sits on the app's own surface (no inset, no page of its own)
  const page = root && theme !== 'native' ? pageBackground(root, true) : { color: null, bodyStyle: '', pictured: false };
  const body = root ? root.innerHTML : '';
  const pageCss = page.color && (theme === 'paper' || theme === 'sender') ? `html{background:${page.color}}` : '';
  // the sender's dark styles apply only when we render the sender's dark design
  const sheet = emailCss.map((c) => sanitizeStylesheet(c, transform, 0, theme === 'sender' ? 'dark' : 'light', opts.viewport)).join('\n');
  const self = opts.imageOrigin && /^https?:\/\/[\w.-]+(:\d+)?$/.test(opts.imageOrigin) ? `'self' ${opts.imageOrigin}` : "'self'";
  const imgSrc = opts.directImages ? `${self} https: data: blob:` : `${self} data: blob:`;
  const csp = `default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:; media-src 'none'; base-uri 'none'; form-action 'none'`;
  const srcdoc = `<!DOCTYPE html><html${opts.lang ? ` lang="${opts.lang.replace(/"/g, '')}"` : ''}${opts.rtl ? ' dir="rtl"' : ''}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><base target="_blank"><style>${baseCss(theme)}${pageCss}</style>${sheet ? `<style>${sheet.replace(/<\/style/gi, '<\\/style')}</style>` : ''}</head><body class="fm-${theme}${page.pictured ? ' fm-painted' : ''}"${page.bodyStyle ? ` style="${attrValue(page.bodyStyle)}"` : ''}>${body}</body></html>`;
  return { srcdoc, blockedImages: counter.blocked, pendingCids, suspicious };
}
