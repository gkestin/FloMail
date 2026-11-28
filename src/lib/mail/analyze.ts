/**
 * One message → MailDoc (docs/RENDERING.md §3). The single entry point the renderers, the read
 * plan and the agent's text use. Isomorphic and memoized (cardModel rebuilds plans on every render).
 */
import type { EmailMessage } from '@/types';
import { analyzeHtml, parseHeaderLines, type HtmlAnalysis } from './html';
import { isForwardLine, isHeaderCluster, isAttribution } from './lexicon';
import { analyzePlain } from './plain';
import type { MailBlock, MailDoc } from './types';

export type AnalyzableMessage = Pick<EmailMessage, 'body' | 'bodyHtml'> & Partial<Pick<EmailMessage, 'id' | 'subject' | 'from' | 'listUnsubscribe'>>;

const CACHE = new Map<string, MailDoc & { html?: HtmlAnalysis }>();
const CACHE_MAX = 64;

function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function authorChars(blocks: MailBlock[]): number {
  return blocks.filter((b) => b.zone === 'body' || b.zone === 'forward').reduce((n, b) => n + b.text.replace(/\s+/g, '').length, 0);
}

/** Forward headers and attributions as their own blocks (HTML paragraphs or plain lines). */
function structure(blocks: MailBlock[]): MailBlock[] {
  const out: MailBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind === 'paragraph' && b.zone === 'forward') {
      const ls = b.text.split('\n').map((l) => l.trim());
      if (isForwardLine(ls[0])) {
        // header lines in this paragraph, or in the next one ("Begin forwarded message:" then a blank line)
        let headerLines = ls.slice(1);
        let used = 0;
        if (!headerLines.length && blocks[i + 1]?.zone === 'forward' && blocks[i + 1].kind === 'paragraph' && isHeaderCluster(blocks[i + 1].text.split('\n'), 0)) {
          headerLines = blocks[i + 1].text.split('\n');
          used = 1;
        }
        const head = headerLines.filter((l) => /^\s*\*?[\p{L}-]+\s*:/u.test(l));
        const rest = headerLines.slice(head.length).join('\n').trim();
        out.push({ kind: 'forward_header', zone: 'forward', text: [ls[0], ...head].join('\n'), meta: parseHeaderLines(head) });
        if (rest) out.push({ ...b, text: rest });
        i += used;
        continue;
      }
      if (isHeaderCluster(ls, 0) && (out.length === 0 || out[out.length - 1].zone !== 'forward' || out[out.length - 1].kind === 'separator')) {
        const head = ls.filter((l) => /^\s*\*?[\p{L}-]+\s*:/u.test(l));
        const rest = ls.slice(head.length).join('\n').trim();
        out.push({ kind: 'forward_header', zone: 'forward', text: head.join('\n'), meta: parseHeaderLines(head) });
        if (rest) out.push({ ...b, text: rest });
        continue;
      }
    }
    if (b.kind === 'paragraph' && (b.zone === 'quote' || b.zone === 'forward') && (isAttribution(b.text.split('\n').slice(-1)[0] || '') || isHeaderCluster(b.text.split('\n'), 0))) {
      out.push({ ...b, kind: 'attribution' });
      continue;
    }
    out.push(b);
  }
  return out;
}

/** Responsive mail often ships the same section twice (desktop + mobile): a run that repeats the run right before it is dropped. */
function dedupeRuns(blocks: MailBlock[]): MailBlock[] {
  const key = (b: MailBlock): string => `${b.zone}|${b.kind}|${b.text}`;
  const out: MailBlock[] = [];
  for (let i = 0; i < blocks.length; ) {
    let skipped = false;
    for (let len = Math.min(20, Math.floor(out.length)); len >= 3; len--) {
      if (i + len > blocks.length) continue;
      let same = true;
      for (let k = 0; k < len; k++) {
        if (key(out[out.length - len + k]) !== key(blocks[i + k])) {
          same = false;
          break;
        }
      }
      if (same && blocks.slice(i, i + len).some((b) => b.text.length >= 12)) {
        i += len;
        skipped = true;
        break;
      }
    }
    if (!skipped) out.push(blocks[i++]);
  }
  return out;
}

/** Prose wrapped in <pre> (some mailers send plain text that way) is read as plain text. */
function reflowPre(blocks: MailBlock[], fromName?: string): MailBlock[] {
  const out: MailBlock[] = [];
  for (const b of blocks) {
    if (b.kind === 'code' && (b.zone === 'body' || b.zone === 'forward')) {
      const lines = b.text.split('\n');
      const aligned = lines.filter((l) => / {3,}\S/.test(l.trimStart()) || /[│┌└├═║|]/.test(l)).length;
      if (aligned < Math.max(2, lines.length * 0.4)) {
        out.push(...analyzePlain(b.text, { fromName }).map((x) => ({ ...x, zone: x.zone === 'body' ? b.zone : x.zone })));
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

export function analyzeMessage(message: AnalyzableMessage): MailDoc & { html?: HtmlAnalysis } {
  const html = message.bodyHtml && message.bodyHtml.trim() ? message.bodyHtml : '';
  const text = message.body || '';
  const key = `${message.id ?? ''}|${html.length}:${djb2(html)}|${text.length}:${djb2(text)}|${message.subject ?? ''}`;
  const hit = CACHE.get(key);
  if (hit) return hit;
  const fromName = message.from?.name || message.from?.email?.split('@')[0];
  const ctx = { subject: message.subject, fromName, fromEmail: message.from?.email, hasUnsubscribe: !!message.listUnsubscribe };
  let doc: MailDoc & { html?: HtmlAnalysis };
  if (html) {
    const a = analyzeHtml(html, ctx);
    let blocks = structure(dedupeRuns(reflowPre(a.blocks, fromName)));
    // An HTML part with (almost) no text next to a real plain-text part: read the plain text, show the HTML.
    const junkText = /[{;]\s*\n?\s*[a-z-]+\s*:\s*[^;{}]+;|@media|@font-face/i.test(text);
    if (authorChars(blocks) < 20 && text.trim().length >= 50 && !/<[a-z][\s\S]*>/i.test(text) && !junkText) {
      const plainBlocks = structure(analyzePlain(text, ctx));
      const images = blocks.filter((b) => b.kind === 'image' && (b.zone === 'body' || b.zone === 'forward'));
      blocks = [...plainBlocks, ...images];
    }
    doc = {
      style: a.style,
      blocks,
      preheader: a.preheader,
      darkReady: a.darkReady,
      lang: a.lang,
      rtl: a.rtl,
      trackers: a.trackers,
      remoteImages: a.remoteImages,
      quoteMessages: a.quoteMessages,
      suspiciousLinks: 0,
      html: a,
    };
  } else {
    const blocks = structure(analyzePlain(text, ctx));
    doc = { style: 'plain', blocks, darkReady: true, trackers: 0, remoteImages: 0, quoteMessages: blocks.some((b) => b.zone === 'quote') ? 1 : 0, suspiciousLinks: 0 };
  }
  if (CACHE.size >= CACHE_MAX) CACHE.delete(CACHE.keys().next().value as string);
  CACHE.set(key, doc);
  return doc;
}

export function clearAnalysisCache(): void {
  CACHE.clear();
}
