/**
 * Text renderings of a message from its MailDoc (docs/RENDERING.md §6.3):
 *  - readerText: the sender's own words (body + forwarded messages) — Copy, Listen, intros, excerpts;
 *  - agentText: what the model reads — structure kept as light markdown (headings, lists, table rows,
 *    "[image: …]", "[button: … → host]"), the signature kept (the model may be asked for a phone
 *    number), quoted history as "> " lines, boilerplate (footers, disclaimers, view-online, social,
 *    preheader, mail-app lines) dropped. Links keep their real destination host.
 */
import type { MailBlock } from './types';
import { analyzeMessage, type AnalyzableMessage } from './analyze';
import { linkInfo } from './links';

function blockText(b: MailBlock, forAgent: boolean): string {
  switch (b.kind) {
    case 'heading':
      return forAgent ? `${'#'.repeat(Math.min(3, b.level ?? 2) + 1)} ${b.text}` : b.text;
    case 'list_item':
      return `${'  '.repeat(Math.max(0, (b.level ?? 1) - 1))}${b.ordered ? `${b.index ?? 1}.` : '-'} ${b.text}`;
    case 'table':
      return (b.rows || []).map((r) => r.join(' | ')).join('\n');
    case 'image':
      return forAgent && b.alt ? `[image: ${b.alt}]` : '';
    case 'button': {
      if (!forAgent) return b.text;
      const host = b.href ? linkInfo(b.text, b.href).realHost : '';
      return `[button: ${b.text}${host ? ` → ${host}` : ''}]`;
    }
    case 'separator':
      return forAgent ? '---' : '';
    case 'code':
      return b.text;
    default:
      return forAgent && b.links?.length ? annotateLinks(b.text, b.links.slice(0, 12)) : b.text;
  }
}

/**
 * Inline links as "text (host)" for the model, each after its own occurrence of its text: links come in
 * document order, so the n-th link with a given text is the n-th occurrence after the one before it.
 * Spliced by position — never String.replace with the sender's text, where "$&" / "$'" are patterns.
 */
function annotateLinks(text: string, links: NonNullable<MailBlock['links']>): string {
  let out = '';
  let at = 0;
  for (const l of links) {
    if (!l.text) continue;
    const i = occurrence(text, l.text, at);
    if (i < 0) continue;
    const end = i + l.text.length;
    out += text.slice(at, end);
    at = end;
    const info = linkInfo(l.text, l.href);
    if (!info.realHost) continue;
    // a link whose text names another site: say so plainly, so "is this legit?" can be answered
    if (info.suspicious) out += ` (→ ${info.realHost} — NOT the site its text names)`;
    else if (!l.text.includes(info.realHost) && !/^https?:/i.test(l.text)) out += ` (${info.realHost})`;
  }
  return out + text.slice(at);
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** The next occurrence of `needle` from `from` that is a whole word ("there", not the start of "thereafter"), else the next one. */
function occurrence(text: string, needle: string, from: number): number {
  const first = text.indexOf(needle, from);
  const edgeStart = WORD_CHAR.test(needle[0]);
  const edgeEnd = WORD_CHAR.test(needle[needle.length - 1]);
  for (let i = first, tries = 0; i >= 0 && tries < 20; i = text.indexOf(needle, i + 1), tries++) {
    if ((!edgeStart || !WORD_CHAR.test(text[i - 1] ?? ' ')) && (!edgeEnd || !WORD_CHAR.test(text[i + needle.length] ?? ' '))) return i;
  }
  return first;
}

/** The sender's own words: body and forwarded text, paragraphs separated by blank lines. */
export function readerText(message: AnalyzableMessage): string {
  const doc = analyzeMessage(message);
  return doc.blocks
    .filter((b) => b.zone === 'body' || b.zone === 'forward')
    .map((b) => blockText(b, false))
    .filter((t) => t.trim())
    .join('\n\n')
    .trim();
}

/** The message as the model should read it (see the file comment). */
export function agentText(message: AnalyzableMessage): string {
  const doc = analyzeMessage(message);
  if (doc.reaction) return `[emoji reaction: ${doc.reaction}]`;
  const out: string[] = [];
  let inSignature = false;
  let inQuote = false;
  for (const b of doc.blocks) {
    if (b.zone === 'body' || b.zone === 'forward') {
      inSignature = false;
      inQuote = false;
      const t = blockText(b, true);
      if (t.trim()) out.push(t);
      continue;
    }
    if (b.zone === 'signature') {
      const t = blockText(b, true);
      if (!t.trim()) continue;
      out.push(inSignature ? t : `-- \n${t}`);
      inSignature = true;
      continue;
    }
    if (b.zone === 'quote') {
      const t = blockText(b, true);
      if (!t.trim()) continue;
      out.push(t.split('\n').map((l) => `> ${l}`).join('\n'));
      inQuote = true;
      continue;
    }
  }
  void inQuote;
  return out.join('\n\n').trim();
}

/**
 * One line of the sender's own words for previews (a collapsed message, a draft's original, a chat card):
 * readerText with whitespace collapsed, cut at a word before `max` characters. Never the raw body, which
 * can hold hidden text, quoted history and signatures. Gmail's snippet is the caller's first choice when
 * there is one.
 */
export function previewText(message: AnalyzableMessage, max = 150): string {
  let t = '';
  try {
    t = readerText(message);
  } catch {
    return '';
  }
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.!?–—-]+$/, '')}…`;
}
