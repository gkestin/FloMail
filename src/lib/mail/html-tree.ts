/**
 * The one HTML parser of the mail pipeline (docs/RENDERING.md §4.2): parse5, the WHATWG parsing
 * algorithm in pure JS, so the server and the browser build the SAME tree (and the same read-plan
 * hash) from the same bytes — broken mail included. Scripting is off, as in a sandboxed frame:
 * <noscript> content is markup. Small DOM-ish helpers over parse5's default tree.
 */
import { parse, serialize, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';

export type PNode = DefaultTreeAdapterTypes.ChildNode;
export type PElement = DefaultTreeAdapterTypes.Element;
export type PText = DefaultTreeAdapterTypes.TextNode;
export type PParent = DefaultTreeAdapterTypes.ParentNode;
export type PDocument = DefaultTreeAdapterTypes.Document;

/** Deeper than this, nesting carries no layout worth keeping (the real corpus peaks at 83; Chromium caps at 512). */
export const MAX_DEPTH = 160;

export function parseHtml(html: string): PDocument {
  const doc = parse(html, { scriptingEnabled: false });
  flattenDeep(doc);
  return doc;
}

/** Never content, wherever they are: their text is code, metadata or a separate document. */
const NOT_CONTENT = new Set(['style', 'script', 'noscript', 'template', 'title', 'svg', 'math', 'head', 'object', 'iframe', 'embed', 'xml']);

/** Hidden by its own markup (the sheet can't be judged once the wrappers it targets are gone). */
function hiddenByMarkup(el: PElement): boolean {
  for (const a of el.attrs) {
    if (a.name === 'hidden') return true;
    if (a.name === 'style' && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.value.slice(0, 2000))) return true;
  }
  return false;
}

/** The element at the depth limit that took in what was below it: its visibility can't be verified. */
export function isFlattened(el: PElement): boolean {
  return (el as { fmFlat?: boolean }).fmFlat === true;
}

/**
 * Elements nested deeper than MAX_DEPTH lose their wrappers: their descendants' text and leaf elements
 * (img, br, hr) are re-parented, in order, under the element at the limit. Keeps every recursive walk
 * bounded (a 17 KB email of 500 nested tables would otherwise overflow the stack). Iterative.
 * Only hostile mail nests this deep (the corpus peaks at 83): what was hidden by markup or is never
 * content (<style>, <script>…) is dropped, and the element is flagged (`isFlattened`) so the analyzer
 * shows the rest but never reads it aloud or gives it to the agent.
 */
function flattenDeep(doc: PDocument): void {
  const stack: { node: PParent; depth: number }[] = [{ node: doc, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    // Whitespace runs of 200+ characters carry no layout (even in <pre>) and are what makes regex
    // heuristics slow: cut them down once, here, for every consumer.
    for (const c of node.childNodes) {
      if (isText(c) && c.value.length >= 200 && /\s{200}/.test(c.value)) c.value = c.value.replace(/\s{200,}/g, (w) => (w.includes('\n') ? '\n\n' : ' '.repeat(8)));
      else if (isElement(c) && c.attrs.length) for (const a of c.attrs) if (a.value.length >= 200 && /\s{200}/.test(a.value)) a.value = a.value.replace(/\s{200,}/g, ' ');
    }
    if (depth >= MAX_DEPTH) {
      const flat: PNode[] = [];
      const todo: PNode[] = [...node.childNodes].reverse();
      while (todo.length) {
        const n = todo.pop()!;
        if (isElement(n) && (NOT_CONTENT.has(n.tagName) || hiddenByMarkup(n))) continue;
        if (isElement(n) && n.childNodes.length) {
          for (let i = n.childNodes.length - 1; i >= 0; i--) todo.push(n.childNodes[i]);
          if (BLOCK_TAGS.has(n.tagName) || n.tagName === 'tr' || n.tagName === 'td') flat.push({ nodeName: '#text', value: ' ', parentNode: null } as unknown as PNode);
          continue;
        }
        flat.push(n);
      }
      for (const n of flat) (n as { parentNode: PParent | null }).parentNode = node;
      node.childNodes = flat as PParent['childNodes'];
      (node as { fmFlat?: boolean }).fmFlat = true;
      continue;
    }
    for (const c of node.childNodes) if (isElement(c) && c.childNodes.length) stack.push({ node: c, depth: depth + 1 });
    // <template> content is a separate fragment in parse5
    const content = (node as { content?: PParent }).content;
    if (content && content.childNodes.length) stack.push({ node: content, depth: depth + 1 });
  }
}

export { serialize, serializeOuter };

export const isElement = (n: unknown): n is PElement => !!n && typeof (n as PElement).tagName === 'string';
export const isText = (n: unknown): n is PText => !!n && (n as PNode).nodeName === '#text';

export function attr(el: PElement, name: string): string | undefined {
  for (const a of el.attrs) if (a.name === name) return a.value;
  return undefined;
}

export function setAttr(el: PElement, name: string, value: string): void {
  const hit = el.attrs.find((a) => a.name === name);
  if (hit) hit.value = value;
  else el.attrs.push({ name, value });
}

export function removeAttr(el: PElement, name: string): void {
  el.attrs = el.attrs.filter((a) => a.name !== name);
}

export function hasClass(el: PElement, cls: string): boolean {
  const c = attr(el, 'class');
  if (!c) return false;
  return c.split(/\s+/).includes(cls);
}

export function classList(el: PElement): string[] {
  return (attr(el, 'class') || '').split(/\s+/).filter(Boolean);
}

export function children(n: PParent | PNode): PNode[] {
  return (n as PParent).childNodes ?? [];
}

export function elementChildren(n: PParent | PNode): PElement[] {
  return children(n).filter(isElement);
}

export function* walk(n: PParent | PNode): Generator<PNode> {
  for (const c of children(n)) {
    yield c;
    yield* walk(c);
  }
}

export function* walkElements(n: PParent | PNode): Generator<PElement> {
  for (const c of walk(n)) if (isElement(c)) yield c;
}

/** Depth-first, document order, no generators (hot path). */
function each(n: PParent | PNode, fn: (el: PElement) => boolean | void): void {
  const stack: PNode[] = [...children(n)].reverse();
  while (stack.length) {
    const c = stack.pop() as PNode;
    if (!isElement(c)) continue;
    if (fn(c) === true) return;
    const kids = c.childNodes;
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
}

export function find(n: PParent | PNode, pred: (el: PElement) => boolean): PElement | null {
  let hit: PElement | null = null;
  each(n, (el) => {
    if (pred(el)) {
      hit = el;
      return true;
    }
  });
  return hit;
}

export function findAll(n: PParent | PNode, pred: (el: PElement) => boolean): PElement[] {
  const out: PElement[] = [];
  each(n, (el) => {
    if (pred(el)) out.push(el);
  });
  return out;
}

export function textContent(n: PNode | PParent): string {
  if (isText(n)) return n.value;
  const parts: string[] = [];
  const rec = (x: PNode | PParent): void => {
    for (const c of children(x)) {
      if (isText(c)) parts.push(c.value);
      else if (isElement(c) && c.tagName !== 'style' && c.tagName !== 'script' && c.tagName !== 'title') rec(c);
    }
  };
  rec(n);
  return parts.join('');
}

/** The first non-blank text of a subtree (cheap pre-check before a full line split). */
export function firstText(n: PNode | PParent): string {
  if (isText(n)) return n.value.trim();
  for (const c of children(n)) {
    if (isElement(c) && (c.tagName === 'style' || c.tagName === 'script')) continue;
    const t = firstText(c);
    if (t) return t;
  }
  return '';
}

/** Double-encoded entities that survive parsing ("Children&#39;s") — senders' bugs; every client shows them decoded in practice. */
export function decodeLeftoverEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s
    .replace(/&#(\d{2,5});/g, (m, n: string) => (+n >= 32 && +n < 0x10000 && (+n < 0xd800 || +n > 0xdfff) ? String.fromCharCode(+n) : m))
    .replace(/&#x([0-9a-f]{2,4});/gi, (m, h: string) => {
      const n = parseInt(h, 16);
      return n >= 32 && n < 0x10000 && (n < 0xd800 || n > 0xdfff) ? String.fromCharCode(n) : m;
    })
    .replace(/&(amp|quot|apos|nbsp|bull|ndash|mdash|rsquo|lsquo|rdquo|ldquo|hellip|trade|reg|copy);/g, (_m, e: string) => ({ amp: '&', quot: '"', apos: "'", nbsp: ' ', bull: '•', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', trade: '™', reg: '®', copy: '©' })[e] as string);
}

/**
 * Whitespace-collapsed text (nbsp, zero-width and soft hyphens out). Bidi embeddings, overrides and
 * isolates go too: once the markup that closed them is gone, an unclosed one (Amazon's "Order # ‫113-…")
 * reverses the rest of the line on screen; a block's own direction is kept on the block (`rtl`).
 */
export function cleanText(s: string): string {
  return decodeLeftoverEntities(s)
    .replace(/[​-‍⁠﻿­͏؜᠎\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\s   ]+/g, ' ')
    .trim();
}

export function remove(n: PNode): void {
  const p = n.parentNode as PParent | null;
  if (!p) return;
  const i = p.childNodes.indexOf(n);
  if (i >= 0) p.childNodes.splice(i, 1);
  (n as { parentNode: PParent | null }).parentNode = null;
}

/** Replaces `n` by its children. */
export function unwrap(n: PElement): void {
  const p = n.parentNode as PParent | null;
  if (!p) return;
  const i = p.childNodes.indexOf(n);
  for (const c of n.childNodes) (c as { parentNode: PParent | null }).parentNode = p;
  // concat, not splice(...spread): an element with 100k+ children would overflow the argument list
  p.childNodes = p.childNodes.slice(0, i).concat(n.childNodes, p.childNodes.slice(i + 1));
}

export function ancestors(n: PNode): PElement[] {
  const out: PElement[] = [];
  let p = n.parentNode as PNode | null;
  while (p && isElement(p)) {
    out.push(p);
    p = p.parentNode as PNode | null;
  }
  return out;
}

export function closest(n: PNode, pred: (el: PElement) => boolean): PElement | null {
  if (isElement(n) && pred(n)) return n;
  for (const a of ancestors(n)) if (pred(a)) return a;
  return null;
}

export function body(doc: PDocument): PElement {
  const html = elementChildren(doc).find((e) => e.tagName === 'html');
  const b = html ? elementChildren(html).find((e) => e.tagName === 'body') : undefined;
  return (b ?? html ?? (doc as unknown as PElement)) as PElement;
}

export function head(doc: PDocument): PElement | undefined {
  const html = elementChildren(doc).find((e) => e.tagName === 'html');
  return html ? elementChildren(html).find((e) => e.tagName === 'head') : undefined;
}

// ── inline style ─────────────────────────────────────────────────────────────

export function parseStyle(style: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!style) return out;
  for (const decl of style.split(';')) {
    const i = decl.indexOf(':');
    if (i <= 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (prop && value) out.set(prop, value);
  }
  return out;
}

export function styleOf(el: PElement): Map<string, string> {
  return parseStyle(attr(el, 'style'));
}

export const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul', 'caption', 'body', 'html',
]);

/** px from "12px" / "12" / "9pt" / "0.75em" (em/rem as 16px); NaN when unknown. */
export function toPx(v: string | undefined): number {
  if (!v) return NaN;
  // whitespace removed first: the pattern then has no ambiguous runs (it was cubic on "0" + spaces)
  const m = /^(-?[\d.]+)(px|pt|em|rem|%)?(!important)?$/i.exec(v.length > 64 ? '' : v.replace(/\s+/g, ''));
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  const unit = (m[2] || 'px').toLowerCase();
  if (unit === 'px') return n;
  if (unit === 'pt') return n * (4 / 3);
  if (unit === 'em' || unit === 'rem') return n * 16;
  return NaN;
}
