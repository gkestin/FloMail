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
import { adaptBackground, adaptText, parseColor, readableOn } from './color';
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
html,body{margin:0;padding:0}
body{-webkit-text-size-adjust:100%;text-size-adjust:100%;overflow-wrap:break-word;word-wrap:break-word}
img{max-width:100%;height:auto}
img[data-fm-blocked],img[data-fm-cid]{background:rgba(127,127,127,.12);min-width:24px;min-height:24px}
pre{white-space:pre-wrap}
[data-fm-zone=preheader]{display:none!important}
body:not(.fm-show-quote) [data-fm-zone=quote]{display:none!important}
.fm-chip{display:inline-flex;align-items:center;gap:6px;margin:10px 0 4px;padding:2px 10px;height:20px;border-radius:10px;font:600 13px/20px ${FONT};letter-spacing:1px;cursor:pointer;border:0}
`;
  if (theme === 'native') {
    return `${common}
:root{color-scheme:dark}
html,body{background:transparent}
body{color:#e6e6e8;font:15px/1.55 ${FONT};padding:2px 0 4px}
a{color:#7cb4ff}
blockquote{margin:8px 0;padding:0 0 0 12px;border-left:2px solid rgba(255,255,255,.2);color:rgba(230,230,232,.78)}
hr{border:0;border-top:1px solid rgba(255,255,255,.12)}
table{border-collapse:collapse;max-width:100%}
td,th{border-color:rgba(255,255,255,.14)}
[data-fm-zone=signature],[data-fm-zone=mua]{opacity:.62;font-size:.92em}
[data-fm-zone=quote]{opacity:.9}
.fm-chip{background:rgba(255,255,255,.1);color:rgba(255,255,255,.75)}
p.MsoNormal,li.MsoNormal,div.MsoNormal{margin:0}
`;
  }
  if (theme === 'sender') {
    return `${common}
:root{color-scheme:light dark}
.fm-chip{background:rgba(127,127,127,.25);color:inherit}
`;
  }
  // paper / recolor: the email as designed (recolor adapts its colours in the hooks)
  return `${common}
:root{color-scheme:${theme === 'recolor' ? 'dark' : 'light'}}
html{background:${theme === 'recolor' ? '#131316' : '#ffffff'}}
body{font-family:${FONT}${theme === 'recolor' ? ';color:#e6e6e8' : ''}}
.fm-chip{background:rgba(0,0,0,.08);color:#444}
`;
}

function cssUrl(value: string, opts: VisualOptions, counter: { blocked: number }): string | null {
  return value.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_m, _q: string, u: string) => {
    if (/^cid:/i.test(u)) {
      const r = opts.cid(u.slice(4));
      return r ? `url("${r}")` : 'none';
    }
    if (/^https?:/i.test(u)) {
      if (opts.images === 'block') {
        counter.blocked++;
        return 'none';
      }
      return `url("${opts.imageUrl(u).replace(/"/g, '%22')}")`;
    }
    if (/^data:image\/(png|jpe?g|gif|webp)/i.test(u)) return `url("${u}")`;
    return 'none';
  });
}

function makeTransform(opts: VisualOptions, counter: { blocked: number }): DeclTransform {
  const adapt = opts.theme === 'native' || opts.theme === 'recolor';
  return (prop, value) => {
    let v = value;
    if (/url\s*\(/i.test(v)) v = cssUrl(v, opts, counter) ?? v;
    if (!adapt) return v;
    const important = /!important\s*$/i.test(v) ? ' !important' : '';
    const bare = v.replace(/\s*!important\s*$/i, '');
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

/** The srcdoc for one email. */
export function buildSrcdoc(annotatedHtml: string, emailCss: string[], opts: VisualOptions): VisualResult {
  const purify = DOMPurify(window);
  const counter = { blocked: 0 };
  let suspicious = 0;
  const pendingCids: string[] = [];
  const transform = makeTransform(opts, counter);
  const adapt = opts.theme === 'native' || opts.theme === 'recolor';

  purify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (data.attrName.startsWith('data-fm-')) data.forceKeepAttr = true;
  });
  purify.addHook('afterSanitizeAttributes', (node) => {
    const el = node as Element;
    if (!el.getAttribute) return;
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
        const id = decodeURIComponent(src.slice(4));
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
    }
    if (tag === 'a') {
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

  const body = purify.sanitize(annotatedHtml, {
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'select', 'textarea', 'option', 'iframe', 'frame', 'frameset', 'object', 'embed', 'svg', 'math', 'script', 'link', 'meta', 'base', 'video', 'audio', 'source', 'template', 'dialog', 'portal'],
    ADD_ATTR: ['target', 'bgcolor', 'background', 'align', 'valign', 'cellpadding', 'cellspacing', 'border', 'color', 'face', 'size', 'nowrap', 'frame', 'rules', 'summary', 'abbr', 'headers', 'scope', 'hspace', 'vspace', 'start', 'type', 'dir', 'lang', 'role', 'width', 'height', 'referrerpolicy', 'decoding'],
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|sms|cid):|data:image\/(?:png|jpe?g|gif|webp|bmp|avif);|blob:|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
    ADD_DATA_URI_TAGS: ['img'],
    RETURN_TRUSTED_TYPE: false,
  }) as string;
  purify.removeAllHooks();

  const sheet = emailCss.map((c) => sanitizeStylesheet(c, transform)).join('\n');
  const theme = opts.theme;
  const imgSrc = opts.directImages ? "'self' https: data: blob:" : "'self' data: blob:";
  const csp = `default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:; media-src 'none'; base-uri 'none'; form-action 'none'`;
  const srcdoc = `<!DOCTYPE html><html${opts.lang ? ` lang="${opts.lang.replace(/"/g, '')}"` : ''}${opts.rtl ? ' dir="rtl"' : ''}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><base target="_blank"><style>${baseCss(theme)}</style>${sheet ? `<style>${sheet.replace(/<\/style/gi, '<\\/style')}</style>` : ''}</head><body class="fm-${theme}">${body}</body></html>`;
  return { srcdoc, blockedImages: counter.blocked, pendingCids, suspicious };
}
