/**
 * One message → MailDoc (docs/RENDERING.md §3). The single entry point the renderers, the read
 * plan and the agent's text use. Isomorphic and memoized (cardModel rebuilds plans on every render).
 */
import type { EmailMessage } from '@/types';
import { analyzeHtml, parseHeaderLines, type HtmlAnalysis } from './html';
import { footerScore, isForwardLine, isHeaderCluster, isAttribution } from './lexicon';
import { analyzePlain } from './plain';
import type { MailBlock, MailDoc } from './types';

export type AnalyzableMessage = Pick<EmailMessage, 'body' | 'bodyHtml'> & Partial<Pick<EmailMessage, 'id' | 'subject' | 'from' | 'listUnsubscribe' | 'reaction' | 'bodyFromHtml'>>;

const CACHE = new Map<string, { doc: MailDoc & { html?: HtmlAnalysis }; bytes: number }>();
const CACHE_MAX = 64;
/** The memo is bounded by size too: a few multi-megabyte newsletters must not fill a 512 MiB instance. */
const CACHE_MAX_BYTES = 12_000_000;
const CACHE_SKIP_BYTES = 1_200_000;
let cacheBytes = 0;
/**
 * HTML beyond this is not analyzed (Gmail clips messages over 102 KB; the real corpus peaks at 242 KB).
 * parse5 closes whatever the cut leaves open. Analysis is linear: ≈ 1 s here for the worst shapes,
 * and every input this size is memoized (CACHE_SKIP_BYTES is above it), so it is paid once.
 */
export const MAX_HTML_CHARS = 600_000;
const MAX_TEXT_CHARS = 500_000;
const SERVER = typeof window === 'undefined';

function remember(key: string, doc: MailDoc & { html?: HtmlAnalysis }, inputBytes: number): void {
  // the server never renders: it keeps only what the read plan and the agent use
  if (SERVER && doc.html) doc.html = { ...doc.html, annotatedHtml: '', css: [] };
  const bytes = SERVER ? Math.round(inputBytes * 0.5) : inputBytes * 3;
  if (inputBytes > CACHE_SKIP_BYTES) return;
  while (CACHE.size && (CACHE.size >= CACHE_MAX || cacheBytes + bytes > CACHE_MAX_BYTES)) {
    const oldest = CACHE.keys().next().value as string;
    cacheBytes -= CACHE.get(oldest)?.bytes ?? 0;
    CACHE.delete(oldest);
  }
  CACHE.set(key, { doc, bytes });
  cacheBytes += bytes;
}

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
  const keys = blocks.map((b) => `${b.zone}|${b.kind}|${b.text}`);
  const out: MailBlock[] = [];
  const outKeys: string[] = [];
  for (let i = 0; i < blocks.length; ) {
    let skipped = false;
    for (let len = Math.min(20, outKeys.length); len >= 3; len--) {
      if (i + len > blocks.length) continue;
      const base = outKeys.length - len;
      let same = true;
      for (let k = 0; k < len; k++) {
        if (outKeys[base + k] !== keys[i + k]) {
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
    if (!skipped) {
      out.push(blocks[i]);
      outKeys.push(keys[i++]);
    }
  }
  return out;
}

/** Prose wrapped in <pre> (some mailers send plain text that way) is read as plain text. */
function reflowPre(blocks: MailBlock[], fromName?: string): MailBlock[] {
  const out: MailBlock[] = [];
  for (const b of blocks) {
    if (b.kind === 'code' && (b.zone === 'body' || b.zone === 'forward')) {
      const lines = b.text.split('\n');
      // "   x" (3 spaces then a non-space) is the same test as / {3,}\S/, without its quadratic backtracking
      const aligned = lines.filter((l) => / {3}\S/.test(l.trimStart()) || /[│┌└├═║|]/.test(l)).length;
      if (aligned < Math.max(2, lines.length * 0.4)) {
        for (const x of analyzePlain(b.text, { fromName })) out.push({ ...x, zone: x.zone === 'body' ? b.zone : x.zone });
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

/**
 * Delivery failures (Outlook NDRs, Gmail "Delivery Status Notification", mailer-daemon): the opening
 * explanation is the message; the admin sections (error details, hops, original headers) are
 * technical — shown, never spoken.
 */
const BOUNCE_SUBJECT = /^(undeliverable|undelivered|delivery (status notification|has failed|failure|incomplete)|mail delivery (failed|subsystem)|returned mail|failure notice|message not delivered)/i;
const BOUNCE_SECTION = /^(more info for email admins|original message details|error details|notification details|message hops|original message headers|diagnostic information for administrators|technical details of (permanent|temporary) failure|the response (from the remote server )?was:|reporting-mta:|final-recipient:)/i;
function technicalBounceSections(blocks: MailBlock[], subject?: string, fromEmail?: string): void {
  if (!BOUNCE_SUBJECT.test((subject || '').trim()) && !/^(mailer-daemon|postmaster)@/i.test(fromEmail || '')) return;
  let on = false;
  for (const b of blocks) {
    if (!on && (b.zone === 'body' || b.zone === 'forward') && BOUNCE_SECTION.test(b.text.trim())) on = true;
    if (on && (b.zone === 'body' || b.zone === 'forward' || b.zone === 'footer')) b.zone = 'technical';
  }
}

export function analyzeMessage(message: AnalyzableMessage): MailDoc & { html?: HtmlAnalysis } {
  const fullHtml = message.bodyHtml && message.bodyHtml.trim() ? message.bodyHtml : '';
  const fullText = message.body || '';
  const key = `${message.id ?? ''}|${fullHtml.length}:${djb2(fullHtml)}|${fullText.length}:${djb2(fullText)}|${message.subject ?? ''}|${message.reaction ?? ''}|${message.from?.email ?? ''}|${message.from?.name ?? ''}|${message.listUnsubscribe ? 1 : 0}|${message.bodyFromHtml ? 1 : 0}`;
  const hit = CACHE.get(key);
  if (hit) {
    // most recently used last
    CACHE.delete(key);
    CACHE.set(key, hit);
    return hit.doc;
  }
  if (message.reaction) {
    // Gmail shows a reaction as a chip under the message it reacts to; its HTML alternative ("X reacted
    // via Gmail") is for other mail apps. The emoji is the content.
    const doc: MailDoc = { style: 'plain', blocks: [{ kind: 'paragraph', zone: 'body', text: message.reaction }], darkReady: true, trackers: 0, remoteImages: 0, quoteMessages: 0, suspiciousLinks: 0, reaction: message.reaction };
    remember(key, doc, 64);
    return doc;
  }
  let doc: MailDoc & { html?: HtmlAnalysis };
  try {
    // a body derived from the HTML is not a plain alternative: it holds exactly what the HTML hides
    doc = analyze(message, fullHtml.slice(0, MAX_HTML_CHARS), fullHtml && message.bodyFromHtml ? '' : fullText.slice(0, MAX_TEXT_CHARS));
    if (fullHtml.length > MAX_HTML_CHARS || fullText.length > MAX_TEXT_CHARS) doc.clipped = true;
  } catch (e) {
    // Never let one hostile or broken email take the screen (or the server's read plan) down: read it
    // as plain text. The visual falls back to the plain body too (no `html`).
    console.warn('[mail] analysis failed; plain-text fallback', e instanceof Error ? e.message : e);
    const plain = fullText || stripTags(fullHtml.slice(0, MAX_HTML_CHARS));
    const blocks = plain
      .slice(0, 50_000)
      .split(/\n\s*\n/)
      .map((t) => t.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .map((t): MailBlock => ({ kind: 'paragraph', zone: 'body', text: t }));
    doc = { style: 'plain', blocks, darkReady: true, trackers: 0, remoteImages: 0, quoteMessages: 0, suspiciousLinks: 0, clipped: true };
  }
  remember(key, doc, fullHtml.length + fullText.length);
  return doc;
}

/** Tags out, <style>/<script> bodies out — linear (indexOf, and a tag pattern that can't backtrack across "<"). */
function stripTags(html: string): string {
  let out = '';
  let i = 0;
  const lower = html.toLowerCase();
  while (i < html.length) {
    const s = lower.indexOf('<style', i);
    const k = lower.indexOf('<script', i);
    const next = s < 0 ? k : k < 0 ? s : Math.min(s, k);
    if (next < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, next);
    const close = lower.indexOf(next === s ? '</style' : '</script', next);
    if (close < 0) break;
    i = close + 8;
  }
  return out.replace(/<[^<>]*>/g, ' ');
}

export const UNVERIFIED_NOTE = "This email is built in a way FloMail can't check for hidden text, so it isn't read aloud. Open the original to see it.";

/**
 * The text/plain alternative as blocks, when it is a real one: not HTML, not CSS that leaked into it,
 * and with prose of its own (ESPs generate a text part for image-only mail that is just its links).
 */
function plainAlternative(text: string, ctx: { subject?: string; fromName?: string }): MailBlock[] | null {
  if (text.trim().length < 50) return null;
  // anything tag-like ("<x … >", the old /<[a-z][\s\S]*>/ test) — as a linear scan
  const lt = text.search(/<[a-z]/i);
  if (lt >= 0 && text.indexOf('>', lt) > 0) return null;
  // CSS leaked into the text part. Linear: no overlapping whitespace quantifiers, first 20 KB only.
  if (/[{;]\s*[a-z-]+\s*:\s*[^;{}\s][^;{}]*;|@media|@font-face/i.test(text.slice(0, 20_000))) return null;
  const plainBlocks = structure(analyzePlain(text, ctx));
  const prose = plainBlocks
    .filter((b) => (b.zone === 'body' || b.zone === 'forward') && footerScore(b.text) === 0)
    .map((b) => b.text.replace(/\(https?:[^)\s]*\)|<https?:[^>\s]*>|\bhttps?:\/\/\S+/g, ''))
    .join('')
    .replace(/[^\p{L}]+/gu, '');
  return prose.length >= 30 ? plainBlocks : null;
}

function analyze(message: AnalyzableMessage, html: string, text: string): MailDoc & { html?: HtmlAnalysis } {
  const fromName = message.from?.name || message.from?.email?.split('@')[0];
  const ctx = { subject: message.subject, fromName, fromEmail: message.from?.email, hasUnsubscribe: !!message.listUnsubscribe };
  let doc: MailDoc & { html?: HtmlAnalysis };
  if (html) {
    const a = analyzeHtml(html, ctx);
    let blocks = structure(dedupeRuns(reflowPre(a.blocks, fromName)));
    // An HTML part with (almost) no text next to a real plain-text part: read the plain text, show the HTML.
    // And when the HTML's hiding couldn't be fully checked, what it calls visible may not be: the plain
    // text is what a plain client shows; without one, nothing of the HTML is read (fail closed).
    const images = (): MailBlock[] => blocks.filter((b) => b.kind === 'image' && (b.zone === 'body' || b.zone === 'forward'));
    if (a.unverified) {
      const plain = plainAlternative(text, ctx);
      if (plain) blocks = plain; // not even the HTML's images: their alt text is unverified too
      else {
        for (const b of blocks) if (b.zone === 'body' || b.zone === 'forward') b.zone = 'technical';
        blocks = [{ kind: 'paragraph', zone: 'body', text: UNVERIFIED_NOTE }, ...blocks];
      }
    } else if (authorChars(blocks) < 20) {
      const plain = plainAlternative(text, ctx);
      if (plain) blocks = [...plain, ...images()];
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
      ...(a.unverified ? { unverified: true } : {}),
      ...(a.clipped ? { clipped: true } : {}),
      html: a,
    };
  } else {
    const blocks = structure(analyzePlain(text, ctx));
    doc = { style: 'plain', blocks, darkReady: true, trackers: 0, remoteImages: 0, quoteMessages: blocks.some((b) => b.zone === 'quote') ? 1 : 0, suspiciousLinks: 0 };
  }
  technicalBounceSections(doc.blocks, message.subject, message.from?.email);
  return doc;
}

export function clearAnalysisCache(): void {
  CACHE.clear();
  cacheBytes = 0;
}
