/**
 * Just enough CSS understanding for zoning and rendering (docs/RENDERING.md §4.3, §7.3):
 *  - which simple selectors the email's own <style> hides or shows — at desktop and at phone width
 *    (responsive mail hides the desktop variant and reveals a mobile one with !important);
 *  - whether the sender opted into dark mode (prefers-color-scheme rules / color-scheme meta);
 *  - a CSS sanitizer for the visual render (no @import, no remote fonts, no fixed/sticky, no
 *    expression()/behavior/-moz-binding, url() only for images).
 * No full cascade: only hiding rules (display:none, visibility:hidden, zero height with overflow
 * hidden) on selectors made of tags, ids, classes and attribute tests joined by descendant / child
 * combinators. Rules with pseudo-classes or sibling combinators are not evaluated.
 */
import { attr, classList, isElement, type PElement } from './html-tree';

export interface DisplayRules {
  /** Selectors whose rule hides the element outside media queries. */
  hide: Selector[];
  /** At phone width (max-width ≥ 400px media): hidden / shown (display other than none). */
  mobileHide: Selector[];
  mobileShow: Selector[];
}

interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: { name: string; op: '' | '=' | '~=' | '^=' | '$=' | '*=' | '|='; value: string }[];
}

/** Compounds right to left, with the combinator that joins each to the one on its left. */
interface Selector {
  parts: Compound[];
  combinators: (' ' | '>')[];
}

/** Gmail keeps at most 16 KB of <style>; we keep more, but bounded, so CSS can't cost seconds. */
export const MAX_CSS_CHARS = 256_000;

export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--|-->/g, '');
}

/** Index just past a quoted string starting at `i` (css[i] is the quote). */
function skipString(css: string, i: number): number {
  const q = css[i];
  let j = i + 1;
  while (j < css.length && css[j] !== q) {
    if (css[j] === '\\') j++;
    else if (css[j] === '\n') break; // unterminated string ends at the line, as in CSS
    j++;
  }
  return j + 1;
}

/** Top-level statements: { prelude, body } where body is the text inside the braces (quotes respected). */
export function splitBlocks(css: string): { prelude: string; body: string }[] {
  const out: { prelude: string; body: string }[] = [];
  let i = 0;
  while (i < css.length) {
    // find the next top-level '{' or ';' outside strings
    let open = -1;
    let semi = -1;
    for (let k = i; k < css.length; k++) {
      const c = css[k];
      if (c === '"' || c === "'") {
        k = skipString(css, k) - 1;
        continue;
      }
      if (c === '{') {
        open = k;
        break;
      }
      if (c === ';' && semi < 0) semi = k;
    }
    if (open < 0) break;
    if (semi >= 0 && semi < open && /^\s*@/.test(css.slice(i, semi))) {
      // @import / @charset statement
      out.push({ prelude: css.slice(i, semi).trim(), body: '' });
      i = semi + 1;
      continue;
    }
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      const c = css[j];
      if (c === '"' || c === "'") {
        j = skipString(css, j);
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      j++;
    }
    out.push({ prelude: css.slice(i, open).trim(), body: css.slice(open + 1, Math.max(open + 1, j - 1)) });
    i = j;
  }
  return out;
}

const COMPOUND_RE = /^([a-z][a-z0-9-]*|\*)?((?:[.#][\w-]+|\[\s*[\w-]+\s*(?:[~^$*|]?=\s*(?:"[^"]*"|'[^']*'|[\w-]+)\s*)?\])*)$/i;

function parseCompound(src: string): Compound | null {
  const m = COMPOUND_RE.exec(src);
  if (!m) return null;
  const c: Compound = { tag: m[1] && m[1] !== '*' ? m[1].toLowerCase() : undefined, classes: [], attrs: [] };
  for (const part of m[2].match(/[.#][\w-]+|\[[^\]]*\]/g) || []) {
    if (part.startsWith('.')) c.classes.push(part.slice(1));
    else if (part.startsWith('#')) c.id = part.slice(1);
    else {
      const a = /^\[\s*([\w-]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([\w-]+))\s*)?\]$/.exec(part);
      if (!a) return null;
      c.attrs.push({ name: a[1].toLowerCase(), op: (a[2] || '') as Compound['attrs'][number]['op'], value: a[3] ?? a[4] ?? a[5] ?? '' });
    }
  }
  if (!c.tag && !c.id && !c.classes.length && !c.attrs.length && m[1] !== '*') return null;
  return c;
}

/** "table.mobile td.hide", "div > .x", "[class~=a]": null for anything we don't evaluate (:hover, +, ~). */
function parseSelector(sel: string): Selector | null {
  const s = sel.trim();
  if (!s || s.length > 300 || /[:+~,]/.test(s.replace(/\[[^\]]*\]/g, ''))) return null;
  const tokens = s.replace(/\s*>\s*/g, ' > ').split(/\s+/);
  const parts: Compound[] = [];
  const combinators: (' ' | '>')[] = [];
  let pending: ' ' | '>' = ' ';
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t === '>') {
      pending = '>';
      continue;
    }
    const c = parseCompound(t);
    if (!c) return null;
    if (parts.length) combinators.push(pending);
    parts.push(c);
    pending = ' ';
  }
  if (!parts.length || parts.length > 8) return null;
  return { parts, combinators };
}

function matchCompound(el: PElement, c: Compound): boolean {
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && attr(el, 'id') !== c.id) return false;
  if (c.classes.length) {
    const cl = classList(el);
    for (const k of c.classes) if (!cl.includes(k)) return false;
  }
  for (const a of c.attrs) {
    const v = attr(el, a.name);
    if (v === undefined) return false;
    switch (a.op) {
      case '=': if (v !== a.value) return false; break;
      case '~=': if (!v.split(/\s+/).includes(a.value)) return false; break;
      case '^=': if (!a.value || !v.startsWith(a.value)) return false; break;
      case '$=': if (!a.value || !v.endsWith(a.value)) return false; break;
      case '*=': if (!a.value || !v.includes(a.value)) return false; break;
      case '|=': if (v !== a.value && !v.startsWith(`${a.value}-`)) return false; break;
      default: break;
    }
  }
  return true;
}

function parentElement(el: PElement): PElement | null {
  const p = el.parentNode as unknown;
  return isElement(p) ? p : null;
}

export function matches(el: PElement, sel: Selector): boolean {
  if (!matchCompound(el, sel.parts[0])) return false;
  let cur: PElement | null = el;
  for (let i = 1; i < sel.parts.length; i++) {
    const comb = sel.combinators[i - 1];
    if (comb === '>') {
      cur = cur ? parentElement(cur) : null;
      if (!cur || !matchCompound(cur, sel.parts[i])) return false;
    } else {
      let a: PElement | null = cur ? parentElement(cur) : null;
      while (a && !matchCompound(a, sel.parts[i])) a = parentElement(a);
      if (!a) return false;
      cur = a;
    }
  }
  return true;
}

function displayOf(decls: string): string | null {
  const m = /(?:^|;)\s*display\s*:\s*([a-z-]+)/i.exec(decls);
  return m ? m[1].toLowerCase() : null;
}

/** The declarations hide the element from the eye: display:none, visibility:hidden, or a zero-height box that clips. */
function hides(decls: string): boolean {
  if (displayOf(decls) === 'none') return true;
  if (/(?:^|;)\s*visibility\s*:\s*hidden/i.test(decls)) return true;
  const clips = /(?:^|;)\s*overflow(?:-y)?\s*:\s*hidden/i.test(decls);
  if (clips && /(?:^|;)\s*(?:max-)?height\s*:\s*0(?:px|em|rem|%)?\s*(?:!important)?\s*(?:;|$)/i.test(decls)) return true;
  return false;
}

function isPhoneMedia(prelude: string): boolean {
  if (!/^@media/i.test(prelude)) return false;
  if (/print/i.test(prelude) && !/screen|all/i.test(prelude)) return false;
  const max = /max-(?:device-)?width\s*:\s*(\d+)/i.exec(prelude);
  if (max) return parseInt(max[1], 10) >= 400;
  return false;
}

export function displayRules(cssTexts: string[]): DisplayRules {
  const rules: DisplayRules = { hide: [], mobileHide: [], mobileShow: [] };
  let budget = MAX_CSS_CHARS;
  for (const raw0 of cssTexts) {
    if (budget <= 0) break;
    const raw = raw0.slice(0, budget);
    budget -= raw.length;
    for (const block of splitBlocks(stripComments(raw))) {
      if (/^@media/i.test(block.prelude)) {
        if (!isPhoneMedia(block.prelude)) continue;
        for (const inner of splitBlocks(block.body)) {
          const hidden = hides(inner.body);
          const d = displayOf(inner.body);
          if (!hidden && !d) continue;
          for (const sel of inner.prelude.split(',')) {
            const ss = parseSelector(sel);
            if (!ss) continue;
            (hidden ? rules.mobileHide : rules.mobileShow).push(ss);
          }
        }
        continue;
      }
      if (block.prelude.startsWith('@')) continue;
      if (!hides(block.body)) continue;
      for (const sel of block.prelude.split(',')) {
        const ss = parseSelector(sel);
        if (ss) rules.hide.push(ss);
      }
    }
  }
  return rules;
}

export function anyMatch(el: PElement, sels: Selector[]): boolean {
  for (const s of sels) if (matches(el, s)) return true;
  return false;
}

/** The sender styled for dark mode: prefers-color-scheme rules, or a color-scheme that includes dark. */
export function hasDarkSupport(cssTexts: string[], colorSchemeMeta: string | undefined): boolean {
  const meta = (colorSchemeMeta || '').toLowerCase();
  if (/\bonly\b/.test(meta) && !/dark/.test(meta)) return false;
  const css = cssTexts.join('\n').slice(0, MAX_CSS_CHARS);
  // bounded scans: linear on hostile input
  const media = /@media[^{;]{0,300}prefers-color-scheme\s*:\s*dark/i.test(css);
  const root = /color-scheme\s*:\s*[^;}]{0,60}dark/i.test(css);
  return (media && /dark/.test(meta)) || (media && !meta) || (/dark/.test(meta) && (media || root));
}

// ── sanitizing CSS for the visual render ─────────────────────────────────────

const BAD_VALUE = /expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import|image-set\s*\(|cross-fade\s*\(|element\s*\(|\bsrc\s*\(|url\s*\(\s*["']?\s*(?:javascript|vbscript|data:text)/i;

/** Rewrites one declaration's value (colour adaptation, image URLs); return null to drop it. */
export type DeclTransform = (prop: string, value: string) => string | null;

/** Splits a declaration list on ';' outside strings and parentheses (data: URLs contain ';'). */
function splitDeclarations(decls: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < decls.length; i++) {
    const c = decls[i];
    if (c === '"' || c === "'") {
      i = skipString(decls, i) - 1;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) {
      out.push(decls.slice(start, i));
      start = i + 1;
    }
  }
  out.push(decls.slice(start));
  return out;
}

/**
 * CSS escapes ("po\\73 ition", "\\75 rl(") would let a declaration hide from the checks below. Decode
 * them (font names in CJK mail are commonly escaped); a decoded value that could break out of its
 * declaration (quotes left unbalanced, braces, '<', backslashes, control characters) is dropped.
 */
function decodeEscapes(v: string): string | null {
  if (!v.includes('\\')) return v;
  const out = v.replace(/\\([0-9a-f]{1,6})\s?|\\([^\n0-9a-f])/gi, (_m, hex: string | undefined, ch: string | undefined) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\ufffd';
    }
    return ch ?? '';
  });
  if (/[\\{}<\u0000-\u001f]/.test(out)) return null;
  if ((out.match(/"/g) || []).length % 2 || (out.match(/'/g) || []).length % 2) return null;
  return out;
}

/** A declaration list (style attribute or rule body) made safe: fixed/sticky → static, no script URLs. */
export function sanitizeDeclarations(decls: string, transform?: DeclTransform): string {
  const out: string[] = [];
  for (const d of splitDeclarations(decls)) {
    const i = d.indexOf(':');
    if (i <= 0) continue;
    const prop = decodeEscapes(d.slice(0, i).trim().toLowerCase());
    let value = decodeEscapes(d.slice(i + 1).trim());
    if (!prop || !value || !/^(?:--|-)?[a-z][a-z0-9-]*$/.test(prop)) continue;
    if (BAD_VALUE.test(value) || BAD_VALUE.test(prop)) continue;
    if (prop === 'position' && /fixed|sticky/i.test(value)) value = 'static';
    if (prop === 'behavior' || prop === '-moz-binding' || prop.startsWith('-ms-filter')) continue;
    if (prop === 'z-index' && Math.abs(parseInt(value, 10)) > 10) value = '1';
    if (/^(cursor|pointer-events|content)$/.test(prop) && /url\s*\(/i.test(value)) continue;
    if (transform) {
      const v = transform(prop, value);
      if (v === null) continue;
      value = v;
    }
    out.push(`${prop}:${value}`);
  }
  return out.join(';');
}

/**
 * `prefers-color-scheme` follows the reader's OS, not our frame: a dark-OS reader would get half of a
 * sender's dark styles on our white "paper" card (DoorDash: dark navy panels, dark text). Resolve the
 * media feature for the scheme we render: queries for the other scheme are dropped, the feature is
 * removed from queries for ours. Returns null when no query of the list survives.
 */
function resolveColorScheme(prelude: string, scheme: 'light' | 'dark'): string | null {
  if (!/prefers-color-scheme/i.test(prelude)) return prelude;
  const list = prelude.replace(/^@media\s*/i, '').split(',');
  const kept: string[] = [];
  for (const q of list) {
    const m = /\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/i.exec(q);
    if (!m) {
      kept.push(q.trim());
      continue;
    }
    if (m[1].toLowerCase() !== scheme) continue;
    const rest = q
      .replace(m[0], '')
      .replace(/\band\s+and\b/gi, 'and')
      .replace(/^\s*and\b|\band\s*$/gi, '')
      .trim();
    kept.push(rest || 'all');
  }
  return kept.length ? `@media ${kept.join(', ')}` : null;
}

/**
 * A <style> sheet made safe for the frame: comments and @import/@charset/@namespace/@font-face with
 * remote sources dropped, every rule body sanitized, @media kept (it is what makes mail responsive),
 * colour-scheme media resolved for the scheme we render. Selectors are left alone — each email is in
 * its own frame, so they cannot reach the app. The CSP is the security boundary; this keeps the
 * render well-behaved (nothing fixed, no remote fonts).
 */
export function sanitizeStylesheet(css: string, transform?: DeclTransform, depth = 0, scheme: 'light' | 'dark' = 'light'): string {
  if (depth > 3) return '';
  const out: string[] = [];
  for (const block of splitBlocks(depth === 0 ? stripComments(css.slice(0, MAX_CSS_CHARS)) : css)) {
    let p = block.prelude;
    if (/^@(import|charset|namespace)/i.test(p)) continue;
    if (/^@font-face/i.test(p)) continue; // remote fonts are a tracking channel and rarely matter
    if (/^@media/i.test(p)) {
      const r = resolveColorScheme(p, scheme);
      if (r === null) continue;
      p = r;
    }
    if (/^@(media|supports)/i.test(p)) {
      if (/[{}<]/.test(p)) continue;
      out.push(`${p}{${sanitizeStylesheet(block.body, transform, depth + 1, scheme)}}`);
      continue;
    }
    if (p.startsWith('@')) continue; // @keyframes, @page, @document …
    if (BAD_VALUE.test(p) || /[{}<]/.test(p)) continue;
    out.push(`${p}{${sanitizeDeclarations(block.body, transform)}}`);
  }
  return out.join('\n');
}
