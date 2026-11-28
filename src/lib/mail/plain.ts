/**
 * Plain-text email → blocks (docs/RENDERING.md §5.2). Quote levels ('>'), attributions, forward
 * separators and Outlook header clusters; paragraphs, list items, underlined / all-caps headings,
 * rule lines, preformatted runs (ASCII tables, code). Then the shared text zoning (signatures,
 * mail-app lines, disclaimers, list footers).
 */
import { isAttribution, isForwardLine, isHeaderCluster, isOriginalMessageLine, UNDERSCORE_SEPARATOR_RE } from './lexicon';
import { parseHeaderLines } from './html';
import { zoneTextBlocks } from './zoning';
import type { InlineLink, MailBlock, Zone } from './types';

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()"']+[^\s<>()"'.,;:!?]/gi;

function linksIn(text: string): InlineLink[] | undefined {
  const out: InlineLink[] = [];
  for (const m of text.matchAll(URL_RE)) out.push({ text: m[0], href: m[0].startsWith('www.') ? `https://${m[0]}` : m[0] });
  return out.length ? out : undefined;
}

const LIST_RE = /^\s*([-*•+‣◦▪–]|\d{1,3}[.)]|[a-z][.)])\s+\S/;
const RULE_RE = /^\s*([-=_*#~•·]\s?){3,}\s*$/;

function isPreformatted(lines: string[]): boolean {
  // ASCII tables, code, aligned columns: many runs of 3+ spaces or box-drawing / pipes in most lines.
  const wide = lines.filter((l) => / {3,}\S/.test(l.trimStart()) || /[│┃┌┐└┘├┤┬┴┼═║╔╗╚╝]|\|.*\|/.test(l)).length;
  return lines.length >= 2 && wide >= Math.max(2, lines.length * 0.6);
}

interface Line {
  text: string;
  depth: number;
}

/** Splits a plain body into author / forward / quote lines. */
function zoneLines(text: string, subject?: string): { line: string; zone: Zone; depth: number }[] {
  const raw = text.replace(/\r\n?/g, '\n').split('\n');
  const lines: Line[] = raw.map((l) => {
    const m = /^((?:\s?>)+)\s?/.exec(l);
    return m ? { text: l.slice(m[0].length), depth: (m[1].match(/>/g) || []).length } : { text: l, depth: 0 };
  });
  const isFwdSubject = /^\s*(fwd?|fw)\s*:/i.test(subject || '');
  const out: { line: string; zone: Zone; depth: number }[] = [];
  let mode: Zone = 'body';
  let forwardFrom = -1;
  const plainLines = lines.map((l) => l.text.trim());
  for (let i = 0; i < lines.length; i++) {
    const { text: t, depth } = lines[i];
    const trimmed = t.trim();
    if (mode === 'body' || mode === 'forward') {
      const startsQuoteHistory =
        (depth === 0 && isAttribution(trimmed) && lines.slice(i + 1, i + 4).some((l) => l.depth > 0 || !l.text.trim())) ||
        (depth === 0 && isOriginalMessageLine(trimmed)) ||
        (depth === 0 && UNDERSCORE_SEPARATOR_RE.test(trimmed) && isHeaderCluster(plainLines, i + 1)) ||
        (depth === 0 && isHeaderCluster(plainLines, i) && !(mode === 'forward' && i - forwardFrom <= 2));
      if (depth === 0 && isForwardLine(trimmed) && !isOriginalMessageLine(trimmed)) {
        mode = 'forward';
        forwardFrom = i;
        out.push({ line: t, zone: 'forward', depth: 0 });
        continue;
      }
      if (startsQuoteHistory) {
        const asForward: boolean = isFwdSubject && mode === 'body' && isHeaderCluster(plainLines, i);
        mode = asForward ? 'forward' : 'quote';
        if (asForward) forwardFrom = i;
        out.push({ line: t, zone: mode, depth });
        continue;
      }
      if (depth > 0) {
        // A '>' run inside the author's text (interleaved reply or a bottom-posted quote).
        out.push({ line: t, zone: 'quote', depth });
        continue;
      }
      out.push({ line: t, zone: mode, depth });
      continue;
    }
    out.push({ line: t, zone: 'quote', depth });
  }
  // An attribution line right before a '>' run belongs to the quote.
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i].zone !== 'quote' && isAttribution(out[i].line.trim())) {
      let k = i + 1;
      while (k < out.length && !out[k].line.trim()) k++;
      if (k < out.length && out[k].zone === 'quote') out[i].zone = 'quote';
    }
  }
  return out;
}

export function analyzePlain(text0: string, ctx: { subject?: string; fromName?: string } = {}): MailBlock[] {
  // whitespace runs of 200+ carry no layout and make line heuristics slow: cut them once, here
  const text = text0.length >= 200 && /[ \t]{200}|\n{200}/.test(text0) ? text0.replace(/[ \t]{200,}/g, ' '.repeat(8)).replace(/\n{200,}/g, '\n\n') : text0;
  const zoned = zoneLines(text, ctx.subject);
  const blocks: MailBlock[] = [];
  let para: { lines: string[]; zone: Zone } | null = null;
  const flush = (): void => {
    if (!para) return;
    const { lines, zone } = para;
    para = null;
    const nonEmpty = lines.filter((l) => l.trim());
    if (!nonEmpty.length) return;
    // forward header: the separator line + header lines
    if (zone === 'forward' && isForwardLine(nonEmpty[0].trim())) {
      const meta = parseHeaderLines(nonEmpty.slice(1));
      blocks.push({ kind: 'forward_header', zone: 'forward', text: nonEmpty.join('\n'), meta });
      return;
    }
    if (isPreformatted(nonEmpty)) {
      blocks.push({ kind: 'code', zone, text: lines.join('\n').replace(/^\n+/, '').trimEnd() });
      return;
    }
    // headings: "Title\n=====" / "Title\n-----"
    if (nonEmpty.length === 2 && RULE_RE.test(nonEmpty[1]) && nonEmpty[0].trim().length <= 80 && !RULE_RE.test(nonEmpty[0])) {
      blocks.push({ kind: 'heading', zone, text: nonEmpty[0].trim(), level: /=/.test(nonEmpty[1]) ? 1 : 2 });
      return;
    }
    let current: string[] = [];
    let listN = 0;
    const emit = (): void => {
      if (!current.length) return;
      const t = current.join('\n').trim();
      current = [];
      if (!t) return;
      const links = linksIn(t);
      blocks.push({ kind: 'paragraph', zone, text: t, ...(links ? { links } : {}) });
    };
    for (const l of nonEmpty) {
      if (RULE_RE.test(l) && l.trim() !== '--' && l.trim() !== '-- ') {
        emit();
        blocks.push({ kind: 'separator', zone, text: '' });
        continue;
      }
      if (LIST_RE.test(l)) {
        emit();
        const m = /^\s*(\d{1,3})[.)]/.exec(l);
        const item = l.replace(/^\s*([-*•+‣◦▪–]|\d{1,3}[.)]|[a-z][.)])\s+/, '').trim();
        const links = linksIn(item);
        blocks.push({ kind: 'list_item', zone, text: item, level: 1, ...(m ? { ordered: true, index: parseInt(m[1], 10) } : {}), ...(links ? { links } : {}) });
        listN++;
        continue;
      }
      if (listN > 0 && /^\s{2,}\S/.test(l) && blocks.length && blocks[blocks.length - 1].kind === 'list_item') {
        blocks[blocks.length - 1].text += ` ${l.trim()}`;
        continue;
      }
      current.push(l.replace(/\s+$/, ''));
    }
    emit();
  };
  for (const { line, zone } of zoned) {
    if (!line.trim()) {
      if (para && (para as { zone: Zone }).zone === zone) flush();
      continue;
    }
    if (para && (para as { zone: Zone }).zone !== zone) flush();
    if (!para) para = { lines: [], zone };
    (para as { lines: string[] }).lines.push(line);
    // A forward separator's header block ends at the first blank line (handled by flush on blank).
  }
  flush();
  // ALL CAPS short line alone = heading (marketing plain text).
  for (const b of blocks) {
    if (b.kind === 'paragraph' && !b.text.includes('\n') && b.text.length <= 60 && /[A-Z]{2}/.test(b.text) && b.text === b.text.toUpperCase() && b.text.split(/\s+/).length >= 2 && !/[.!?,]$/.test(b.text)) {
      b.kind = 'heading';
      b.level = 2;
    }
  }
  return zoneTextBlocks(blocks, { fromName: ctx.fromName, designed: false });
}
