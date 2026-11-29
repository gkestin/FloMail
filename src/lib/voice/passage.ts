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

/** The passage as a DOM Range inside `root` (text nodes joined; a space between blocks), or null. */
export function findPassage(root: Element, quote: string): Range | null {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const pieces: Piece[] = [];
  let joined = '';
  let lastBlock: Element | null = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    const parent = node.parentElement;
    // (text kept only for the voice — an invitation's spoken note, a shown picture's "Image: …" line — is not shown: not matched)
    if (!parent || parent.closest('[hidden], script, style, .fm-rsr, p[data-pic="1"]')) continue;
    const block = parent.closest('p, li, div, td, th, h1, h2, h3, h4, h5, h6, blockquote, pre');
    if (lastBlock && block !== lastBlock && !/\s$/.test(joined)) joined += ' ';
    lastBlock = block;
    pieces.push({ node, at: joined.length });
    joined += node.data;
  }
  const hit = locateIn(joined, quote);
  if (!hit) return null;
  const pos = (offset: number, end: boolean): [Text, number] | null => {
    for (let i = pieces.length - 1; i >= 0; i--) {
      const p = pieces[i];
      if (offset > p.at || (!end && offset === p.at)) {
        const local = Math.min(p.node.data.length, offset - p.at);
        return [p.node, local];
      }
    }
    return pieces[0] ? [pieces[0].node, 0] : null;
  };
  const a = pos(hit[0], false);
  const b = pos(hit[1], true);
  if (!a || !b) return null;
  const range = doc.createRange();
  range.setStart(a[0], a[1]);
  range.setEnd(b[0], b[1]);
  return range;
}

type HighlightRegistry = { set: (name: string, h: unknown) => void; delete: (name: string) => void };

function registry(): { reg: HighlightRegistry; Highlight: new (...r: Range[]) => unknown } | null {
  const css = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const H = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  return css?.highlights && H ? { reg: css.highlights, Highlight: H } : null;
}

/* The ::highlight() rule is injected at runtime, not written in a stylesheet: the production
 * CSS parser (Turbopack / lightningcss) rejects `::highlight(name)` and fails the build, while
 * dev mode lets it through. White 14 %, never cyan (§12.7.1). */
const HIGHLIGHT_STYLE_ID = 'vf-passage-style';
const HIGHLIGHT_RULE = `::highlight(${PASSAGE_HIGHLIGHT}) { background-color: rgba(255, 255, 255, 0.14); color: inherit; }`;

function ensureHighlightStyle(root: Element): void {
  const d = root.ownerDocument;
  if (!d?.head || d.getElementById(HIGHLIGHT_STYLE_ID)) return;
  const el = d.createElement('style');
  el.id = HIGHLIGHT_STYLE_ID;
  el.textContent = HIGHLIGHT_RULE;
  d.head.appendChild(el);
}

/** Marks `range` (replacing any earlier mark). Returns how: the highlight API, the block fallback, or nothing. */
export function markPassage(root: Element, range: Range | null): 'highlight' | 'block' | 'none' {
  clearPassage(root);
  if (!range) return 'none';
  const r = registry();
  if (r) {
    ensureHighlightStyle(root);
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
}
