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
    default: {
      let t = b.text;
      if (forAgent && b.links?.length) {
        for (const l of b.links.slice(0, 12)) {
          const info = linkInfo(l.text, l.href);
          if (!info.realHost) continue;
          // a link whose text names another site: say so plainly, so "is this legit?" can be answered
          if (info.suspicious) {
            t = t.replace(l.text, `${l.text} (→ ${info.realHost} — NOT the site its text names)`);
            continue;
          }
          if (l.text.includes(info.realHost) || /^https?:/i.test(l.text)) continue;
          t = t.replace(l.text, `${l.text} (${info.realHost})`);
        }
      }
      return t;
    }
  }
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
