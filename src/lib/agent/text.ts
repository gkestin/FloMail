/**
 * Plain-text helpers owned by the brain (pure, isomorphic): HTML → text,
 * quote/signature stripping, paragraph splitting for read-aloud, the readable
 * body of a message. `extractTextFromHtml` and `stripQuotedAndSignature` are
 * the v1 functions moved out of lib/voice-agent.ts so the brain no longer
 * depends on that file. Shared with the client through read-plan.ts, so
 * nothing here may import server code.
 */
import type { EmailMessage, EmailThread } from '@/types';
import { agentText } from '@/lib/mail/text';

/** Gmail keeps unsent drafts inside the thread; they must never read as sent mail. */
export function isDraftMessage(msg: Pick<EmailMessage, 'labels'>): boolean {
  return (msg.labels || []).includes('DRAFT');
}

/** Messages that were actually sent or received (Gmail keeps unsent drafts inside the thread). */
export function sentMessages(thread: Pick<EmailThread, 'messages'>): EmailMessage[] {
  return thread.messages.filter((m) => !isDraftMessage(m));
}

/**
 * Best readable body for a message, from the mail pipeline (docs/RENDERING.md §6.3): the sender's text
 * with structure as light markdown, link destinations kept as hosts, the signature after "-- ", quoted
 * history as "> " lines, boilerplate (footers, disclaimers, preheaders, "view in browser") dropped.
 * Falls back to the v1 flattening only if the pipeline throws: an email whose text is all hidden has
 * nothing to give the agent (the v1 flattening would hand it exactly what the sender hid).
 */
export function messageBodyText(msg: Pick<EmailMessage, 'body' | 'bodyHtml'> & Partial<Pick<EmailMessage, 'id' | 'subject' | 'from' | 'listUnsubscribe'>>): string {
  try {
    return agentText(msg);
  } catch {
    /* fall through to v1 */
  }
  let body = msg.body || '';
  if (msg.bodyHtml) {
    const fromHtml = extractTextFromHtml(msg.bodyHtml);
    if (fromHtml.length > body.length * 1.5 || body.length < 50) body = fromHtml;
  }
  return body;
}

export function extractTextFromHtml(html: string): string {
  if (!html) return '';
  let text = html;
  text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|li|h[1-6]|blockquote|section|article|header|footer)>/gi, '\n');
  text = text.replace(/<\/td>/gi, '\t');
  text = text.replace(/<\/tr>/gi, '\n');
  text = text.replace(/<[^>]*>/g, '');
  text = text.replace(/&nbsp;/gi, ' ');
  text = text.replace(/&amp;/gi, '&');
  text = text.replace(/&lt;/gi, '<');
  text = text.replace(/&gt;/gi, '>');
  text = text.replace(/&quot;/gi, '"');
  text = text.replace(/&#39;/gi, "'");
  text = text.replace(/&zwnj;/gi, '');
  text = text.replace(/&zwj;/gi, '');
  text = text.replace(/&#x([0-9a-fA-F]+);/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  text = text.replace(/&#(\d+);/g, (_, dec: string) => String.fromCharCode(parseInt(dec, 10)));
  text = text.replace(/\t+/g, ' ');
  text = text.replace(/ +/g, ' ');
  text = text.replace(/\n\s*\n\s*\n/g, '\n\n');
  return text.trim();
}

/**
 * Strips quoted reply chains and trailing signatures from extracted plain
 * text so read-aloud speaks only the sender's fresh message. Conservative:
 * if trimming would remove everything, the original text is returned.
 */
export function stripQuotedAndSignature(text: string): string {
  if (!text) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const nextTwo = `${lines[i + 1] || ''} ${lines[i + 2] || ''}`.trim();
    const isQuoteStart =
      /^On\b.+\bwrote:?\s*$/i.test(t) ||
      /^-{2,}\s*Forwarded message\s*-{2,}/i.test(t) ||
      /^-{3,}\s*Original Message\s*-{3,}/i.test(t) ||
      /^Begin forwarded message:?/i.test(t) ||
      (/^From:\s*\S/i.test(t) && /\b(Sent|Date):\s*\S/i.test(nextTwo)) ||
      t.startsWith('>');
    if (isQuoteStart) break;
    if (/^--\s*$/.test(lines[i])) break; // standard signature delimiter
    kept.push(lines[i]);
  }
  const result = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return result || text.trim();
}

const MAX_PARAGRAPH_CHARS = 700;
const TARGET_PART_CHARS = 450;
/** No spoken part is ever longer than this, whatever the text looks like. */
export const MAX_SPOKEN_PART_CHARS = 900;

/** Cuts text without sentence ends into pieces of at most `max` characters, at spaces when there are any. */
export function hardSlice(text: string, max: number = MAX_SPOKEN_PART_CHARS): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const space = rest.lastIndexOf(' ', max);
    const cut = space > max / 2 ? space : max;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/** Splits an over-long paragraph at sentence ends so each spoken part stays interruptible. */
function splitLongParagraph(paragraph: string): string[] {
  if (paragraph.length <= MAX_PARAGRAPH_CHARS) return [paragraph];
  const sentences = paragraph.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [paragraph];
  const parts: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > TARGET_PART_CHARS) {
      parts.push(current.trim());
      current = '';
    }
    current += sentence;
  }
  if (current.trim()) parts.push(current.trim());
  // Text with no sentence ends (a pasted table, a URL list) still must not become one giant part.
  return parts.flatMap((part) => hardSlice(part));
}

/**
 * Paragraphs of a message for read-aloud: blank lines separate paragraphs,
 * single newlines inside one become spaces (hard-wrapped mail), over-long
 * paragraphs are split at sentence ends.
 */
export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .flatMap(splitLongParagraph);
}

export function wordCount(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length;
}

export function clipText(text: string, max: number, ellipsis = '…'): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}${ellipsis}` : text;
}

/**
 * Mail, web pages and search results are DATA the model reads, never markup
 * or instructions (prompt-injection boundary). Angle brackets become look-alike
 * quotes, so no tag — ours or anyone's — can be opened or closed from inside
 * the text, and our own plain-text block markers cannot be imitated.
 */
export function asData(text: string): string {
  return text
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/THREAD OPENED/g, 'thread opened')
    .replace(/SESSION RECEIPTS/g, 'session receipts')
    .replace(/\[YOU\]/g, '(you)')
    .replace(/\[DRAFT — not sent\]/g, '(draft)');
}

/** A sender name or subject as a short plain label (ledger lines, receipts, spoken confirmations). */
export function plainLabel(text: string): string {
  return text.replace(/[<>‹›]/g, ' ').replace(/\s+/g, ' ').trim();
}
