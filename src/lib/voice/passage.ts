/**
 * One-tap verification (docs/VOICE-UX-V2.md §12.7.1): find the passage a summary sentence rests
 * on inside the RENDERED email body — whatever the email renderer made of it (the rendering
 * workstream owns that DOM; this only reads its text nodes) — and mark it without touching the
 * DOM: the CSS Custom Highlight API ("vf-passage", white 14 %, never cyan). Where that API is
 * missing, the block holding the passage gets `data-vmark` instead; where the quote is not found
 * nothing is marked (the email is still shown).
 *
 * Matching forgives what the server forgives (intro-text.ts locateQuote): case, runs of
 * whitespace, typographic quotes and dashes — and table cell breaks ("a | b" in the text the
 * summarizer reads, cells in the shown table).
 */

/** The text with forgiving characters folded, and for each folded character its index in `text`. */
export function foldText(text: string): { folded: string; map: number[] } {
  let folded = '';
  const map: number[] = [];
  let space = false;
  for (let i = 0; i < text.length; i++) {
    let ch = text[i];
    // "|" is a cell break in the summarizer's text of a table ("Item | Qty"); the shown table has cells: both fold to a space
    if (/\s/.test(ch) || ch === '|') {
      if (space || folded.length === 0) continue;
      space = true;
      folded += ' ';
      map.push(i);
      continue;
    }
    space = false;
    // an ellipsis is "…" or "...": one dot either way
    if (ch === '…') ch = '.';
    if (ch === '.' && folded.endsWith('.')) continue;
    if (ch === '‘' || ch === '’' || ch === 'ʼ') ch = "'";
    else if (ch === '“' || ch === '”') ch = '"';
    else if (ch === '–' || ch === '—' || ch === '−') ch = '-';
    folded += ch.toLowerCase();
    map.push(i);
  }
  return { folded, map };
}

/** [start, end) of `quote` in `text` (forgiving), or null. */
export function locateIn(text: string, quote: string): [number, number] | null {
  // a list item quoted with its marker ("- A disclaimer …", "• Item"): the shown list draws the marker apart
  const q = foldText(quote.replace(/^\s*(?:[-–—•*·]|\d{1,2}[.)])\s+/, '')).folded.trim();
  if (q.length < 3) return null;
  const { folded, map } = foldText(text);
  const at = folded.indexOf(q);
  if (at < 0) return null;
  return [map[at], map[at + q.length - 1] + 1];
}

export const PASSAGE_HIGHLIGHT = 'vf-passage';

interface Piece {
  node: Text;
  /** Offset of this node's text in the joined string. */
  at: number;
}

/**
 * Text that is not shown, never matched: kept only for the voice (an invitation's spoken note, a
 * shown picture's "Image: …" line), and inside an email frame (the email as designed) its hidden
 * preheader, the "•••" chip and the quoted history while it is folded.
 */
const NOT_SHOWN = '[hidden], script, style, .fm-rsr, p[data-pic="1"], .fm-chip, [data-fm-zone="preheader"], body:not(.fm-show-quote) [data-fm-zone="quote"]';

/** The same-origin email frames (EmailFrame) inside `root`: their documents, in order. */
export function frameDocuments(root: Element | null): Document[] {
  if (!root) return [];
  const docs: Document[] = [];
  root.querySelectorAll('iframe').forEach((f) => {
    try {
      const d = f.contentDocument;
      if (d?.body) docs.push(d);
    } catch {
      /* cross-origin: not ours to read */
    }
  });
  return docs;
}

/**
 * The passage as a DOM Range inside `root` (text nodes joined; a space between blocks), or null.
 * The email as designed sits in a sandboxed same-origin frame: its text is searched too (after
 * `root`'s own), and the range then belongs to the frame's document.
 */
export function findPassage(root: Element, quote: string): Range | null {
  const own = findIn(root, quote);
  if (own) return own;
  for (const d of frameDocuments(root)) {
    const r = findIn(d.body, quote);
    if (r) return r;
  }
  return null;
}

/** The shown text under `root`, joined (a space between blocks), with each text node's place in it. */
export interface TextIndex {
  doc: Document;
  pieces: Piece[];
  joined: string;
}

export function textIndex(root: Element): TextIndex {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const pieces: Piece[] = [];
  let joined = '';
  let lastBlock: Element | null = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    const parent = node.parentElement;
    if (!parent || parent.closest(NOT_SHOWN)) continue;
    const block = parent.closest('p, li, div, td, th, h1, h2, h3, h4, h5, h6, blockquote, pre');
    if (lastBlock && block !== lastBlock && !/\s$/.test(joined)) joined += ' ';
    lastBlock = block;
    pieces.push({ node, at: joined.length });
    joined += node.data;
  }
  return { doc, pieces, joined };
}

/** [start, end) of the joined text as a DOM Range, or null. */
export function rangeIn(index: TextIndex, start: number, end: number): Range | null {
  const { pieces, doc } = index;
  const pos = (offset: number, isEnd: boolean): [Text, number] | null => {
    for (let i = pieces.length - 1; i >= 0; i--) {
      const p = pieces[i];
      if (offset > p.at || (!isEnd && offset === p.at)) {
        const local = Math.min(p.node.data.length, offset - p.at);
        return [p.node, local];
      }
    }
    return pieces[0] ? [pieces[0].node, 0] : null;
  };
  const a = pos(start, false);
  const b = pos(end, true);
  if (!a || !b) return null;
  const range = doc.createRange();
  range.setStart(a[0], a[1]);
  range.setEnd(b[0], b[1]);
  return range;
}

function findIn(root: Element, quote: string): Range | null {
  const index = textIndex(root);
  const hit = locateIn(index.joined, quote);
  return hit ? rangeIn(index, hit[0], hit[1]) : null;
}

type HighlightRegistry = { set: (name: string, h: unknown) => void; delete: (name: string) => void };

/** The highlight registry of a window (each document — the app's, an email frame's — has its own). */
function registry(win: unknown = globalThis): { reg: HighlightRegistry; Highlight: new (...r: Range[]) => unknown } | null {
  const w = win as { CSS?: { highlights?: HighlightRegistry }; Highlight?: new (...r: Range[]) => unknown } | null;
  const css = w?.CSS;
  const H = w?.Highlight;
  return css?.highlights && H ? { reg: css.highlights, Highlight: H } : null;
}

/* The ::highlight() rule is injected at runtime, not written in a stylesheet: the production
 * CSS parser (Turbopack / lightningcss) rejects `::highlight(name)` and fails the build, while
 * dev mode lets it through. On the app's dark reader: white 14 %, never cyan (§12.7.1). Inside an
 * email frame the page may be white paper (designed mail): a marker-pen amber that reads on both. */
const HIGHLIGHT_STYLE_ID = 'vf-passage-style';
const HIGHLIGHT_RULE = `::highlight(${PASSAGE_HIGHLIGHT}) { background-color: rgba(255, 255, 255, 0.14); color: inherit; }`;
const FRAME_HIGHLIGHT_RULE = `::highlight(${PASSAGE_HIGHLIGHT}) { background-color: rgba(250, 204, 21, 0.42); color: inherit; }`;

function ensureHighlightStyle(d: Document | null, rule: string): void {
  if (!d?.head || d.getElementById(HIGHLIGHT_STYLE_ID)) return;
  const el = d.createElement('style');
  el.id = HIGHLIGHT_STYLE_ID;
  el.textContent = rule;
  d.head.appendChild(el);
}

/** Marks `range` (replacing any earlier mark). Returns how: the highlight API, the block fallback, or nothing. */
export function markPassage(root: Element, range: Range | null): 'highlight' | 'block' | 'none' {
  clearPassage(root);
  if (!range) return 'none';
  const doc = range.startContainer.ownerDocument ?? root.ownerDocument;
  const inFrame = doc !== root.ownerDocument;
  const r = registry(doc.defaultView);
  if (r) {
    ensureHighlightStyle(doc, inFrame ? FRAME_HIGHLIGHT_RULE : HIGHLIGHT_RULE);
    r.reg.set(PASSAGE_HIGHLIGHT, new r.Highlight(range));
    return 'highlight';
  }
  const el = (range.startContainer.nodeType === 1 ? (range.startContainer as Element) : range.startContainer.parentElement)?.closest('p, li, div, td, blockquote');
  if (!el) return 'none';
  el.setAttribute('data-vmark', '1');
  return 'block';
}

export function clearPassage(root: Element | null): void {
  registry()?.reg.delete(PASSAGE_HIGHLIGHT);
  root?.querySelectorAll('[data-vmark]').forEach((el) => el.removeAttribute('data-vmark'));
  for (const d of frameDocuments(root)) {
    registry(d.defaultView)?.reg.delete(PASSAGE_HIGHLIGHT);
    d.querySelectorAll('[data-vmark]').forEach((el) => el.removeAttribute('data-vmark'));
  }
}

/** The passage's box in the app's viewport (a range inside an email frame is offset by the frame's place). */
export function passageRect(range: Range): DOMRect {
  const r = range.getBoundingClientRect();
  const frame = range.startContainer.ownerDocument?.defaultView?.frameElement as HTMLElement | null | undefined;
  if (!frame) return r;
  const f = frame.getBoundingClientRect();
  return new DOMRect(r.left + f.left, r.top + f.top, r.width, r.height);
}

// ── named highlights in any document (the reading view over the email as designed) ──────────────

/** Sets highlight `name` to `range` in the range's document, clearing it in every other document of `scope`. */
export function setHighlight(name: string, range: Range | null, scope: readonly Document[], rule: string): boolean {
  const target = range?.startContainer.ownerDocument ?? null;
  for (const d of scope) if (d !== target) registry(d.defaultView)?.reg.delete(name);
  if (!range || !target) return false;
  const r = registry(target.defaultView);
  if (!r) return false;
  const id = `vf-hl-${name}`;
  const css = `::highlight(${name}) { ${rule} }`;
  const known = target.getElementById(id);
  if (known) {
    if (known.textContent !== css) known.textContent = css;
  } else if (target.head) {
    const el = target.createElement('style');
    el.id = id;
    el.textContent = css;
    target.head.appendChild(el);
  }
  r.reg.set(name, new r.Highlight(range));
  return true;
}
