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

interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: { name: string; op: '' | '=' | '~=' | '^=' | '$=' | '*=' | '|='; value: string; ci?: boolean }[];
  /** :not(…) of simple compounds */
  nots?: Compound[];
}

type Combinator = ' ' | '>' | '+' | '~';

/** Compounds right to left, with the combinator that joins each to the one on its left. */
interface Selector {
  parts: Compound[];
  combinators: Combinator[];
}

/** Gmail keeps at most 16 KB of <style>; we keep more, but bounded, so CSS can't cost seconds. */
export const MAX_CSS_CHARS = 256_000;

/** Comments out (an unclosed one runs to the end, as in CSS) — a scan, linear on "/*x/*x/*x…". */
export function stripComments(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('/*', i);
    if (open < 0) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, open);
    const close = css.indexOf('*/', open + 2);
    if (close < 0) break;
    i = close + 2;
  }
  return out.replace(/<!--|-->/g, '');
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

const COMPOUND_RE = /^([a-z][a-z0-9-]*|\*)?((?:[.#][\w-]+|\[\s*[\w-]+\s*(?:[~^$*|]?=\s*(?:"[^"]*"|'[^']*'|[\w-]+)\s*(?:\s[is])?\s*)?\])*)$/i;

function parseCompound(src0: string): Compound | null {
  // :not(a, b) of simple compounds; any other pseudo-class/element is not evaluated
  const nots: Compound[] = [];
  const src = src0.replace(/:not\(([^()]*)\)/gi, (_m, inner: string) => {
    for (const x of inner.split(',')) {
      const c = parseCompound(x.trim());
      if (c && !c.nots) nots.push(c);
      else nots.push({ classes: [], attrs: [], tag: '\u0000' }); // unparseable: never matches → :not() true
    }
    return '';
  });
  if (/:/.test(src.replace(/\[[^\]]*\]/g, ''))) return null;
  if (src === '' && nots.length) return { classes: [], attrs: [], nots };
  const m = COMPOUND_RE.exec(src);
  if (!m) return null;
  const c: Compound = { tag: m[1] && m[1] !== '*' ? m[1].toLowerCase() : undefined, classes: [], attrs: [] };
  for (const part of m[2].match(/[.#][\w-]+|\[[^\]]*\]/g) || []) {
    if (part.startsWith('.')) c.classes.push(part.slice(1));
    else if (part.startsWith('#')) c.id = part.slice(1);
    else {
      const a = /^\[\s*([\w-]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([\w-]+))\s*(?:\s([is]))?\s*)?\]$/i.exec(part);
      if (!a) return null;
      c.attrs.push({ name: a[1].toLowerCase(), op: (a[2] || '') as Compound['attrs'][number]['op'], value: a[3] ?? a[4] ?? a[5] ?? '', ci: (a[6] || '').toLowerCase() === 'i' || undefined });
    }
  }
  if (!c.tag && !c.id && !c.classes.length && !c.attrs.length && m[1] !== '*' && !nots.length) return null;
  if (nots.length) c.nots = nots;
  return c;
}

/** Splits a selector into compounds and combinators, respecting [attr = "a b"] and :not( … ). */
function tokenize(sel: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (const ch of sel) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[' || ch === '(') depth++;
    if (ch === ']' || ch === ')') depth--;
    if (depth < 0) return null;
    if (depth === 0 && (/\s/.test(ch) || ch === '>' || ch === '+' || ch === '~')) {
      if (cur) out.push(cur);
      cur = '';
      if (ch !== ' ' && !/\s/.test(ch)) out.push(ch);
      continue;
    }
    cur += ch;
  }
  if (quote || depth) return null;
  if (cur) out.push(cur);
  return out;
}

/** "table.mobile td.hide", "div > .x", "[class~=a]": null for anything we don't evaluate (:hover, +, ~). */
function parseSelector(sel: string): Selector | null {
  const s = sel.trim();
  if (!s || s.length > 300 || /[,&]/.test(s.replace(/\[[^\]]*\]|\([^()]*\)/g, ''))) return null;
  const tokens = tokenize(s);
  if (!tokens) return null;
  const parts: Compound[] = [];
  const combinators: Combinator[] = [];
  let pending: Combinator = ' ';
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t === '>' || t === '+' || t === '~') {
      pending = t;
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

function specificity(sel: Selector): number {
  let n = 0;
  for (const c of sel.parts) n += (c.id ? 100 : 0) + 10 * (c.classes.length + c.attrs.length) + (c.tag ? 1 : 0);
  return n;
}

/** Shared work budget of one analysis: matching is bounded however hostile the sheet is. */
interface Budget {
  left: number;
  exhausted: boolean;
}

function matchCompound(el: PElement, c: Compound, budget: Budget): boolean {
  if (--budget.left < 0) {
    budget.exhausted = true;
    return false;
  }
  if (c.nots) for (const n of c.nots) if (matchCompound(el, n, budget)) return false;
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && attr(el, 'id') !== c.id) return false;
  if (c.classes.length) {
    const cl = classList(el);
    for (const k of c.classes) if (!cl.includes(k)) return false;
  }
  for (const a of c.attrs) {
    let v = attr(el, a.name);
    if (v === undefined) return false;
    let want = a.value;
    if (a.ci) {
      v = v.toLowerCase();
      want = want.toLowerCase();
    }
    switch (a.op) {
      case '=': if (v !== want) return false; break;
      case '~=': if (!v.split(/\s+/).includes(want)) return false; break;
      case '^=': if (!want || !v.startsWith(want)) return false; break;
      case '$=': if (!want || !v.endsWith(want)) return false; break;
      case '*=': if (!want || !v.includes(want)) return false; break;
      case '|=': if (v !== want && !v.startsWith(`${want}-`)) return false; break;
      default: break;
    }
  }
  return true;
}

function parentElement(el: PElement): PElement | null {
  const p = el.parentNode as unknown;
  return isElement(p) ? p : null;
}

function previousElements(el: PElement): PElement[] {
  const p = el.parentNode as { childNodes?: unknown[] } | null;
  const sibs = p?.childNodes || [];
  const out: PElement[] = [];
  for (const c of sibs) {
    if (c === el) break;
    if (isElement(c)) out.push(c);
  }
  return out.reverse(); // nearest first
}

/** el matches parts[i]; can parts[i+1…] be satisfied above it? (with backtracking over ancestors) */
function matchUp(el: PElement, sel: Selector, i: number, budget: Budget): boolean {
  if (i + 1 >= sel.parts.length) return true;
  const comb = sel.combinators[i];
  const next = sel.parts[i + 1];
  if (comb === '>') {
    const p = parentElement(el);
    return !!p && matchCompound(p, next, budget) && matchUp(p, sel, i + 1, budget);
  }
  if (comb === '+' || comb === '~') {
    const prev = previousElements(el);
    for (const s of comb === '+' ? prev.slice(0, 1) : prev.slice(0, 200)) if (matchCompound(s, next, budget) && matchUp(s, sel, i + 1, budget)) return true;
    return false;
  }
  for (let a = parentElement(el); a && !budget.exhausted; a = parentElement(a)) if (matchCompound(a, next, budget) && matchUp(a, sel, i + 1, budget)) return true;
  return false;
}

export function matches(el: PElement, sel: Selector, budget: Budget = { left: 1e6, exhausted: false }): boolean {
  return matchCompound(el, sel.parts[0], budget) && matchUp(el, sel, 0, budget);
}

// ── the hiding cascade ───────────────────────────────────────────────────────

/** The properties that can take text out of sight. */
const HIDE_PROPS = new Set(['display', 'visibility', 'opacity', 'overflow', 'overflow-x', 'overflow-y', 'height', 'max-height', 'width', 'max-width', 'position', 'left', 'top', 'right', 'clip', 'clip-path', 'transform', 'color', 'font-size', 'text-indent', 'line-height', 'background', 'background-color', 'background-image']);

interface Decl {
  value: string;
  important: boolean;
}

interface Rule {
  sel: Selector;
  spec: number;
  order: number;
  decls: Map<string, Decl>;
}

export interface HideSheet {
  buckets: Map<string, Rule[]>;
  universal: Rule[];
  budget: Budget;
  /** Hiding rules we could not evaluate (pseudo-classes, sibling combinators, unknown media). */
  unverified: boolean;
}

/** Declarations of a rule body or style attribute: escapes decoded (for reading only), last one wins, !important respected. */
export function readDeclarations(body: string, only?: Set<string>): Map<string, Decl> {
  const out = new Map<string, Decl>();
  for (const d of splitDeclarations(body.slice(0, 20_000))) {
    const i = d.indexOf(':');
    if (i <= 0) continue;
    const prop = (decodeForReading(d.slice(0, i)) || '').trim().toLowerCase();
    if (only && !only.has(prop)) continue;
    let value = (decodeForReading(d.slice(i + 1)) || '').trim();
    const important = /!\s*important$/i.test(value);
    if (important) value = value.replace(/!\s*important$/i, '').trim();
    if (!prop || !value) continue;
    const prev = out.get(prop);
    if (prev?.important && !important) continue;
    out.set(prop, { value: value.toLowerCase(), important });
  }
  return out;
}

/** Escapes decoded for analysis only (never for output). */
function decodeForReading(v: string): string {
  if (!v.includes('\\')) return v;
  return v.replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_m, hex: string | undefined, ch: string | undefined) => (hex ? String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16)) || 0xfffd) : (ch ?? '')));
}

/** Does a media query list apply to a 390 px phone in light mode? true / false / null (can't tell). */
export function mediaApplies(prelude: string): boolean | null {
  const list = prelude.replace(/^@media\s*/i, '').trim();
  if (!list) return true;
  let unknown = false;
  for (const q0 of list.split(',')) {
    let q = q0.trim().toLowerCase();
    let not = false;
    if (q.startsWith('not ')) {
      not = true;
      q = q.slice(4).trim();
    }
    q = q.replace(/^only\s+/, '');
    let ok: boolean | null = true;
    for (const part of q.split(/\s+and\s+/)) {
      const p = part.trim();
      if (!p) continue;
      let r: boolean | null;
      const f = /^\(\s*([a-z-]+)\s*(?::\s*([^)]*))?\)$/.exec(p);
      if (!f) r = /^(screen|all)$/.test(p) ? true : /^(print|speech|tv|projection|handheld|braille|embossed|aural|tty)$/.test(p) ? false : null;
      else {
        const [, name, val = ''] = f;
        const px = toPxValue(val);
        if (/^(max-(device-)?width)$/.test(name)) r = Number.isFinite(px) ? 390 <= px : null;
        else if (/^(min-(device-)?width)$/.test(name)) r = Number.isFinite(px) ? 390 >= px : null;
        else if (/^(max-(device-)?height)$/.test(name)) r = Number.isFinite(px) ? 844 <= px : null;
        else if (/^(min-(device-)?height)$/.test(name)) r = Number.isFinite(px) ? 844 >= px : null;
        else if (name === 'prefers-color-scheme') r = val.trim() === 'light';
        else if (name === 'orientation') r = val.trim() === 'portrait';
        else if (/resolution|device-pixel-ratio|^hover$|^pointer$|^any-/.test(name)) r = true;
        else r = null;
      }
      if (r === false) {
        ok = false;
        break;
      }
      if (r === null) ok = null;
    }
    if (ok === null) {
      unknown = true;
      continue;
    }
    if (not ? !ok : ok) return true;
  }
  return unknown ? null : false;
}

function toPxValue(v: string): number {
  const m = /^(-?[\d.]+)(px|em|rem)?$/i.exec(v.trim().replace(/\s+/g, ''));
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  return m[2] && m[2].toLowerCase() !== 'px' ? n * 16 : n;
}

/** The email's sheets read for hiding: rules that apply at phone width, bucketed by their rightmost key. */
export function hideSheet(cssTexts: string[]): HideSheet {
  const sheet: HideSheet = { buckets: new Map(), universal: [], budget: { left: 250_000, exhausted: false }, unverified: false };
  let order = 0;
  let count = 0;
  const add = (prelude: string, body: string): void => {
    const decls = readDeclarations(body, HIDE_PROPS);
    if (!decls.size) return;
    for (const raw of prelude.split(',')) {
      const sel = parseSelector(raw);
      if (!sel) {
        if (raw.trim()) sheet.unverified = true;
        continue;
      }
      if (++count > 1000) {
        sheet.unverified = true;
        return;
      }
      const rule: Rule = { sel, spec: specificity(sel), order: order++, decls };
      const right = sel.parts[0];
      const key = right.id ? `#${right.id}` : right.classes.length ? `.${right.classes[0]}` : right.tag ? right.tag : '';
      if (!key) {
        if (sheet.universal.length >= 50) {
          sheet.unverified = true;
          continue;
        }
        sheet.universal.push(rule);
        continue;
      }
      const b = sheet.buckets.get(key);
      if (b) b.push(rule);
      else sheet.buckets.set(key, [rule]);
    }
  };
  const walk = (css: string, depth: number, parentSel: string | null): void => {
    if (depth > 4) return;
    for (const block of splitBlocks(css)) {
      const p = block.prelude;
      if (/^@media/i.test(p)) {
        const m = mediaApplies(p);
        if (m === null) sheet.unverified = true;
        if (m) walk(block.body, depth + 1, parentSel);
        continue;
      }
      if (/^@(supports|layer|document|-moz-document)\b/i.test(p)) {
        walk(block.body, depth + 1, parentSel); // conditions we don't evaluate are taken as true
        continue;
      }
      if (p.startsWith('@')) continue;
      const sel = parentSel ? p.split(',').map((c) => (c.includes('&') ? c.replace(/&/g, parentSel) : `${parentSel} ${c.trim()}`)).join(',') : p;
      // CSS nesting: rules inside a rule body
      if (block.body.includes('{')) walk(block.body, depth + 1, sel);
      add(sel, block.body.includes('{') ? block.body.replace(/[^;{}]{0,300}\{[^{}]*\}/g, '') : block.body);
    }
  };
  let budget = MAX_CSS_CHARS;
  for (const raw of cssTexts) {
    if (budget <= 0) break;
    const css = raw.slice(0, budget);
    budget -= css.length;
    walk(stripComments(css), 0, null);
  }
  return sheet;
}

const EMPTY: HideSheet = { buckets: new Map(), universal: [], budget: { left: 0, exhausted: false }, unverified: false };

/** The winning value of each hiding property for one element: sheet rules by importance, origin, specificity, order; the style attribute on top. */
export function computedHiding(el: PElement, sheet: HideSheet = EMPTY): Map<string, string> {
  const candidates: Rule[] = [];
  const id = attr(el, 'id');
  if (id) candidates.push(...(sheet.buckets.get(`#${id}`) || []));
  for (const c of classList(el).slice(0, 20)) candidates.push(...(sheet.buckets.get(`.${c}`) || []));
  candidates.push(...(sheet.buckets.get(el.tagName) || []), ...sheet.universal);
  const win = new Map<string, { value: string; rank: number[] }>();
  const better = (a: number[], b: number[]): boolean => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return true;
  };
  for (const r of candidates) {
    if (sheet.budget.exhausted) {
      sheet.unverified = true;
      break;
    }
    if (!matches(el, r.sel, sheet.budget)) continue;
    for (const [prop, d] of r.decls) {
      const rank = [d.important ? 1 : 0, 0, r.spec, r.order];
      const cur = win.get(prop);
      if (!cur || better(rank, cur.rank)) win.set(prop, { value: d.value, rank });
    }
  }
  const style = attr(el, 'style');
  if (style) {
    for (const [prop, d] of readDeclarations(style, HIDE_PROPS)) {
      const rank = [d.important ? 1 : 0, 1, 0, 0];
      const cur = win.get(prop);
      if (!cur || better(rank, cur.rank)) win.set(prop, { value: d.value, rank });
    }
  }
  const out = new Map<string, string>();
  for (const [k, v] of win) out.set(k, v.value);
  return out;
}

const OFFSCREEN = -1000;

/** Hidden from the eye by its own styles (sheet + inline). Font size is judged by the caller (leaves only). */
export function hidesElement(st: Map<string, string>): boolean {
  const num = (v: string | undefined): number => (v === undefined ? NaN : toPxValue(v.replace(/!important/g, '')));
  if ((st.get('display') || '').startsWith('none')) return true;
  if (/^(hidden|collapse)/.test(st.get('visibility') || '')) return true;
  const op = parseFloat(st.get('opacity') || '1');
  if (Number.isFinite(op) && op < 0.1) return true;
  const clips = /hidden|clip/.test(`${st.get('overflow') || ''} ${st.get('overflow-y') || ''} ${st.get('overflow-x') || ''}`);
  if (clips) {
    for (const p of ['height', 'max-height', 'width', 'max-width']) {
      const v = num(st.get(p));
      if (Number.isFinite(v) && v <= 2) return true;
    }
  }
  if (/absolute|fixed/.test(st.get('position') || '')) {
    for (const p of ['left', 'top', 'right']) {
      const v = num(st.get(p));
      if (Number.isFinite(v) && (v <= OFFSCREEN || v >= 5000)) return true;
    }
  }
  const ti = num(st.get('text-indent'));
  if (Number.isFinite(ti) && ti <= OFFSCREEN) return true;
  if (/rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)|rect\(\s*1px[\s,]+1px[\s,]+1px[\s,]+1px\s*\)/.test(st.get('clip') || '')) return true;
  if (/inset\(\s*(50|100)%|circle\(\s*0/.test(st.get('clip-path') || '')) return true;
  if (/scale[xy]?\(\s*0(\.0+)?\s*(,\s*0(\.0+)?\s*)?\)/.test(st.get('transform') || '')) return true;
  const color = st.get('color') || '';
  if (color === 'transparent' || /rgba\([^)]*,\s*0(\.0+)?\s*\)|hsla\([^)]*,\s*0(\.0+)?\s*\)|#[0-9a-f]{6}00\b|#[0-9a-f]{3}0\b/.test(color)) return true;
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
  return v.replace(/\\([0-9a-f]{1,6})\s?|\\([^\n0-9a-f])/gi, (_m, hex: string | undefined, ch: string | undefined) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\ufffd';
    }
    return ch ?? '';
  });
}

/** Characters that change a declaration's structure. */
const STRUCTURAL = /[;{}"'<\\\u0000-\u001f]|\/\*|\*\//g;

/**
 * One declaration's text, decoded for checking and output — or null when it can't be emitted safely:
 * decoding must not CREATE structure (an escaped "\\3b" is an identifier character to a browser but a
 * real ";" after decoding), braces are never allowed in a value, and strings must be closed.
 */
function safeDecl(raw: string): string | null {
  const t = raw.replace(/[\r\n\t\f]+/g, ' ').trim();
  if (/[{}]/.test(t)) return null;
  const decoded = decodeEscapes(t);
  if (decoded === null) return null;
  if (decoded !== t) {
    const before = (t.replace(/\\([0-9a-f]{1,6})\s?|\\./gi, '').match(STRUCTURAL) || []).length;
    const after = (decoded.match(STRUCTURAL) || []).length;
    if (after > before) return null;
  }
  if (/[\\{}<\u0000-\u001f]|\/\*/.test(decoded)) return null;
  if ((decoded.match(/"/g) || []).length % 2 || (decoded.match(/'/g) || []).length % 2) return null;
  return decoded;
}

/** A declaration list (style attribute or rule body) made safe: fixed/sticky → static, no script URLs. */
export function sanitizeDeclarations(decls: string, transform?: DeclTransform): string {
  const out: string[] = [];
  for (const d of splitDeclarations(decls)) {
    const i = d.indexOf(':');
    if (i <= 0) continue;
    const prop = safeDecl(d.slice(0, i).toLowerCase());
    let value = safeDecl(d.slice(i + 1));
    if (!prop || !value || !/^(?:--|-)?[a-z][a-z0-9-]*$/.test(prop)) continue;
    // the frame's colour scheme is ours to set (paper is light, sender is dark): a sender's
    // :root{color-scheme:light dark} would turn default text white on the white card under a dark OS
    if (prop === 'color-scheme' || prop === 'supported-color-schemes') continue;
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
    // "not all and (prefers-color-scheme: dark)" means light
    const negated = /^\s*not\s/i.test(q);
    const wants = m[1].toLowerCase() === 'dark' ? (negated ? 'light' : 'dark') : negated ? 'dark' : 'light';
    if (wants !== scheme) continue;
    if (negated) {
      // the rest of a negated query can't be kept without changing its meaning: keep it unconditionally only when it was just "not all and (…)"
      if (/^\s*not\s+(all|screen)\s+and\s+\([^)]*\)\s*$/i.test(q)) kept.push('all');
      continue;
    }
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
    if (BAD_VALUE.test(p) || /[{};<]/.test(p)) continue;
    out.push(`${p}{${sanitizeDeclarations(block.body, transform)}}`);
  }
  return out.join('\n');
}
