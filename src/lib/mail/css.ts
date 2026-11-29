/**
 * Just enough CSS understanding for zoning and rendering (docs/RENDERING.md §4.3, §7.3):
 *  - which simple selectors the email's own <style> hides or shows — at desktop and at phone width
 *    (responsive mail hides the desktop variant and reveals a mobile one with !important);
 *  - whether the sender opted into dark mode (prefers-color-scheme rules / color-scheme meta);
 *  - a CSS sanitizer for the visual render (no @import, no remote fonts, no fixed/sticky, no
 *    expression()/behavior/-moz-binding, url() only for images).
 * No full cascade: only the properties that can hide text (display, visibility, opacity, clipped
 * boxes, positions, clip, transform, colours, font size), cascaded over selectors made of tags, ids,
 * classes, attribute tests, :not() and the structural pseudo-classes, joined by any combinator.
 * Dynamic states (:hover, :focus…) and pseudo-elements never apply at rest; any other pseudo-class
 * is dropped, so its rule applies MORE widely than it should (fail closed: over-hiding is silence,
 * under-hiding would read what the sender hid).
 */
import { attr, classList, isElement, type PElement } from './html-tree';

type Structural = { kind: 'first-child' | 'last-child' | 'only-child' | 'first-of-type' | 'last-of-type' | 'only-of-type' | 'root' | 'empty' } | { kind: 'nth-child' | 'nth-last-child' | 'nth-of-type' | 'nth-last-of-type'; a: number; b: number };

interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: { name: string; op: '' | '=' | '~=' | '^=' | '$=' | '*=' | '|='; value: string; ci?: boolean }[];
  /** :not(…) of simple compounds */
  nots?: Compound[];
  pseudos?: Structural[];
  /** a pseudo-class we don't evaluate was dropped: the compound matches more than it should */
  approx?: true;
}

type Combinator = ' ' | '>' | '+' | '~';

/** Compounds right to left, with the combinator that joins each to the one on its left. */
interface Selector {
  parts: Compound[];
  combinators: Combinator[];
  /** per part index: "this element or one of its ancestors matches parts[i…]" (descendant matching, memoized) */
  memo?: WeakMap<PElement, boolean>[];
}

/** Never matches at rest (:hover, ::before…): the rule is not part of what is on screen. */
const SKIP = 'skip' as const;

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
      out.push({ prelude: css.slice(i, semi).replace(/\s+/g, ' ').trim(), body: '' });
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
    // whitespace runs collapsed: comments stripped between tabs rebuild runs the HTML parser had capped,
    // and every prelude parser splits on \s+ (quadratic on a 100 KB run)
    out.push({ prelude: css.slice(i, open).replace(/\s+/g, ' ').trim(), body: css.slice(open + 1, Math.max(open + 1, j - 1)) });
    i = j;
  }
  return out;
}

// idents may be non-ASCII and carry CSS escapes ("sm\:hidden", "w-1\/2", ".é")
const COMPOUND_RE = /^([a-z_\u00a0-\uffff][\w\u00a0-\uffff-]*|\*)?((?:[.#](?:[\w\u00a0-\uffff-]|\\[^\n])+|\[\s*[\w\u00a0-\uffff-]+\s*(?:[~^$*|]?=\s*(?:"[^"]*"|'[^']*'|[\w\u00a0-\uffff-]+)\s*(?:\s[is])?\s*)?\])*)$/i;

/** States that are not the email at rest (nothing is hovered, focused or filled in when it is read). */
const DYNAMIC = /^(hover|focus|focus-within|focus-visible|active|visited|target|target-within|checked|disabled|enabled|indeterminate|placeholder-shown|autofill|-webkit-autofill|default|invalid|valid|user-invalid|user-valid|in-range|out-of-range|required|optional|read-only|read-write|playing|paused|fullscreen|modal|picture-in-picture|popover-open|open|closed|current|past|future|blank|defined)$/;
const LEGACY_ELEMENT = /^(before|after|first-line|first-letter)$/;
const SIMPLE_STRUCTURAL = new Set(['first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type', 'root', 'empty']);

function unescapeIdent(s: string): string {
  return s.includes('\\') ? s.replace(/\\([0-9a-f]{1,6})\s?|\\([^\n])/gi, (_m, hex: string | undefined, ch: string | undefined) => (hex ? String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16)) || 0xfffd) : (ch ?? ''))) : s;
}

/** "an+b" / odd / even / 3 → { a, b }; null if not one of those (e.g. "2n+1 of .x"). */
function parseNth(arg: string): { a: number; b: number } | null {
  const t = arg.replace(/\s+/g, '').toLowerCase();
  if (t === 'odd') return { a: 2, b: 1 };
  if (t === 'even') return { a: 2, b: 0 };
  const m = /^([+-]?\d*)n([+-]\d+)?$|^([+-]?\d+)$/.exec(t);
  if (!m) return null;
  if (m[3] !== undefined) return { a: 0, b: parseInt(m[3], 10) };
  const a = m[1] === '' || m[1] === '+' ? 1 : m[1] === '-' ? -1 : parseInt(m[1], 10);
  return { a, b: m[2] ? parseInt(m[2], 10) : 0 };
}

/**
 * One compound ("td.hide:first-child:not(.x)") → its tests. SKIP when it can't match at rest
 * (dynamic state, pseudo-element); null when it isn't a selector we can read at all.
 */
function parseCompound(src0: string): Compound | null | typeof SKIP {
  const nots: Compound[] = [];
  const pseudos: Structural[] = [];
  let approx = false;
  let rest = '';
  // attribute tests are copied; pseudo-classes are taken out and read; everything else is the compound
  const re = /\[[^\]]*\]|::?[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?|(?:\\[^\n]|[^[:\\])+/y;
  for (let i = 0; i < src0.length; ) {
    re.lastIndex = i;
    const m = re.exec(src0);
    if (!m) return null;
    i = re.lastIndex;
    const tok = m[0];
    if (tok[0] !== ':') {
      rest += tok;
      continue;
    }
    if (tok.startsWith('::')) return SKIP;
    const paren = tok.indexOf('(');
    const name = (paren < 0 ? tok.slice(1) : tok.slice(1, paren)).toLowerCase();
    const arg = paren < 0 ? '' : tok.slice(paren + 1, -1);
    if (LEGACY_ELEMENT.test(name) || DYNAMIC.test(name) || /^-(webkit|moz|ms)-/.test(name)) return SKIP;
    if (name === 'not') {
      const inner: Compound[] = [];
      let usable = true;
      for (const x of arg.split(',')) {
        const c = parseCompound(x.trim());
        if (c === SKIP) inner.push({ classes: [], attrs: [], tag: '\u0000' }); // :not(:hover) — true at rest
        else if (!c || c.nots || c.approx) usable = false;
        else inner.push(c);
      }
      // a :not() we can't read is dropped: the compound matches more (never less) than it should
      if (usable) nots.push(...inner);
      else approx = true;
      continue;
    }
    if (name === 'link' || name === 'any-link') {
      rest += '[href]';
      continue;
    }
    if (SIMPLE_STRUCTURAL.has(name) && paren < 0) {
      pseudos.push({ kind: name as 'root' });
      continue;
    }
    if (/^nth-(last-)?(child|of-type)$/.test(name)) {
      const nth = parseNth(arg);
      if (nth) pseudos.push({ kind: name as 'nth-child', ...nth });
      else approx = true;
      continue;
    }
    // :is() :where() :has() :lang() :dir() … — not evaluated
    approx = true;
  }
  const extra = nots.length || pseudos.length || approx;
  if (rest === '' && extra) return { classes: [], attrs: [], ...(nots.length ? { nots } : {}), ...(pseudos.length ? { pseudos } : {}), ...(approx ? { approx: true as const } : {}) };
  const m = COMPOUND_RE.exec(rest);
  if (!m) return null;
  const c: Compound = { tag: m[1] && m[1] !== '*' ? m[1].toLowerCase() : undefined, classes: [], attrs: [] };
  for (const part of m[2].match(/[.#](?:[\w\u00a0-\uffff-]|\\[^\n])+|\[[^\]]*\]/g) || []) {
    if (part.startsWith('.')) c.classes.push(unescapeIdent(part.slice(1)));
    else if (part.startsWith('#')) c.id = unescapeIdent(part.slice(1));
    else {
      const a = /^\[\s*([\w\u00a0-\uffff-]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([\w\u00a0-\uffff-]+))\s*(?:\s([is]))?\s*)?\]$/i.exec(part);
      if (!a) return null;
      c.attrs.push({ name: a[1].toLowerCase(), op: (a[2] || '') as Compound['attrs'][number]['op'], value: a[3] ?? a[4] ?? a[5] ?? '', ci: (a[6] || '').toLowerCase() === 'i' || undefined });
    }
  }
  if (!c.tag && !c.id && !c.classes.length && !c.attrs.length && m[1] !== '*' && !extra) return null;
  if (nots.length) c.nots = nots;
  if (pseudos.length) c.pseudos = pseudos;
  if (approx) c.approx = true;
  return c;
}

/** Splits a selector into compounds and combinators, respecting [attr = "a b"], :not( … ) and escapes. */
function tokenize(sel: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (ch === '\\' && i + 1 < sel.length) {
      cur += ch + sel[++i];
      continue;
    }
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
      if (!/\s/.test(ch)) out.push(ch);
      continue;
    }
    cur += ch;
  }
  if (quote || depth) return null;
  if (cur) out.push(cur);
  return out;
}

/** Valid CSS we don't evaluate (namespaces, nesting leftovers, very long chains): it could hide anything. */
const UNSUPPORTED = 'unsupported' as const;

/**
 * "table.mobile td.hide", "div > .x", "li:first-child + li". SKIP: can't match at rest. null: not a valid
 * selector — browsers drop the whole rule too (a stray "}" or "@media" in the prelude, "[if mso]>").
 */
function parseSelector(sel: string): Selector | null | typeof SKIP | typeof UNSUPPORTED {
  const s = sel.trim();
  if (!s) return null;
  const bare = s.slice(0, 2000).replace(/\\[^\n]|"[^"]*"|'[^']*'|\[[^\]]*\]|\((?:[^()]|\([^()]*\))*\)/g, '');
  if (/[{};@!<]/.test(bare)) return null;
  if (s.length > 300 || /[&|]/.test(bare)) return UNSUPPORTED;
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
    if (c === SKIP) return SKIP;
    if (!c) return null;
    if (parts.length) combinators.push(pending);
    parts.push(c);
    pending = ' ';
  }
  if (!parts.length) return null;
  if (parts.length > 8) return UNSUPPORTED;
  return { parts, combinators };
}

function specificity(sel: Selector): number {
  let n = 0;
  for (const c of sel.parts) n += (c.id ? 100 : 0) + 10 * (c.classes.length + c.attrs.length + (c.pseudos?.length ?? 0)) + (c.tag ? 1 : 0);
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
  if (c.pseudos) for (const p of c.pseudos) if (!structural(el, p)) return false;
  return true;
}

interface SiblingInfo {
  n: number;
  els: PElement[];
  index: Map<PElement, number>;
  typeIndex: Map<PElement, number>;
  typeCount: Map<string, number>;
}
/** Element children of a parent, indexed once (structural pseudo-classes and sibling combinators stay linear). */
const SIBLINGS = new WeakMap<object, SiblingInfo>();
function siblingInfo(el: PElement): SiblingInfo {
  const p = (el.parentNode || {}) as { childNodes?: unknown[] };
  const kids = p.childNodes || [];
  const hit = SIBLINGS.get(p);
  if (hit && hit.n === kids.length) return hit;
  const info: SiblingInfo = { n: kids.length, els: [], index: new Map(), typeIndex: new Map(), typeCount: new Map() };
  for (const c of kids) {
    if (!isElement(c)) continue;
    info.index.set(c, info.els.length);
    info.els.push(c);
    const t = info.typeCount.get(c.tagName) ?? 0;
    info.typeIndex.set(c, t);
    info.typeCount.set(c.tagName, t + 1);
  }
  SIBLINGS.set(p, info);
  return info;
}

function structural(el: PElement, p: Structural): boolean {
  if (p.kind === 'root') return el.tagName === 'html';
  if (p.kind === 'empty') return !el.childNodes.some((c) => isElement(c) || ((c as { value?: string }).value ?? '') !== '');
  if (!isElement(el.parentNode)) return p.kind !== 'nth-child' && p.kind !== 'nth-last-child' && p.kind !== 'nth-of-type' && p.kind !== 'nth-last-of-type'; // the root element is first, last and only
  const info = siblingInfo(el);
  const typed = /of-type$/.test(p.kind);
  const i = (typed ? info.typeIndex.get(el) : info.index.get(el)) ?? -1;
  const count = typed ? info.typeCount.get(el.tagName) ?? 0 : info.els.length;
  if (i < 0) return false;
  switch (p.kind) {
    case 'first-child':
    case 'first-of-type':
      return i === 0;
    case 'last-child':
    case 'last-of-type':
      return i === count - 1;
    case 'only-child':
    case 'only-of-type':
      return count === 1;
    default: {
      if (!('a' in p)) return false;
      const pos = /last/.test(p.kind) ? count - i : i + 1;
      if (p.a === 0) return pos === p.b;
      const n = (pos - p.b) / p.a;
      return Number.isInteger(n) && n >= 0;
    }
  }
}

function parentElement(el: PElement): PElement | null {
  const p = el.parentNode as unknown;
  return isElement(p) ? p : null;
}

/** Up to 200 element siblings before el, nearest first. */
function previousElements(el: PElement): PElement[] {
  const info = siblingInfo(el);
  const i = info.index.get(el) ?? 0;
  return info.els.slice(Math.max(0, i - 200), i).reverse();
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
    for (const s of comb === '+' ? prev.slice(0, 1) : prev) if (matchCompound(s, next, budget) && matchUp(s, sel, i + 1, budget)) return true;
    return false;
  }
  return ancestorMatches(el, sel, i + 1, budget);
}

/**
 * Does some ancestor of el match parts[j], with the rest of the chain above it? Memoized per selector
 * and element ("a, or one of a's ancestors, matches"), so a rule is matched against each element once
 * however many descendants ask — the browsers' answer to `.x .y` rules over deep trees.
 */
function ancestorMatches(el: PElement, sel: Selector, j: number, budget: Budget): boolean {
  const memo = ((sel.memo ||= [])[j] ||= new WeakMap<PElement, boolean>());
  const chain: PElement[] = [];
  let result = false;
  for (let a = parentElement(el); a; a = parentElement(a)) {
    const hit = memo.get(a);
    if (hit !== undefined) {
      result = hit;
      break;
    }
    chain.push(a);
  }
  // top down: inclusive(a) = a matches || inclusive(parent of a)
  for (let k = chain.length - 1; k >= 0; k--) {
    const a = chain[k];
    if (!result) result = matchCompound(a, sel.parts[j], budget) && matchUp(a, sel, j, budget);
    if (budget.exhausted) return false;
    memo.set(a, result);
  }
  return result;
}

export function matches(el: PElement, sel: Selector, budget: Budget = { left: 1e6, exhausted: false }): boolean {
  return matchCompound(el, sel.parts[0], budget) && matchUp(el, sel, 0, budget);
}

// ── the hiding cascade ───────────────────────────────────────────────────────

/** The properties that can take text out of sight. */
const HIDE_PROPS = new Set(['display', 'visibility', 'opacity', 'overflow', 'overflow-x', 'overflow-y', 'height', 'max-height', 'width', 'max-width', 'position', 'left', 'top', 'right', 'clip', 'clip-path', 'transform', 'color', 'font-size', 'font', 'text-indent', 'line-height', 'background', 'background-color', 'background-image']);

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
  /**
   * Something that could hide text was not evaluated (a rule over the caps, a selector we can't read,
   * the matching budget spent): what the analysis calls visible may not be. The caller fails closed.
   */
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
      const range = f ? undefined : rangeApplies(p);
      if (range !== undefined) r = range;
      else if (!f) r = /^(screen|all)$/.test(p) ? true : /^(print|speech|tv|projection|handheld|braille|embossed|aural|tty)$/.test(p) ? false : null;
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

/** Media Queries 4 ranges: "(width < 600px)", "(600px >= width)", "(400px <= width <= 700px)". undefined: not a range. */
function rangeApplies(p: string): boolean | null | undefined {
  const m = /^\(\s*(?:([\d.]+[a-z]*)\s*(<=|>=|<|>|=)\s*)?(width|height|device-width|device-height)\s*(?:(<=|>=|<|>|=)\s*([\d.]+[a-z]*)\s*)?\)$/i.exec(p);
  if (!m || (!m[1] && !m[4])) return undefined;
  const size = /height/i.test(m[3]) ? 844 : 390;
  const cmp = (a: number, op: string, b: number): boolean => (op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : op === '>=' ? a >= b : a === b);
  let ok = true;
  if (m[1]) {
    const v = toPxValue(m[1]);
    if (!Number.isFinite(v)) return null;
    ok = ok && cmp(v, m[2], size);
  }
  if (m[4]) {
    const v = toPxValue(m[5]);
    if (!Number.isFinite(v)) return null;
    ok = ok && cmp(size, m[4], v);
  }
  return ok;
}

function toPxValue(v: string): number {
  const m = /^(-?[\d.]+)(px|em|rem)?$/i.exec(v.trim().replace(/\s+/g, ''));
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  return m[2] && m[2].toLowerCase() !== 'px' ? n * 16 : n;
}

/** Rules kept at most (memory: the sheet is already capped at MAX_CSS_CHARS); rules without a key are matched against every element. */
const MAX_RULES = 20_000;
const MAX_UNIVERSAL = 200;

/** Can these declarations take text out of sight? (line-height alone can't; colours can, against a background.) */
function canHide(decls: Map<string, Decl>): boolean {
  for (const k of decls.keys()) if (k !== 'line-height') return true;
  return false;
}

/** Classes and ids a selector requires (outside :not()) — a rule naming one the email never uses can't match. */
function requiredKeys(sel: Selector): string[] {
  const out: string[] = [];
  for (const c of sel.parts) {
    if (c.id) out.push(`#${c.id}`);
    for (const k of c.classes) out.push(`.${k}`);
  }
  return out;
}

/**
 * The email's sheets read for hiding: rules that apply at phone width, bucketed by their rightmost key.
 * `present` (the classes and ids the document uses) drops rules that can never match, for free.
 */
export function hideSheet(cssTexts: string[], present?: Set<string>): HideSheet {
  const sheet: HideSheet = { buckets: new Map(), universal: [], budget: { left: 250_000, exhausted: false }, unverified: false };
  let order = 0;
  let count = 0;
  const add = (prelude: string, body: string): void => {
    const decls = readDeclarations(body, HIDE_PROPS);
    if (!decls.size || !canHide(decls)) return;
    for (const raw of splitSelectorList(prelude)) {
      const sel = parseSelector(raw);
      if (sel === SKIP || sel === null) continue;
      if (sel === UNSUPPORTED) {
        // valid, but not something we evaluate: it could hide anything
        sheet.unverified = true;
        continue;
      }
      if (present && requiredKeys(sel).some((k) => !present.has(k))) continue;
      if (++count > MAX_RULES) {
        sheet.unverified = true;
        return;
      }
      const rule: Rule = { sel, spec: specificity(sel), order: order++, decls };
      const right = sel.parts[0];
      const key = right.id ? `#${right.id}` : right.classes.length ? `.${right.classes[0]}` : right.tag ? right.tag : '';
      if (!key) {
        if (sheet.universal.length >= MAX_UNIVERSAL) {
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
  const walk = (css: string, depth: number, parents: string[] | null): void => {
    if (depth > 4) return;
    for (const block of splitBlocks(css)) {
      const p = block.prelude;
      if (/^@media/i.test(p)) {
        // a query we can't evaluate is taken as applying (fail closed: its hiding rules count)
        if (mediaApplies(p) !== false) walk(block.body, depth + 1, parents);
        continue;
      }
      if (/^@(supports|layer|document|-moz-document|container|scope)\b/i.test(p)) {
        walk(block.body, depth + 1, parents); // conditions we don't evaluate are taken as true
        continue;
      }
      if (p.startsWith('@')) continue;
      // CSS nesting: each nested selector is expanded against EACH parent selector
      const own = splitSelectorList(p);
      const sels = parents ? parents.flatMap((par) => own.map((c) => (c.includes('&') ? c.replace(/&/g, par) : `${par} ${c.trim()}`))) : own;
      if (block.body.includes('{')) walk(block.body, depth + 1, sels.slice(0, 50));
      add(sels.join(','), block.body.includes('{') ? block.body.replace(/[^;{}]{0,300}\{[^{}]*\}/g, '') : block.body);
    }
  };
  let budget = MAX_CSS_CHARS;
  for (const raw of cssTexts) {
    if (budget <= 0) {
      sheet.unverified = true;
      break;
    }
    const css = raw.slice(0, budget);
    if (raw.length > budget) sheet.unverified = true;
    budget -= css.length;
    walk(stripComments(css), 0, null);
  }
  return sheet;
}

/** "a, b:not(.c, .d), [x=','] e" → its selectors (commas inside (), [] and strings don't split). */
function splitSelectorList(list: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (ch === '\\' && i + 1 < list.length) {
      cur += ch + list[++i];
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.filter((x) => x.trim());
}

const EMPTY: HideSheet = { buckets: new Map(), universal: [], budget: { left: 0, exhausted: false }, unverified: false };

/** The winning value of each hiding property for one element: sheet rules by importance, origin, specificity, order; the style attribute on top. */
export function computedHiding(el: PElement, sheet: HideSheet = EMPTY): Map<string, string> {
  const candidates: Rule[] = [];
  const id = attr(el, 'id');
  if (id) candidates.push(...(sheet.buckets.get(`#${id}`) || []));
  for (const c of new Set(classList(el))) candidates.push(...(sheet.buckets.get(`.${c}`) || []));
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
    // never-wrapping text (a bounce's raw headers, a log pasted in with white-space:pre) wraps, as in
    // Gmail: one 1,900 px line must not zoom the whole message down to unreadable
    if (prop === 'white-space' && /^\s*pre\s*(!\s*important)?\s*$/i.test(value)) value = value.replace(/pre/i, 'pre-wrap');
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
/**
 * The media query list as a window `width` px wide sees it: queries whose width conditions fail are
 * dropped, the width conditions of the others are taken as met (removed). null when nothing is left.
 * Anything we can't read is kept as it is.
 */
export function atViewportWidth(prelude: string, width: number): string | null {
  const list = prelude.replace(/^@media\s*/i, '').trim();
  if (!list) return prelude;
  const kept: string[] = [];
  // a length needs a unit (only 0 may go without): `(min-width:480)` is invalid, and a browser drops the query
  const px = (n: string, u?: string): number => (!u && parseFloat(n) !== 0 ? NaN : parseFloat(n) * (u && u.toLowerCase() !== 'px' ? 16 : 1));
  const cmp = (a: number, op: string, b: number): boolean => (op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b);
  for (const q0 of list.split(',')) {
    const q = q0.trim();
    if (/^not\s/i.test(q)) {
      kept.push(q);
      continue;
    }
    let fails = false;
    const rest: string[] = [];
    for (const part of q.split(/\s+and\s+/i)) {
      const t = part.trim();
      // width only: device-width is the screen's (a desktop's is ≥ 1024 px), which the frame already reports
      const f = /^\(\s*(max|min)-width\s*:\s*([\d.]+)(px|em|rem)?\s*\)$/i.exec(t);
      const r = f ? null : /^\(\s*(?:([\d.]+)(px|em|rem)?\s*(<=|>=|<|>)\s*)?width\s*(?:(<=|>=|<|>)\s*([\d.]+)(px|em|rem)?\s*)?\)$/i.exec(t);
      if (f) {
        const v = px(f[2], f[3]);
        if (Number.isNaN(v) || (f[1].toLowerCase() === 'max' ? width > v : width < v)) fails = true;
      } else if (r && (r[1] || r[5])) {
        if ((r[1] && !cmp(px(r[1], r[2]), r[3], width)) || (r[5] && !cmp(width, r[4], px(r[5], r[6])))) fails = true;
      } else rest.push(t);
    }
    if (fails) continue;
    const kept1 = rest.filter((x) => !/^only$/i.test(x)).join(' and ').replace(/^only\s+/i, '');
    kept.push(kept1 && !/^and\b/i.test(kept1) ? kept1 : 'all');
  }
  return kept.length ? `@media ${kept.join(', ')}` : null;
}

/**
 * `viewport`: the window width the email's width media queries are judged against. Gmail web judges them
 * against the browser window, not the message pane — so a 700 px desktop pane must not get the sender's
 * phone layout ("@media (max-width: 699px)"); on phones the frame's own width decides, as everywhere.
 */
export function sanitizeStylesheet(css: string, transform?: DeclTransform, depth = 0, scheme: 'light' | 'dark' = 'light', viewport?: number): string {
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
      if (viewport) {
        const v = atViewportWidth(p, viewport);
        if (v === null) continue;
        p = v;
      }
    }
    if (/^@(media|supports)/i.test(p)) {
      if (/[{}<]/.test(p)) continue;
      out.push(`${p}{${sanitizeStylesheet(block.body, transform, depth + 1, scheme, viewport)}}`);
      continue;
    }
    if (p.startsWith('@')) continue; // @keyframes, @page, @document …
    if (BAD_VALUE.test(p) || /[{};<]/.test(p)) continue;
    out.push(`${p}{${sanitizeDeclarations(block.body, transform)}}`);
  }
  return out.join('\n');
}
