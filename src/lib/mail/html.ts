/**
 * HTML email → cleaned tree with zones + semantic blocks (docs/RENDERING.md §5–§6). Isomorphic.
 *
 *  1. clean   — parse5 tree; scripts, frames, forms, SVG/VML, comments (and so Outlook's
 *               conditional blocks), event handlers and script URLs removed; tracking pixels
 *               removed and counted. (The visual render still runs DOMPurify in the browser.)
 *  2. zone    — data-fm-zone on the elements that start quoted history, forwards, signatures,
 *               mail-app lines, banners, the preheader ("everything after" markers wrap the rest).
 *  3. blocks  — a linear walk in reading order: paragraphs (Gmail's div-per-line joined back),
 *               headings, list items, data tables vs layout tables, images, buttons, separators.
 *  4. text zoning on the blocks — sign-off + signature, disclaimers, marketing footers, view-online
 *               and social rows (the same lexicon as plain text).
 */
import { computedHiding, hasDarkSupport, hideSheet, hidesElement, type HideSheet } from './css';
import { parseColor } from './color';
import {
  attr,
  body as bodyOf,
  children,
  classList,
  cleanText,
  closest,
  decodeLeftoverEntities,
  elementChildren,
  find,
  findAll,
  firstText,
  hasClass,
  head as headOf,
  isElement,
  isFlattened,
  isText,
  parseHtml,
  remove,
  serialize,
  setAttr,
  styleOf,
  textContent,
  toPx,
  walkElements,
  type PDocument,
  type PElement,
  type PNode,
  type PParent,
  type PText,
} from './html-tree';
import { FROM_LINE_RE, HEADER_KEY_ALT, headerField, isAttribution, isForwardLine, isHeaderCluster, isMuaLine, isOriginalMessageLine, isTrackerUrl, SENT_LINE_RE, UNDERSCORE_SEPARATOR_RE } from './lexicon';

/** "From:" anywhere in a text (Outlook's bordered header div), any language. */
const FROM_INLINE_RE = new RegExp(`\\b(${HEADER_KEY_ALT.from})\\s*:`, 'i');
import { zoneTextBlocks } from './zoning';
import type { InlineLink, MailBlock, RenderStyle, Zone } from './types';

export interface HtmlAnalysis {
  /** The cleaned document with data-fm-zone marks, serialized (input to the visual render). */
  annotatedHtml: string;
  blocks: MailBlock[];
  style: Exclude<RenderStyle, 'plain'>;
  preheader?: string;
  darkReady: boolean;
  lang?: string;
  rtl?: boolean;
  trackers: number;
  remoteImages: number;
  quoteMessages: number;
  css: string[];
  /** The hiding cascade could not be fully evaluated (caps, unreadable selectors, budget): fail closed. */
  unverified?: boolean;  /** More blocks than the semantic pass reads (MAX_BLOCKS): only the start is read. */
  clipped?: boolean;
}

export interface HtmlContext {
  subject?: string;
  fromName?: string;
  fromEmail?: string;
}

/** Blocks the semantic pass keeps (≈ 60 printed pages; real mail peaks in the hundreds). */
const MAX_BLOCKS = 4000;

const DROP_TAGS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'svg', 'math', 'canvas', 'template', 'audio', 'video', 'source', 'track', 'input', 'select', 'textarea', 'option', 'optgroup', 'datalist', 'meter', 'progress', 'base', 'link', 'meta', 'title', 'portal', 'dialog', 'noembed', 'noframes', 'noscript', 'param', 'xml']);
const UNWRAP_TAGS = new Set(['form', 'label', 'fieldset', 'legend', 'output', 'font-face', 'blink', 'marquee', 'nobr']);
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'background', 'poster', 'cite', 'longdesc', 'lowsrc', 'dynsrc', 'xlink:href', 'srcset', 'data']);

function badUrl(v: string): boolean {
  const t = v.replace(/[\u0000- \u007f-\u009f]/g, '').toLowerCase();
  return t.startsWith('javascript:') || t.startsWith('vbscript:') || t.startsWith('data:text/html') || t.startsWith('data:image/svg') || t.startsWith('livescript:') || t.startsWith('mocha:');
}

/**
 * Hidden from the eye — by the `hidden` attribute, or by its own styles (the email's sheet at phone
 * width + the style attribute, cascaded: docs/RENDERING.md §5.1): display/visibility/opacity, clipped
 * zero boxes, off-screen positions, clip/clip-path/scale(0), transparent text, text the colour of its
 * background, type too small to read. Tiny type hides an element only when nothing inside it sets a
 * readable size again (font-size:0 on a wrapper is a whitespace trick); text directly in a tiny
 * element is dropped where it is read (`tinyText`). Once the matching budget is spent, everything
 * not yet judged counts as hidden (fail closed) and the sheet is flagged unverified.
 */
function hiddenEl(el: PElement, sheet?: HideSheet): boolean {
  // `hidden`, and a `popover` (the browser's own sheet hides it until it is opened — never, in a frame without scripts)
  if (el.attrs.some((a) => a.name === 'hidden' || a.name === 'popover')) return true;
  const st = computed(el, sheet);
  if (sheet?.budget.exhausted) return true;
  if (hidesElement(st)) return true;
  // text the colour of what's behind it (white on white) — compared with the nearest painted background
  const color = parseColor(st.get('color'));
  if (color && hasOwnText(el)) {
    let bg: ReturnType<typeof parseColor> = null;
    let picture = false;
    let a: PElement | null = el;
    for (let k = 0; a && k < 12 && !bg && !picture; k++) {
      const s2 = k === 0 ? st : computed(a, sheet);
      // text over a picture: we can't know what's behind it — never call it hidden
      if (attr(a, 'background') || /url\(|gradient/i.test(`${s2.get('background') || ''} ${s2.get('background-image') || ''}`)) picture = true;
      bg = parseColor(attr(a, 'bgcolor')) || parseColor(s2.get('background-color')) || parseColor((s2.get('background') || '').split(/\s+/)[0]);
      a = isElement(a.parentNode) ? (a.parentNode as PElement) : null;
    }
    if (sheet?.budget.exhausted) return true;
    const behind = bg || { r: 255, g: 255, b: 255, a: 1 };
    if (!picture && Math.abs(color.r - behind.r) + Math.abs(color.g - behind.g) + Math.abs(color.b - behind.b) < 24 && (color.a ?? 1) > 0.5) return true;
  }
  if (el.tagName !== 'img' && !el.attrs.some((a) => a.name === 'width') && effFont(el, sheet) < 4 && !readableBelow(el, sheet)) return true;
  return false;
}

/** The text of a <pre> as laid out: its own line breaks and <br>s, nothing the reader can't see. */
function preText(el: PElement): string {
  let out = '';
  const stack: PNode[] = [...el.childNodes].reverse();
  while (stack.length) {
    const n = stack.pop() as PNode;
    if (isText(n)) {
      if (!tinyText(n)) out += n.value;
    } else if (isElement(n)) {
      if (n.tagName === 'br') out += '\n';
      else if (!unseen(n)) for (let i = n.childNodes.length - 1; i >= 0; i--) stack.push(n.childNodes[i]);
    }
  }
  return out;
}

function hasOwnText(el: PElement): boolean {
  for (const c of el.childNodes) if (isText(c) && c.value.trim()) return true;
  return false;
}

/** Inline-style hiding only (preheaders, tracking images): no sheet. */
function inlineHidden(el: PElement): boolean {
  return hiddenEl(el);
}

/** The sheet of the analysis in progress (analysis is synchronous) and its per-element verdicts. */
let activeSheet: HideSheet | undefined;
let hiddenMemo = new WeakMap<PElement, boolean>();

/** Per-element results, one set for the active sheet and one for inline styles only; reset per analysis. */
interface Memos {
  style: WeakMap<PElement, Map<string, string>>;
  font: WeakMap<PElement, number>;
  readable: WeakMap<PElement, boolean>;
}
const freshMemos = (): Memos => ({ style: new WeakMap(), font: new WeakMap(), readable: new WeakMap() });
let sheetMemos = freshMemos();
let inlineMemos = freshMemos();

function resetMemos(sheet: HideSheet | undefined): void {
  activeSheet = sheet;
  hiddenMemo = new WeakMap();
  sheetMemos = freshMemos();
  inlineMemos = freshMemos();
}

function memosFor(sheet: HideSheet | undefined): Memos | null {
  if (!sheet) return inlineMemos;
  return sheet === activeSheet ? sheetMemos : null;
}

/** The cascaded hiding properties of an element — memoized (sheet and inline-only separately). */
function computed(el: PElement, sheet: HideSheet | undefined): Map<string, string> {
  const m = memosFor(sheet);
  const hit = m?.style.get(el);
  if (hit) return hit;
  const st = computedHiding(el, sheet);
  m?.style.set(el, st);
  return st;
}

const FONT_KEYWORDS: Record<string, number> = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48 };
const HEADING_EM: Record<string, number> = { h1: 2, h2: 1.5, h3: 1.17, h4: 1, h5: 0.83, h6: 0.67 };

/** A font-size value in px, given the parent's size; NaN when we can't tell (calc(), var()…) — then it inherits. */
function fontValue(v: string | undefined, parent: number): number {
  if (!v) return NaN;
  const t = v.replace(/!important/g, '').trim().toLowerCase();
  if (t in FONT_KEYWORDS) return FONT_KEYWORDS[t];
  if (t === 'smaller') return parent / 1.2;
  if (t === 'larger') return parent * 1.2;
  if (t === 'inherit' || t === 'unset' || t === 'initial' || t === 'revert') return t === 'initial' ? 16 : parent;
  const m = /^(-?[\d.]+)(px|pt|em|rem|%|ex|ch|vw|vh|vmin|vmax)?$/.exec(t.length > 32 ? '' : t);
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return NaN;
  switch (m[2] || 'px') {
    case 'px': return n;
    case 'pt': return (n * 4) / 3;
    case 'em': return n * parent;
    case 'rem': return n * 16;
    case '%': return (n / 100) * parent;
    case 'ex':
    case 'ch': return n * parent * 0.5;
    case 'vw':
    case 'vmin': return (n * 390) / 100;
    default: return (n * 844) / 100;
  }
}

/** The size token of a `font` shorthand ("0/0 a", "bold 12px/1.4 Arial"). */
function fontShorthandSize(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const m = /(?:^|\s)(-?[\d.]+(?:px|pt|em|rem|%)?|xx-small|x-small|small|medium|large|x-large|xx-large)(?:\/\S+)?\s+\S/i.exec(v.slice(0, 200));
  return m ? m[1] : undefined;
}

/** The size text is drawn at: the element's own size (sheet, style, <font size>, <small>, headings), else its parent's. */
function effFont(el: PElement, sheet: HideSheet | undefined = activeSheet): number {
  const m = memosFor(sheet);
  const hit = m?.font.get(el);
  if (hit !== undefined) return hit;
  const parent = isElement(el.parentNode) ? effFont(el.parentNode as PElement, sheet) : 16;
  const st = computed(el, sheet);
  let px = fontValue(st.get('font-size') ?? fontShorthandSize(st.get('font')), parent);
  if (!Number.isFinite(px)) {
    const tag = el.tagName;
    const size = tag === 'font' ? parseInt(attr(el, 'size') || '', 10) : NaN;
    if (Number.isFinite(size)) px = [0, 10, 13, 16, 18, 24, 32, 48][Math.max(1, Math.min(7, size))];
    else if (tag === 'small') px = parent * 0.83;
    else if (tag === 'big') px = parent * 1.2;
    else if (tag in HEADING_EM) px = parent * HEADING_EM[tag];
    else px = parent;
  }
  px = Math.max(0, px);
  m?.font.set(el, px);
  return px;
}

/** Something inside sets a readable size again (or is an image): the tiny wrapper is only whitespace control. */
function readableBelow(el: PElement, sheet: HideSheet | undefined = activeSheet): boolean {
  const m = memosFor(sheet);
  const hit = m?.readable.get(el);
  if (hit !== undefined) return hit;
  let r = false;
  for (const c of el.childNodes) {
    if (!isElement(c)) continue;
    if (c.tagName === 'img' || effFont(c, sheet) >= 4 || readableBelow(c, sheet)) {
      r = true;
      break;
    }
  }
  m?.readable.set(el, r);
  return r;
}

/** Text drawn too small to read (inside a font-size:0 wrapper, next to the children that reset it). */
function tinyText(n: PText): boolean {
  const p = n.parentNode;
  return isElement(p) && !!n.value.trim() && effFont(p as PElement) < 4;
}

function isHiddenEl(el: PElement, sheet: HideSheet | undefined = activeSheet): boolean {
  const hit = hiddenMemo.get(el);
  if (hit !== undefined) return hit;
  const h = hiddenEl(el, sheet);
  hiddenMemo.set(el, h);
  return h;
}

/** Text that is not there for the reader: hidden, or struck through (the old price), or <noscript>. */
function unseen(el: PElement): boolean {
  const t = el.tagName;
  if (t === 's' || t === 'strike' || t === 'del' || t === 'noscript') return true;
  if (/line-through/i.test(styleOf(el).get('text-decoration') || styleOf(el).get('text-decoration-line') || '')) return true;
  return isHiddenEl(el);
}

function imageSize(el: PElement): { w: number; h: number } {
  const st = styleOf(el);
  const w = parseFloat(attr(el, 'width') || '') || toPx(st.get('width')) || toPx(st.get('max-width'));
  const h = parseFloat(attr(el, 'height') || '') || toPx(st.get('height'));
  return { w: Number.isFinite(w) ? w : NaN, h: Number.isFinite(h) ? h : NaN };
}

function isTrackingImage(el: PElement): boolean {
  const src = attr(el, 'src') || '';
  if (!src || src.startsWith('cid:')) return false;
  const { w, h } = imageSize(el);
  if ((w <= 3 && !Number.isNaN(w)) || (h <= 3 && !Number.isNaN(h))) return /^https?:/i.test(src);
  if (inlineHidden(el) && /^https?:/i.test(src)) return true;
  return isTrackerUrl(src);
}

// ── 1. clean ─────────────────────────────────────────────────────────────────

function clean(doc: PDocument): { css: string[]; colorScheme?: string; trackers: number } {
  const css: string[] = [];
  let colorScheme: string | undefined;
  let trackers = 0;
  // Removals and unwraps are collected per parent and applied in one pass: doing them one by one
  // (indexOf + splice) is quadratic in the number of siblings — 100k <o:p> siblings would take minutes.
  const visit = (parent: PParent): void => {
    const drop = new Set<PNode>();
    const flat = new Set<PNode>();
    for (const node of parent.childNodes) {
      if (node.nodeName === '#comment' || node.nodeName === '#documentType') {
        drop.add(node);
        continue;
      }
      if (!isElement(node)) continue;
      const tag = node.tagName;
      if (tag === 'style') {
        css.push(textContent(node));
        drop.add(node);
        continue;
      }
      if (tag === 'meta') {
        const name = (attr(node, 'name') || '').toLowerCase();
        if (name === 'color-scheme' || name === 'supported-color-schemes') colorScheme = attr(node, 'content') || colorScheme;
      }
      if (DROP_TAGS.has(tag) || tag.startsWith('v:') || tag === 'o:shapedefaults' || tag === 'o:shapelayout') {
        drop.add(node);
        continue;
      }
      if (tag === 'img' && isTrackingImage(node)) {
        trackers++;
        // An invisible image that holds a box open (Mix's "padding-top:75%" spacer behind a video
        // thumbnail) keeps its box — without its request; a plain pixel goes
        if (/padding(-top|-bottom)?\s*:\s*[\d.]+%|(^|;)\s*width\s*:\s*100%/i.test(attr(node, 'style') || '')) {
          node.attrs = node.attrs.filter((a) => /^(style|width|height|class|id|border|align)$/i.test(a.name) && !(a.name === 'style' && /expression\s*\(|javascript:|behavior\s*:|-moz-binding|url\s*\(/i.test(a.value)));
          setAttr(node, 'alt', '');
          setAttr(node, ZONE, 'technical');
          continue;
        }
        drop.add(node);
        continue;
      }
      // attributes: no handlers, no script URLs, no srcdoc / form targets
      node.attrs = node.attrs.filter((a) => {
        const n = a.name.toLowerCase();
        if (n.startsWith('on') || n === 'srcdoc' || n === 'formaction' || n === 'xmlns' || n.startsWith('xmlns:')) return false;
        // our own marks (zones, link warnings, cid holders) are never taken from the sender
        if (n.startsWith('data-fm-')) return false;
        if (URL_ATTRS.has(n) && badUrl(a.value)) return false;
        if (n === 'style' && /expression\s*\(|javascript:|behavior\s*:|-moz-binding/i.test(a.value)) return false;
        return true;
      });
      visit(node);
      if (tag === 'button') {
        // a styled call to action (Apple's "Turn Off Renewal Receipt Emails"): keep its box, not its behaviour
        const n = node as unknown as { tagName: string; nodeName: string };
        n.tagName = 'span';
        n.nodeName = 'span';
        node.attrs = node.attrs.filter((a) => !/^(type|name|value|form|disabled|autofocus|popover)/i.test(a.name));
        // its box comes from a zero-specificity base rule (visual.ts), so the sender's own classes
        // (.btn{display:block}, .x{display:none}) still decide — and the analysis sees them
        setAttr(node, 'data-fm-button', '');
        continue;
      }
      if (UNWRAP_TAGS.has(tag) || tag.includes(':')) flat.add(node); // o:p, w:*, st1:* — keep the text
    }
    if (!drop.size && !flat.size) return;
    const next: PNode[] = [];
    for (const c of parent.childNodes) {
      if (drop.has(c)) {
        (c as { parentNode: PParent | null }).parentNode = null;
        continue;
      }
      if (flat.has(c)) {
        for (const g of (c as PElement).childNodes) {
          (g as { parentNode: PParent | null }).parentNode = parent;
          next.push(g);
        }
        continue;
      }
      next.push(c);
    }
    parent.childNodes = next as PParent['childNodes'];
  };
  visit(doc);
  return { css, colorScheme, trackers };
}

// ── 2. zones ─────────────────────────────────────────────────────────────────

const ZONE = 'data-fm-zone';

function zoneOf(node: PNode): Zone | null {
  const el = closest(node, (e) => !!attr(e, ZONE));
  return el ? (attr(el, ZONE) as Zone) : null;
}

function mark(el: PElement, zone: Zone): void {
  if (!attr(el, ZONE)) setAttr(el, ZONE, zone);
}

/** Marks `start` and everything after it in document order (its following siblings, its ancestors' following siblings). */
function markFrom(start: PNode, zone: Zone, root: PElement): void {
  let node: PNode | null = start;
  let first = true;
  while (node && node !== root) {
    const parent = node.parentNode as PParent | null;
    if (!parent) break;
    const sibs = parent.childNodes;
    const i = sibs.indexOf(node);
    for (let k = first ? i : i + 1; k < sibs.length; k++) {
      const s = sibs[k];
      if (isElement(s)) mark(s, zone);
      else if (isText(s) && s.value.trim()) {
        // wrap a bare text node so it can carry the zone
        const span: PElement = { nodeName: 'span', tagName: 'span', attrs: [{ name: ZONE, value: zone }], namespaceURI: (root as PElement).namespaceURI, childNodes: [s], parentNode: parent } as PElement;
        (s as { parentNode: PParent | null }).parentNode = span;
        sibs[k] = span;
      }
    }
    first = false;
    if (parent === root) break;
    node = parent as unknown as PNode;
  }
}

const linesCache = new WeakMap<object, string[]>();
const dataTableCache = new WeakMap<object, boolean>();
const buttonCache = new WeakMap<object, boolean>();

/** Visible text lines of an element (block boundaries and <br> become line breaks). Memoized per node. */
function linesOf(el: PNode): string[] {
  const hit = linesCache.get(el);
  if (hit) return hit;
  const out = linesOfUncached(el);
  linesCache.set(el, out);
  return out;
}

function linesOfUncached(el: PNode): string[] {
  const out: string[] = [];
  let cur = '';
  const rec = (n: PNode): void => {
    if (isText(n)) {
      if (!tinyText(n)) cur += n.value;
      return;
    }
    if (!isElement(n)) return;
    if (n.tagName === 'br') {
      out.push(cur);
      cur = '';
      return;
    }
    // the same filters as the block walk: what the reader can't see is not in any line we build from
    if (unseen(n)) return;
    const block = /^(p|div|li|tr|h[1-6]|blockquote|table|td|th|center|section|article|header|footer|hr|pre|ul|ol|dl|dt|dd)$/.test(n.tagName);
    if (block && cur.trim()) {
      out.push(cur);
      cur = '';
    }
    for (const c of children(n)) rec(c);
    if (block && cur.trim()) {
      out.push(cur);
      cur = '';
    }
  };
  rec(el);
  if (cur.trim()) out.push(cur);
  return out.map(cleanText).filter(Boolean);
}

function firstLines(el: PNode, n: number): string[] {
  return linesOf(el).slice(0, n);
}

/** The forwarded message's envelope from its header lines ("From: … / Date: … / Subject: …"). */
export function parseHeaderLines(lines: string[]): { from?: string; fromName?: string; date?: string; subject?: string; to?: string } {
  const meta: { from?: string; fromName?: string; date?: string; subject?: string; to?: string } = {};
  for (const line of lines) {
    const m = /^\s*\*?([\p{L}-]+)\s*:\*?\s*(.*)$/u.exec(line);
    if (!m) continue;
    const field = headerField(m[1]);
    const value = m[2].trim();
    if (!value || !field) continue;
    if (field === 'from' && !meta.from) meta.from = value;
    else if (field === 'sent' && !meta.date) meta.date = value;
    else if (field === 'subject' && !meta.subject) meta.subject = value;
    else if (field === 'to' && !meta.to) meta.to = value;
  }
  if (meta.from) {
    const name = meta.from.replace(/<[^<>]*>|\[mailto:[^\]]*\]|"/g, '').replace(/\s+/g, ' ').trim();
    meta.fromName = name && !/^[\w.+-]+@[\w.-]+$/.test(name) ? name : meta.from.replace(/[<>]/g, '').trim();
  }
  return meta;
}

function zone(doc: PDocument, root: PElement, ctx: HtmlContext): number {
  let quoteMessages = 0;
  const isForwardSubject = /^\s*(fwd?|fw|tr|wg|rv|i)\s*:/i.test(ctx.subject || '') && !/^\s*re\s*:/i.test(ctx.subject || '');

  // Gmail (and Gmail quotes re-sent through Outlook: x_gmail_quote)
  for (const el of findAll(root, (e) => classList(e).some((c) => c === 'gmail_quote' || c === 'x_gmail_quote' || c === 'gmail_quote_container'))) {
    if (zoneOf(el)) continue;
    const attrEl = find(el, (e) => classList(e).some((c) => c === 'gmail_attr' || c === 'x_gmail_attr'));
    const head = attrEl ? linesOf(attrEl) : firstLines(el, 2);
    const forward = head.some(isForwardLine) && !head.some(isOriginalMessageLine);
    mark(el, forward ? 'forward' : 'quote');
    if (!forward) quoteMessages++;
  }
  // Apple Mail / Thunderbird: <blockquote type="cite">, attribution in the element before it.
  for (const el of findAll(root, (e) => e.tagName === 'blockquote' && (attr(e, 'type') || '').toLowerCase() === 'cite')) {
    if (zoneOf(el)) continue;
    const first = firstLines(el, 3);
    const forward = first.some((l) => isForwardLine(l)) && !first.some(isOriginalMessageLine);
    mark(el, forward ? 'forward' : 'quote');
    if (!forward) {
      quoteMessages++;
      markAttributionBefore(el);
    }
  }
  // Thunderbird / Proton / Yahoo / Zimbra / AOL / helpdesk containers
  for (const el of findAll(root, (e) => {
    const cl = classList(e);
    const id = attr(e, 'id') || '';
    return cl.includes('moz-cite-prefix') || cl.includes('protonmail_quote') || cl.includes('yahoo_quoted') || /^yahoo_quoted/.test(id) || cl.includes('zmail_extra') || cl.includes('AOLMsgPart') || cl.includes('aolmail_quote') || cl.includes('moz-forward-container') || cl.includes('zd-comment-quoted');
  })) {
    if (zoneOf(el)) continue;
    const forward = classList(el).includes('moz-forward-container');
    if (classList(el).includes('moz-cite-prefix')) {
      // the prefix line + the blockquote after it
      mark(el, 'quote');
      quoteMessages++;
      continue;
    }
    mark(el, forward ? 'forward' : 'quote');
    if (!forward) quoteMessages++;
  }
  // Outlook (web, new, Mac, classic) and Zimbra: a header block, then everything after it is the quoted message.
  const outlookStart = find(root, (e) => {
    if (zoneOf(e)) return false;
    const id = attr(e, 'id') || '';
    if (/^(x_)?divRplyFwdMsg$/i.test(id) || /^(x_)?appendonsend$/i.test(id) || /^OLK_SRC_BODY_SECTION$/i.test(id) || id === 'mail-editor-reference-message-container') return true;
    if (e.tagName === 'hr' && attr(e, 'data-marker') === '__DIVIDER__') return true;
    if (e.tagName === 'div' && /border-top\s*:\s*solid\s*#(e1e1e1|b5c4df|e5e5e5)/i.test(attr(e, 'style') || '') && FROM_INLINE_RE.test(textContent(e))) return true;
    if (classList(e).includes('OutlookMessageHeader')) return true;
    return false;
  });
  // The header block must actually carry a header (From: …): Outlook leaves an empty #divRplyFwdMsg when a
  // message is redirected or re-sent through a list, and that is not quoted history.
  if (outlookStart && hasHeaderAfter(outlookStart)) {
    let start: PNode = outlookStart;
    const prev = prevElementSibling(outlookStart);
    if (prev && prev.tagName === 'hr') start = prev;
    const lines = firstLines(outlookStart, 8);
    const forward = isForwardSubject && !lines.some(isOriginalMessageLine);
    markFrom(start, forward ? 'forward' : 'quote', root);
    if (!forward) quoteMessages++;
  }
  // Text markers inside the HTML: "-----Original Message-----", "---------- Forwarded message ---------",
  // "Begin forwarded message:", an underscore rule + From:/Sent:, an attribution line before a blockquote.
  const MARKER_START = new RegExp(`^[\\s*]*(-{2,}|_{10,}|${HEADER_KEY_ALT.from}|begin|anfang|début)`, 'i');
  const blocks = findAll(root, (e) => /^(div|p|span|font|td|b|strong)$/.test(e.tagName) && MARKER_START.test(firstText(e)) && elementChildren(e).every((c) => !/^(div|p|table|blockquote)$/.test(c.tagName)));
  for (const el of blocks) {
    if (zoneOf(el)) continue;
    const lines = linesOf(el);
    if (!lines.length) continue;
    const l0 = lines[0];
    if (isForwardLine(l0)) {
      const forward = !isOriginalMessageLine(l0);
      markFrom(el, forward ? 'forward' : 'quote', root);
      if (!forward) quoteMessages++;
      continue;
    }
    if (UNDERSCORE_SEPARATOR_RE.test(l0) && lines.length > 1 && isHeaderCluster(lines, 1)) {
      markFrom(el, isForwardSubject ? 'forward' : 'quote', root);
      if (!isForwardSubject) quoteMessages++;
      continue;
    }
    if (isHeaderCluster(lines, 0) && lines.length >= 2) {
      markFrom(el, isForwardSubject ? 'forward' : 'quote', root);
      if (!isForwardSubject) quoteMessages++;
    }
  }
  // Generic: a top-level blockquote right after an attribution line.
  for (const el of findAll(root, (e) => e.tagName === 'blockquote' && !zoneOf(e))) {
    if (markAttributionBefore(el)) {
      mark(el, 'quote');
      quoteMessages++;
    }
  }
  // Signatures by markup.
  const totalText = cleanText(textContent(root)).length;
  for (const el of findAll(root, (e) => {
    const cl = classList(e);
    const id = attr(e, 'id') || '';
    return (
      cl.some((c) => /^(x_)?(gmail_signature|moz-signature|protonmail_signature_block|signature|elementToProof_signature|ms-outlook-mobile-signature)$/i.test(c)) ||
      attr(e, 'data-smartmail') === 'gmail_signature' ||
      /^(x_)?(Signature|signature|ms-outlook-mobile-signature|ms-outlook-ios-signature|ms-outlook-android-signature|AppleMailSignature|divtagdefaultwrapper_signature)$/.test(id)
    );
  })) {
    if (zoneOf(el)) continue;
    const text = cleanText(textContent(el));
    // Signature-sized only: Outlook's #Signature sometimes wraps a whole pasted newsletter.
    if (text.length > 1000 || (text.length > 200 && text.length > totalText * 0.4)) continue;
    mark(el, text && isMuaLine(text) ? 'mua' : 'signature');
  }
  return quoteMessages;
}

/** A From: (or localized) header line within the first lines of `el` and what follows it in document order. */
function hasHeaderAfter(el: PElement): boolean {
  const lines: string[] = [];
  let node: PNode | null = el;
  let first = true;
  while (node && lines.length < 10) {
    const parent = node.parentNode as PParent | null;
    if (!parent) break;
    const sibs = parent.childNodes;
    for (let k = sibs.indexOf(node) + (first ? 0 : 1); k < sibs.length && lines.length < 10; k++) for (const l of linesOf(sibs[k]).slice(0, 10)) lines.push(l);
    first = false;
    node = isElement(parent) && parent.tagName !== 'body' ? (parent as unknown as PNode) : null;
  }
  return lines.slice(0, 10).some((l) => FROM_LINE_RE.test(l) || SENT_LINE_RE.test(l));
}

function prevElementSibling(el: PElement): PElement | null {
  const p = el.parentNode as PParent | null;
  if (!p) return null;
  const i = p.childNodes.indexOf(el);
  for (let k = i - 1; k >= 0; k--) {
    const s = p.childNodes[k];
    if (isElement(s)) return s;
    if (isText(s) && s.value.trim()) return null;
  }
  return null;
}

/** Marks the attribution line before a quote ("On …, X wrote:") as part of the quote. */
function markAttributionBefore(el: PElement): boolean {
  let prev = prevElementSibling(el);
  let hops = 0;
  while (prev && hops < 3) {
    const t = cleanText(textContent(prev));
    if (!t || prev.tagName === 'br') {
      prev = prevElementSibling(prev);
      hops++;
      continue;
    }
    const last = linesOf(prev).slice(-1)[0] || '';
    if (isAttribution(last) || isAttribution(t)) {
      mark(prev, 'quote');
      return true;
    }
    return false;
  }
  // Attribution as a bare text node before the blockquote (Thunderbird, some webmails).
  const p = el.parentNode as PParent | null;
  if (p) {
    const i = p.childNodes.indexOf(el);
    for (let k = i - 1; k >= 0 && k >= i - 3; k--) {
      const s = p.childNodes[k];
      if (isText(s) && isAttribution(cleanText(s.value))) return true;
    }
  }
  return false;
}

// ── 3. blocks ────────────────────────────────────────────────────────────────

interface Para {
  maxFont: number;
  text: string;
  links: InlineLink[];
  zone: Zone;
  strong: boolean;
  rtl: boolean;
  allStrong: boolean;
  hasText: boolean;
}

const HEADING_RE = /^h([1-6])$/;

/** Vertical spacing of an element (margin / padding top or bottom, shorthand included). */
function verticalSpace(el: PElement): { top: number; bottom: number; explicit: boolean } {
  const st = styleOf(el);
  const box = (prop: string): [number, number] | null => {
    const v = st.get(prop);
    if (!v) return null;
    const parts = v.split(/\s+/).map(toPx);
    if (parts.length === 1) return [parts[0], parts[0]];
    if (parts.length === 2 || parts.length === 3) return [parts[0], parts[parts.length === 2 ? 0 : 2]];
    return [parts[0], parts[2]];
  };
  const m = box('margin');
  const p = box('padding');
  const top = Math.max(toPx(st.get('margin-top')) || 0, m?.[0] || 0, toPx(st.get('padding-top')) || 0, p?.[0] || 0);
  const bottom = Math.max(toPx(st.get('margin-bottom')) || 0, m?.[1] || 0, toPx(st.get('padding-bottom')) || 0, p?.[1] || 0);
  const explicit = !!(m || st.has('margin-top') || st.has('margin-bottom'));
  return { top, bottom, explicit };
}

function isButtonLink(a: PElement): boolean {
  const hit = buttonCache.get(a);
  if (hit !== undefined) return hit;
  const v = isButtonLinkUncached(a);
  buttonCache.set(a, v);
  return v;
}

function isButtonLinkUncached(a: PElement): boolean {
  const st = styleOf(a);
  const cls = classList(a).join(' ');
  const text = cleanText(textContent(a));
  if (!text || text.length > 60) return false;
  if (/\b(btn|button|cta)\b/i.test(cls)) return true;
  const bg = st.get('background-color') || st.get('background') || '';
  const hasBg = !!bg && !/transparent|none|inherit|initial/i.test(bg);
  const padded = toPx((st.get('padding') || '').split(/\s+/)[0]) >= 6 || toPx(st.get('padding-top')) >= 6;
  const boxed = /inline-block|block/i.test(st.get('display') || '') && (hasBg || /border/i.test(attr(a, 'style') || ''));
  if (hasBg && (padded || boxed || /radius/i.test(attr(a, 'style') || ''))) return true;
  // Bulletproof button: the link is the only content of a cell with a background colour.
  const td = closest(a, (e) => e.tagName === 'td');
  if (td && (attr(td, 'bgcolor') || /background/i.test(attr(td, 'style') || '')) && cleanText(textContent(td)) === text && elementChildren(td).length <= 2) {
    const table = closest(td, (e) => e.tagName === 'table');
    const cells = table ? findAll(table, (e) => e.tagName === 'td').length : 99;
    if (cells <= 3) return true;
  }
  return false;
}

/** Data table vs layout table (WebKit / Firefox accessibility heuristics, adapted to mail). */
export function isDataTable(t: PElement): boolean {
  const hit = dataTableCache.get(t);
  if (hit !== undefined) return hit;
  const v = isDataTableUncached(t);
  dataTableCache.set(t, v);
  return v;
}

function isDataTableUncached(t: PElement): boolean {
  const role = (attr(t, 'role') || '').toLowerCase();
  if (role === 'presentation' || role === 'none') return false;
  if (find(t, (e) => e.tagName === 'table')) return false;
  if (role === 'grid' || role === 'table' || role === 'treegrid') return true;
  const rows = findAll(t, (e) => e.tagName === 'tr' && closest(e.parentNode as PNode, (x) => x.tagName === 'table') === t);
  if (rows.length < 2) return false;
  const cellsPer = rows.map((r) => elementChildren(r).filter((c) => c.tagName === 'td' || c.tagName === 'th').reduce((n, c) => n + (parseInt(attr(c, 'colspan') || '1', 10) || 1), 0));
  const maxCols = cellsPer.reduce((n, c) => Math.max(n, c), 0);
  if (maxCols < 2) return false;
  let score = 0;
  if (find(t, (e) => e.tagName === 'th' || e.tagName === 'thead' || e.tagName === 'caption' || e.tagName === 'tfoot' || e.tagName === 'col')) score += 2;
  if (attr(t, 'summary')) score += 1;
  if (parseInt(attr(t, 'border') || '0', 10) > 0) score += 2;
  const firstCells = findAll(t, (e) => e.tagName === 'td' || e.tagName === 'th').slice(0, 8);
  if (/border-collapse/i.test(attr(t, 'style') || '') || firstCells.some((c) => /border(-bottom|-top)?\s*:\s*[1-9]/i.test(attr(c, 'style') || '')) || elementChildren(t).some((x) => findAll(x, (e) => e.tagName === 'tr').slice(0, 3).some((r) => /border(-bottom|-top)?\s*:\s*[1-9]/i.test(attr(r, 'style') || '')))) score += 1;
  const consistent = cellsPer.filter((n) => n === maxCols).length >= rows.length * 0.6;
  if (consistent) score += 1;
  const cells = findAll(t, (e) => e.tagName === 'td' || e.tagName === 'th');
  const texts = cells.map((c) => cleanText(textContent(c)));
  const short = texts.filter((x) => x.length <= 60).length / Math.max(1, texts.length);
  if (short >= 0.9) score += 1;
  const blocky = cells.filter((c) => find(c, (e) => /^(p|div|h[1-6]|ul|ol|blockquote)$/.test(e.tagName) && cleanText(textContent(e)).length > 30)).length;
  if (blocky > cells.length * 0.3) score -= 2;
  const bigImages = findAll(t, (e) => e.tagName === 'img' && (imageSize(e).w > 60 || Number.isNaN(imageSize(e).w))).length;
  if (bigImages > 0) score -= 2;
  if (findAll(t, (e) => e.tagName === 'a' && isButtonLink(e)).length) score -= 2;
  const w = toPx(attr(t, 'width')) || toPx(styleOf(t).get('width'));
  if (w >= 480 || /100%/.test(attr(t, 'width') || '')) score -= 1;
  if (texts.filter(Boolean).length < 4) score -= 1;
  return score >= 2;
}

function tableRows(t: PElement): { rows: string[][]; header: boolean; spans?: number[][] } {
  const rows: string[][] = [];
  const spans: number[][] = [];
  let header = false;
  for (const tr of findAll(t, (e) => e.tagName === 'tr')) {
    if (closest(tr.parentNode as PNode, (x) => x.tagName === 'table') !== t) continue;
    const cells = elementChildren(tr).filter((c) => c.tagName === 'td' || c.tagName === 'th');
    if (!cells.length) continue;
    const texts = cells.map((c) => cleanText(linesOf(c).join(' ') || imgAlts(c)));
    if (!texts.some(Boolean)) continue;
    if (!rows.length && (cells.every((c) => c.tagName === 'th') || closest(tr, (x) => x.tagName === 'thead'))) header = true;
    if (!rows.length && !header && cells.every((c) => c.tagName === 'th' || find(c, (x) => x.tagName === 'b' || x.tagName === 'strong') || /bold|[6-9]00/.test(styleOf(c).get('font-weight') || ''))) header = cells.length > 1 && texts.every((x) => x.length <= 30);
    rows.push(texts);
    spans.push(cells.map((c) => Math.max(1, Math.min(20, parseInt(attr(c, 'colspan') || '1', 10) || 1))));
  }
  return { rows, header, ...(spans.some((r) => r.some((n) => n > 1)) ? { spans } : {}) };
}

function imgAlts(el: PElement): string {
  return findAll(el, (e) => e.tagName === 'img')
    .map((i) => attr(i, 'alt') || '')
    .filter(Boolean)
    .join(' ');
}

function isRtl(el: PElement): boolean {
  const d = closest(el, (e) => !!attr(e, 'dir'));
  return !!d && (attr(d, 'dir') || '').toLowerCase() === 'rtl';
}

/** A row inside a table that will be read as a data table (handled there, not row by row). */
function isDataRowContext(tr: PElement): boolean {
  const t = closest(tr, (e) => e.tagName === 'table');
  return !!t && isDataTable(t);
}

/** A superscript that is a footnote mark: *, †, ‡, §, ¶, or a 1–2 digit number after a word, a price or nothing (not after a plain number or a 1–2 letter unit). */
export function isFootnoteMark(sup: string, before: string): boolean {
  if (/^[*†‡§¶]{1,3}$/.test(sup)) return true;
  if (!/^\d{1,2}$/.test(sup)) return false;
  if (/[$€£¥]\s?[\d.,]+$|\d[.,]\d{2}$/.test(before)) return true; // a price: "$50¹", "19.99*"
  if (/\d$/.test(before)) return false; // 10⁶
  const word = /(\p{L}+)$/u.exec(before)?.[1] ?? '';
  return !(word && word.length <= 2); // m², x², cm³ stay
}

class BlockBuilder {
  blocks: MailBlock[] = [];
  /** Font size (px) of the text being added; the paragraph is small print when all of it is ≤ 12 px. */
  fontPx = 16;
  private para: Para | null = null;
  private pendingBreak = false;
  constructor(private rules: HideSheet) {}

  private ensure(zone: Zone, rtl: boolean): Para {
    if (!this.para) this.para = { maxFont: 0, text: '', links: [], zone, strong: false, rtl, allStrong: true, hasText: false };
    return this.para;
  }

  text(s: string, zone: Zone, strong: boolean, rtl: boolean, pre = false): void {
    // whitespace runs (NBSP included: \s covers it) collapse to one space, as layout does
    const t = pre ? s.replace(/\r/g, '') : s.replace(/\s+/g, ' ');
    if (!t) return;
    const p = this.para && this.para.zone !== zone ? (this.flush(), this.ensure(zone, rtl)) : this.ensure(zone, rtl);
    if (this.pendingBreak && p.text && !p.text.endsWith('\n')) p.text += '\n';
    this.pendingBreak = false;
    if (t.trim()) {
      p.hasText = true;
      if (!strong) p.allStrong = false;
      p.maxFont = Math.max(p.maxFont, this.fontPx);
    }
    p.text += t;
  }

  /** The last characters of the line being built ('' at the start of a line or paragraph). */
  tail(): string {
    const t = this.para && !this.pendingBreak ? this.para.text : '';
    return t.slice(t.lastIndexOf('\n') + 1).slice(-24);
  }

  link(text: string, href: string): void {
    if (this.para && text && href) this.para.links.push({ text, href });
  }

  br(): void {
    if (this.para) this.para.text += '\n';
  }

  /** A block boundary inside a paragraph (Gmail's div-per-line): a line break, not a new paragraph. */
  line(): void {
    if (this.para && this.para.text.trim()) this.pendingBreak = true;
  }

  flush(): void {
    const p = this.para;
    this.para = null;
    this.pendingBreak = false;
    if (!p || !p.hasText) return;
    const text = decodeLeftoverEntities(p.text)
      .split('\n')
      .map((l) => l.replace(/[​-‍⁠﻿­͏\u202a-\u202e\u2066-\u2069]/g, '').replace(/[ \t   ]+/g, ' ').trim().replace(/^[¶†‡§]+\s*(?=\S)/, ''))
      .join('\n')
      .replace(/\n{2,}/g, '\n\n')
      .trim();
    if (!text) return;
    // A blank line inside the paragraph (two <br>s) splits it.
    for (const piece of text.split(/\n\n+/)) {
      const tx = piece.trim();
      if (!tx) continue;
      const links = p.links.filter((l) => tx.includes(l.text));
      this.blocks.push({ kind: 'paragraph', zone: p.zone, text: tx, ...(links.length ? { links } : {}), ...(p.rtl ? { rtl: true } : {}), ...(p.maxFont > 0 && p.maxFont <= 12 ? { small: true } : {}), ...(p.allStrong && tx.length <= 80 && !/[.!?:]$/.test(tx) ? { strong: true } : {}) });
    }
  }

  push(b: MailBlock): void {
    this.flush();
    this.blocks.push(b);
  }

  hidden(el: PElement): boolean {
    return isHiddenEl(el, this.rules);
  }
}

function walkBlocks(root: PElement, rules: HideSheet): MailBlock[] {
  const bb = new BlockBuilder(rules);
  const listStack: { ordered: boolean; n: number }[] = [];

  const visit = (node: PNode, zone: Zone, strong: boolean, pre: boolean): void => {
    if (isText(node)) {
      if (tinyText(node)) return;
      const parent = isElement(node.parentNode) ? (node.parentNode as PElement) : null;
      bb.fontPx = parent ? effFont(parent) : 16;
      bb.text(node.value, zone, strong, parent ? isRtl(parent) : false, pre);
      return;
    }
    if (!isElement(node)) return;
    visitEl(node, node.tagName, zone, strong, pre);
  };
  const visitEl = (el: PElement, tag: string, zone: Zone, strong: boolean, pre: boolean): void => {
    if (tag === 'head' || tag === 'style' || tag === 'script' || tag === 'title') return;
    const z = (attr(el, ZONE) as Zone | undefined) || zone;
    if (bb.hidden(el)) return;
    // struck-through text is what no longer applies (the old price, the cancelled item): shown in the
    // frame, not read or shown in the reader
    if (tag === 's' || tag === 'strike' || tag === 'del' || /line-through/i.test(styleOf(el).get('text-decoration') || styleOf(el).get('text-decoration-line') || '')) return;
    const isStrong = strong || tag === 'b' || tag === 'strong' || /bold|[6-9]00/.test(styleOf(el).get('font-weight') || '');
    const rtl = isRtl(el);
    // a closed <details> shows only its <summary>
    if (tag === 'details' && !el.attrs.some((a) => a.name === 'open')) {
      for (const c of children(el)) if (isElement(c) && c.tagName === 'summary') visit(c, z, isStrong, pre);
      bb.flush();
      return;
    }

    // a footnote marker ("<sup>4</sup>Some exclusions apply", "first in line<sup>1</sup>", "<sup>*</sup>") points at the
    // fine print: neither words to read nor to show. An exponent stays (10<sup>6</sup>, m<sup>2</sup>, x<sup>2</sup>).
    if (tag === 'sup' && isFootnoteMark(textContent(el).trim(), bb.tail())) return;
    if (tag === 'br') {
      bb.br();
      return;
    }
    if (tag === 'hr') {
      bb.push({ kind: 'separator', zone: z, text: '' });
      return;
    }
    if (tag === 'img') {
      const src = attr(el, 'src') || '';
      const alt = cleanText(attr(el, 'alt') || attr(el, 'title') || '');
      const { w, h } = imageSize(el);
      const a = closest(el, (e) => e.tagName === 'a');
      // Tiny inline images (emoji, bullets, icons) read as their alt inline.
      if ((w > 0 && w <= 32) || (h > 0 && h <= 24)) {
        // Emoji-as-image keep their alt inline; icons and logos ("Takeda logo", "Search icon") say nothing.
        if (alt && alt.length <= 4) bb.text(alt, z, isStrong, rtl);
        else if (a && alt && !/\b(logo|icon|badge|avatar|image|photo)s?$/i.test(alt)) bb.text(` ${alt} `, z, isStrong, rtl);
        return;
      }
      bb.push({ kind: 'image', zone: z, text: alt, src, ...(alt ? { alt } : {}), ...(Number.isFinite(w) ? { width: w } : {}), ...(Number.isFinite(h) ? { height: h } : {}), ...(a && attr(a, 'href') ? { href: attr(a, 'href') } : {}) });
      return;
    }
    if (tag === 'a') {
      const href = attr(el, 'href') || '';
      if (isButtonLink(el)) {
        bb.push({ kind: 'button', zone: z, text: cleanText(textContent(el)), href });
        return;
      }
      const before = bb.blocks.length;
      const text = cleanText(textContent(el));
      for (const c of children(el)) visit(c, z, isStrong, pre);
      if (bb.blocks.length === before && text) bb.link(text, href);
      return;
    }
    const heading = HEADING_RE.exec(tag);
    if (heading) {
      const text = cleanText(linesOf(el).join(' ') || imgAlts(el));
      if (text) bb.push({ kind: 'heading', zone: z, text, level: parseInt(heading[1], 10), ...(rtl ? { rtl: true } : {}) });
      else for (const c of children(el)) visit(c, z, isStrong, pre);
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      bb.flush();
      listStack.push({ ordered: tag === 'ol', n: (parseInt(attr(el, 'start') || '1', 10) || 1) - 1 });
      for (const c of children(el)) visit(c, z, isStrong, pre);
      listStack.pop();
      bb.flush();
      return;
    }
    if (tag === 'li') {
      bb.flush();
      const list = listStack[listStack.length - 1];
      if (list) list.n++;
      const start = bb.blocks.length;
      for (const c of children(el)) visit(c, z, isStrong, pre);
      bb.flush();
      // The first paragraph produced inside the <li> is the item.
      const first = bb.blocks.slice(start).find((b) => b.kind === 'paragraph');
      if (first) {
        first.kind = 'list_item';
        first.level = listStack.length;
        if (list?.ordered) {
          first.ordered = true;
          first.index = list.n;
        }
      }
      return;
    }
    if (tag === 'table') {
      if (isDataTable(el)) {
        const { rows, header, spans } = tableRows(el);
        if (rows.length) {
          bb.push({ kind: 'table', zone: z, text: rows.map((r) => r.join(' · ')).join('\n'), rows, header, ...(spans ? { spans } : {}) });
          return;
        }
      }
      bb.flush();
      for (const c of children(el)) visit(c, z, isStrong, pre);
      bb.flush();
      return;
    }
    if (tag === 'tr' && !isDataRowContext(el)) {
      // A label / value row of a layout table ("Order Number | 220493905") reads as one line: "Order Number: 220493905".
      const cells = elementChildren(el).filter((c) => (c.tagName === 'td' || c.tagName === 'th') && !bb.hidden(c));
      const texts = cells.map((c) => linesOf(c));
      const filled = texts.filter((t) => t.length > 0);
      if (cells.length >= 2 && filled.length === 2 && filled.every((t) => t.length === 1) && !find(el, (e) => e.tagName === 'img' || e.tagName === 'table' || (e.tagName === 'a' && isButtonLink(e)))) {
        const [label, value] = filled.map((t) => t[0]);
        // two links side by side ("Your Orders | Your Account") are navigation, not a label and its value
        const filledCells = cells.filter((_c, k) => texts[k].length > 0);
        const linkOnly = (c: PElement): boolean => {
          const a = find(c, (e) => e.tagName === 'a' && !!attr(e, 'href'));
          return !!a && cleanText(textContent(a)).length >= cleanText(textContent(c)).length * 0.9;
        };
        const navPair = filledCells.every(linkOnly);
        if (!navPair && label.length <= 32 && value.length <= 80 && !/[.!?]$/.test(label) && /\p{L}/u.test(label)) {
          bb.flush();
          bb.text(`${label.replace(/\s*:$/, '')}: ${value}`, z, false, rtl);
          bb.flush();
          return;
        }
      }
    }
    if (tag === 'td' || tag === 'th') {
      bb.flush();
      for (const c of children(el)) visit(c, z, isStrong, pre);
      bb.flush();
      return;
    }
    if (tag === 'pre') {
      bb.flush();
      const text = preText(el).replace(/\r/g, '').replace(/^\n/, '').trimEnd();
      if (text.trim()) bb.push({ kind: 'code', zone: z, text });
      return;
    }
    if (tag === 'p' && (classList(el).some((c) => /^(x_)?MsoNormal$/i.test(c)) || (() => {
      const v = verticalSpace(el);
      return v.explicit && v.top < 4 && v.bottom < 4;
    })())) {
      // Outlook / Word write every line as <p class=MsoNormal> with no margins: lines, not paragraphs.
      const hasContent = linesOf(el).length > 0 || !!find(el, (e) => e.tagName === 'img');
      if (!hasContent) {
        bb.flush();
        return;
      }
      bb.line();
      for (const c of children(el)) visit(c, z, isStrong, pre);
      bb.line();
      return;
    }
    if (tag === 'p' || tag === 'blockquote' || tag === 'center' || tag === 'address' || tag === 'dt' || tag === 'dd' || tag === 'figure' || tag === 'figcaption' || tag === 'section' || tag === 'article' || tag === 'header' || tag === 'footer' || tag === 'aside' || tag === 'main' || tag === 'nav') {
      bb.flush();
      for (const c of children(el)) visit(c, z, isStrong, pre);
      bb.flush();
      return;
    }
    if (tag === 'div' || tag === 'tr' || tag === 'tbody' || tag === 'thead' || tag === 'tfoot' || tag === 'dl' || tag === 'body' || tag === 'html') {
      // Gmail writes one <div> per line; an empty <div><br></div> is the blank line between paragraphs.
      const lines = linesOf(el);
      const hasContent = lines.length > 0 || !!find(el, (e) => e.tagName === 'img' || e.tagName === 'hr');
      if (!hasContent) {
        bb.flush();
        return;
      }
      const v = verticalSpace(el);
      const spaced = v.top >= 8 || v.bottom >= 8;
      if (spaced || attr(el, ZONE)) bb.flush();
      else bb.line();
      for (const c of children(el)) visit(c, z, isStrong, pre);
      if (spaced || attr(el, ZONE)) bb.flush();
      else bb.line();
      return;
    }
    // inline elements (span, font, b, i, u, em, small, sup …)
    for (const c of children(el)) visit(c, z, isStrong, pre);
  };

  visit(root, 'body', false, false);
  bb.flush();
  return bb.blocks;
}

// ── style (designed vs conversational) ───────────────────────────────────────

function isWordCss(css: string): boolean {
  return /MsoNormal|WordSection1|mso-style-|@page WordSection/i.test(css);
}

function classify(root: PElement, css: string[], hasUnsubscribe: boolean): 'designed' | 'conversational' {
  let score = 0;
  const tables = findAll(root, (e) => e.tagName === 'table' && !closest(e, (x) => (attr(x, ZONE) || '') === 'quote' || (attr(x, ZONE) || '') === 'signature'));
  const layoutWide = tables.filter((t) => {
    const w = toPx(attr(t, 'width')) || toPx(styleOf(t).get('width')) || toPx(styleOf(t).get('max-width'));
    return (attr(t, 'role') || '') === 'presentation' || w >= 400 || /100%/.test(attr(t, 'width') || '');
  });
  if (layoutWide.length >= 1) score += 2;
  if (tables.some((t) => find(t, (e) => e.tagName === 'table'))) score += 1;
  const designCss = css.filter((c) => !isWordCss(c)).join('\n');
  if (/@media/i.test(designCss)) score += 2;
  if ((designCss.match(/\{/g) || []).length >= 5) score += 1;
  const images = findAll(root, (e) => e.tagName === 'img' && !zoneOf(e)).filter((i) => {
    const { w } = imageSize(i);
    return Number.isNaN(w) || w >= 100;
  });
  if (images.length >= 2) score += 2;
  else if (images.length === 1 && imageSize(images[0]).w >= 300) score += 1;
  const bgs = findAll(root, (e) => !!attr(e, 'bgcolor') || /background(-color)?\s*:\s*(?!transparent|none|inherit|#fff\b|#ffffff\b|white\b|rgb\(255,\s*255,\s*255\))/i.test(attr(e, 'style') || '')).filter((e) => !zoneOf(e));
  if (bgs.length >= 2) score += 2;
  else if (bgs.length === 1) score += 1;
  if (findAll(root, (e) => e.tagName === 'a' && isButtonLink(e)).length) score += 1;
  if (hasUnsubscribe) score += 1;
  if (findAll(root, (e) => e.tagName === 'center').length) score += 1;
  return score >= 3 ? 'designed' : 'conversational';
}

/** Bare URLs in text become links, as Gmail does (never inside an existing link). Each parent's children are rebuilt once. */
function linkify(root: PElement): void {
  const URL_RE = /\bhttps?:\/\/[^\s<>"'()]+[^\s<>"'().,;:!?]/g;
  const SKIP_TAGS = new Set(['a', 'style', 'script', 'textarea', 'title']);
  const visit = (n: PParent): void => {
    let next: PNode[] | null = null;
    for (let k = 0; k < n.childNodes.length; k++) {
      const c = n.childNodes[k];
      if (isElement(c)) {
        if (!SKIP_TAGS.has(c.tagName)) visit(c);
        next?.push(c);
        continue;
      }
      const v = isText(c) ? c.value : '';
      URL_RE.lastIndex = 0;
      if (!v.includes('http') || !URL_RE.test(v)) {
        next?.push(c);
        continue;
      }
      if (!next) next = n.childNodes.slice(0, k);
      URL_RE.lastIndex = 0;
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = URL_RE.exec(v))) {
        if (m.index > last) next.push({ nodeName: '#text', value: v.slice(last, m.index), parentNode: n } as PNode);
        const a = { nodeName: 'a', tagName: 'a', attrs: [{ name: 'href', value: m[0] }], namespaceURI: root.namespaceURI, childNodes: [] as PNode[], parentNode: n } as unknown as PElement;
        a.childNodes.push({ nodeName: '#text', value: m[0], parentNode: a } as unknown as PNode);
        next.push(a as unknown as PNode);
        last = m.index + m[0].length;
      }
      if (last < v.length) next.push({ nodeName: '#text', value: v.slice(last), parentNode: n } as PNode);
    }
    if (next) n.childNodes = next as PParent['childNodes'];
  };
  visit(root);
}

/**
 * <body> attributes (background, colours, class, style) survive sanitizing only on an element inside the
 * body: Gmail moves them to a wrapper div, and so do we. bgcolor / background / text become CSS.
 */
function wrapBody(root: PElement): void {
  if (root.tagName !== 'body') return;
  const keep = ['style', 'class', 'dir', 'lang', 'id'];
  const attrs = root.attrs.filter((a) => keep.includes(a.name));
  const css: string[] = [];
  const bg = attr(root, 'bgcolor');
  if (bg && /^#?[0-9a-z]+$/i.test(bg)) css.push(`background-color:${/^[0-9a-f]{3,6}$/i.test(bg) ? `#${bg}` : bg}`);
  const bgi = attr(root, 'background');
  if (bgi && /^https?:/i.test(bgi)) css.push(`background-image:url("${bgi.replace(/["\\]/g, '')}")`);
  const text = attr(root, 'text');
  if (text && /^#?[0-9a-z]+$/i.test(text)) css.push(`color:${/^[0-9a-f]{3,6}$/i.test(text) ? `#${text}` : text}`);
  const style = attrs.find((a) => a.name === 'style');
  if (css.length) {
    if (style) style.value = `${css.join(';')};${style.value}`;
    else attrs.push({ name: 'style', value: css.join(';') });
  }
  if (!attrs.length) return;
  const wrap = { nodeName: 'div', tagName: 'div', attrs: [...attrs, { name: 'data-fm-body', value: '1' }], namespaceURI: root.namespaceURI, childNodes: root.childNodes, parentNode: root } as unknown as PElement;
  for (const c of wrap.childNodes) (c as { parentNode: PParent | null }).parentNode = wrap;
  root.childNodes = [wrap];
}

// ── entry ────────────────────────────────────────────────────────────────────

export function analyzeHtml(html: string, ctx: HtmlContext & { hasUnsubscribe?: boolean } = {}): HtmlAnalysis {
  const doc = parseHtml(html);
  const headEl = headOf(doc);
  const root = bodyOf(doc);
  const htmlEl = elementChildren(doc).find((e) => e.tagName === 'html');
  const lang = (htmlEl && attr(htmlEl, 'lang')) || attr(root, 'lang') || undefined;
  const dirAttr = ((htmlEl && attr(htmlEl, 'dir')) || attr(root, 'dir') || '').toLowerCase();
  const { css, colorScheme, trackers } = clean(doc);
  // what sat below the depth limit is shown but never read: its visibility can't be judged
  let flattened = false;
  for (const el of walkElements(root)) {
    if (!isFlattened(el)) continue;
    setAttr(el, ZONE, 'technical');
    flattened = true;
  }
  if (headEl) {
    // Nothing in <head> is content once styles and metas are read.
    for (const c of [...headEl.childNodes]) remove(c);
  }
  // the classes and ids the email uses: rules naming others can't match and cost nothing
  const present = new Set<string>();
  for (const el of walkElements(root)) {
    const id = attr(el, 'id');
    if (id) present.add(`#${id}`);
    for (const c of classList(el)) present.add(`.${c}`);
  }
  const rules = hideSheet(css, present);
  if (flattened) rules.unverified = true;
  resetMemos(rules);
  try {
    return analyzeTree(doc, root, ctx, { css, colorScheme, trackers, lang, dirAttr, rules });
  } finally {
    resetMemos(undefined);
  }
}

function analyzeTree(doc: PDocument, root: PElement, ctx: HtmlContext & { hasUnsubscribe?: boolean }, a: { css: string[]; colorScheme: string | undefined; trackers: number; lang: string | undefined; dirAttr: string; rules: HideSheet }): HtmlAnalysis {
  const { css, colorScheme, trackers, lang, dirAttr, rules } = a;
  const quoteMessages = zone(doc, root, ctx);

  // Preheader: hidden text before the first visible text.
  let preheader: string | undefined;
  for (const el of walkElements(root)) {
    if (inlineHidden(el)) {
      const t = cleanText(textContent(el));
      if (t.length >= 8) {
        preheader = t.replace(/[͏‌ \s]+/g, ' ').trim();
        mark(el, 'preheader');
      }
      break;
    }
    if (isElement(el) && el.childNodes.some((c) => isText(c) && cleanText(c.value).length > 2)) break;
  }

  let blocks = walkBlocks(root, rules);
  // the semantic pass is bounded on its own (the visual keeps everything): heuristics stay fast on any input
  const clipped = blocks.length > MAX_BLOCKS;
  if (clipped) blocks = blocks.slice(0, MAX_BLOCKS);
  // Nothing outside the quote: it is not history, it is the message (a redirect, a list re-send, a forward
  // with no note). Talon's rule — keep the quote when the reply would be empty.
  const authorChars = blocks.filter((b) => b.zone === 'body').reduce((n, b) => n + b.text.replace(/\s+/g, '').length, 0);
  if (authorChars === 0 && !blocks.some((b) => b.zone === 'body' && b.kind === 'image') && blocks.some((b) => b.zone === 'quote')) {
    for (const b of blocks) if (b.zone === 'quote') b.zone = 'forward';
    for (const el of findAll(root, (e) => attr(e, ZONE) === 'quote')) setAttr(el, ZONE, 'forward');
  }
  blocks = zoneTextBlocks(blocks, { fromName: ctx.fromName, designed: false });
  const style = classify(root, css, !!ctx.hasUnsubscribe);
  if (style === 'designed') blocks = zoneTextBlocks(blocks, { fromName: ctx.fromName, designed: true, second: true });

  const remoteImages = findAll(root, (e) => e.tagName === 'img' && /^https?:/i.test(attr(e, 'src') || '')).length;
  linkify(root);
  wrapBody(root);
  return {
    annotatedHtml: serialize(doc),
    blocks,
    style,
    preheader,
    darkReady: hasDarkSupport(css, colorScheme),
    lang,
    rtl: dirAttr === 'rtl' || undefined,
    trackers,
    remoteImages,
    quoteMessages,
    css,
    ...(rules.unverified ? { unverified: true } : {}),
    ...(clipped ? { clipped: true } : {}),
  };
}

export { hasClass, zoneOf };
