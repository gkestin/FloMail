/**
 * Gmail API message (format=full) → EmailMessage, with no dependency on the send path (mimetext),
 * so the client, the server, the render lab and the tests can parse without pulling Node builds.
 * `src/lib/gmail.ts` re-exports both functions for existing imports.
 */
import type { Attachment, EmailAddress, EmailMessage } from '@/types';
import { parseFrom, parseAddressList, wasSentWithTLS } from '../email-parsing';
import { cidRefs, extractContent } from './mime';

/**
 * Decode HTML entities in text (used for snippets from Gmail API)
 */
export function decodeHtmlEntities(text: string): string {
  if (!text) return '';
  let decoded = text;
  // Named entities
  decoded = decoded.replace(/&nbsp;/gi, ' ');
  decoded = decoded.replace(/&amp;/gi, '&');
  decoded = decoded.replace(/&lt;/gi, '<');
  decoded = decoded.replace(/&gt;/gi, '>');
  decoded = decoded.replace(/&quot;/gi, '"');
  decoded = decoded.replace(/&#39;/gi, "'");
  decoded = decoded.replace(/&apos;/gi, "'");
  decoded = decoded.replace(/&ndash;/gi, '\u2013');
  decoded = decoded.replace(/&mdash;/gi, '\u2014');
  decoded = decoded.replace(/&lsquo;/gi, '\u2018');
  decoded = decoded.replace(/&rsquo;/gi, '\u2019');
  decoded = decoded.replace(/&ldquo;/gi, '\u201C');
  decoded = decoded.replace(/&rdquo;/gi, '\u201D');
  decoded = decoded.replace(/&hellip;/gi, '\u2026');
  decoded = decoded.replace(/&copy;/gi, '\u00A9');
  decoded = decoded.replace(/&reg;/gi, '\u00AE');
  decoded = decoded.replace(/&trade;/gi, '\u2122');
  // Numeric entities (decimal)
  decoded = decoded.replace(/&#(\d+);/gi, (_, num) => String.fromCharCode(parseInt(num, 10)));
  // Numeric entities (hex)
  decoded = decoded.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return decoded;
}

function getHeader(headers: { name: string; value: string }[], name: string): string {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
}

// Helper to convert HTML to plain text while preserving structure
function convertHtmlToPlainText(html: string): string {
  if (!html) return '';

  let text = html;

  // Convert <br> tags to newlines
  text = text.replace(/<br\s*\/?>/gi, '\n');

  // Convert </p>, </div>, </li> to newlines for block elements
  text = text.replace(/<\/(p|div|li|h[1-6])>/gi, '\n');

  // Convert </td> to tab for table cells
  text = text.replace(/<\/td>/gi, '\t');

  // Convert </tr> to newline for table rows
  text = text.replace(/<\/tr>/gi, '\n');

  // Remove remaining HTML tags ([^<>], not [^>]: a run of "<" without ">" would make this quadratic)
  text = text.replace(/<[^<>]*>/g, '');

  // Decode HTML entities
  text = text.replace(/&nbsp;/gi, ' ');
  text = text.replace(/&amp;/gi, '&');
  text = text.replace(/&lt;/gi, '<');
  text = text.replace(/&gt;/gi, '>');
  text = text.replace(/&quot;/gi, '"');
  text = text.replace(/&#39;/gi, "'");
  text = text.replace(/&apos;/gi, "'");

  // Decode numeric entities
  text = text.replace(/&#(\d+);/gi, (match, num) => String.fromCharCode(parseInt(num, 10)));
  text = text.replace(/&#x([0-9a-f]+);/gi, (match, hex) => String.fromCharCode(parseInt(hex, 16)));

  // Clean up excessive whitespace but preserve structure
  text = text.replace(/\n{3,}/g, '\n\n'); // Limit to max 2 newlines
  text = text.replace(/[ \t]+/g, ' '); // Collapse spaces and tabs
  text = text.replace(/\n[ \t]+/g, '\n'); // Remove leading spaces on lines
  text = text.replace(/[ \t]+\n/g, '\n'); // Remove trailing spaces on lines

  return text.trim();
}

/**
 * One Gmail API message (format=full) → EmailMessage. Bodies come from the MIME layer
 * (src/lib/mail/mime.ts, docs/RENDERING.md §4.1): charset-correct, multipart-correct (the
 * richest alternative, related cid images, inline fragments of mixed), calendar parts and
 * forwarded-message attachments surfaced. Shared by the client, the server and the render lab.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseGmailMessage(msg: any): EmailMessage {
  const headers = msg.payload?.headers || [];
  const content = extractContent(msg.payload);
  const text = content.text || '';
  const html = content.html || '';

  const fromHeader = getHeader(headers, 'From');
  const parsedFrom = parseFrom(fromHeader);
  const from: EmailAddress = { name: parsedFrom.name || undefined, email: parsedFrom.email };

  const toRaw = getHeader(headers, 'To');
  const parsedTo = parseAddressList(toRaw);
  const to: EmailAddress[] = parsedTo.map(p => ({ name: p.name || undefined, email: p.email }));

  const ccRaw = getHeader(headers, 'Cc');
  const parsedCc = ccRaw ? parseAddressList(ccRaw) : [];
  const cc: EmailAddress[] | undefined = parsedCc.length > 0
    ? parsedCc.map(p => ({ name: p.name || undefined, email: p.email }))
    : undefined;

  const bccRaw = getHeader(headers, 'Bcc');
  const parsedBcc = bccRaw ? parseAddressList(bccRaw) : [];
  const bcc: EmailAddress[] | undefined = parsedBcc.length > 0
    ? parsedBcc.map(p => ({ name: p.name || undefined, email: p.email }))
    : undefined;

  // `attachments` keeps its v1 meaning — every part with a file name that Gmail can hand out by
  // attachmentId (forwards re-attach them). Only the cid: parts the HTML actually shows carry
  // `inline: true` (lists, the paperclip and the read plan leave those out, as Gmail does). A part whose
  // Content-Disposition merely says "inline" (Apple Mail sends PDFs and photos that way) is a listed
  // attachment like any other. Parts Gmail inlined without an attachmentId can't be fetched by id, so
  // they are not listed (as in v1).
  const shown = html ? cidRefs(html) : new Set<string>();
  const attachments: Attachment[] = content.attachments
    .filter((a) => !a.id.startsWith('part:'))
    .map((a) => ({
      id: a.id,
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.size,
      ...(a.contentId ? { contentId: a.contentId } : {}),
    }));
  for (const r of content.inline) {
    if (!r.attachmentId || !r.filename || attachments.some((a) => a.id === r.attachmentId)) continue;
    attachments.push({ id: r.attachmentId, filename: r.filename, mimeType: r.mimeType, size: r.size, contentId: r.contentId, ...(shown.has(r.contentId.toLowerCase()) ? { inline: true } : {}) });
  }
  const inlineImages = content.inline
    .filter((r) => r.mimeType.startsWith('image/'))
    .map((r) => ({ contentId: r.contentId, mimeType: r.mimeType, ...(r.attachmentId ? { attachmentId: r.attachmentId } : {}), ...(r.data && r.data.length <= 200_000 ? { data: r.data } : {}), size: r.size }));

  const receivedHeaders = headers
    .filter((h: { name: string; value: string }) => h.name.toLowerCase() === 'received')
    .map((h: { name: string; value: string }) => h.value);

  return {
    id: msg.id,
    threadId: msg.threadId,
    messageId: getHeader(headers, 'Message-ID') || getHeader(headers, 'Message-Id'),
    snippet: decodeHtmlEntities(msg.snippet || ''),
    subject: getHeader(headers, 'Subject'),
    from,
    to,
    cc,
    bcc,
    replyTo: getHeader(headers, 'Reply-To') || undefined,
    date: getHeader(headers, 'Date'),
    body: text || convertHtmlToPlainText(html),
    ...(!text && html ? { bodyFromHtml: true } : {}),
    bodyHtml: html || undefined,
    isRead: !msg.labelIds?.includes('UNREAD'),
    labels: msg.labelIds || [],
    hasAttachments: attachments.some((a) => !a.inline),
    attachments: attachments.length > 0 ? attachments : undefined,
    ...(inlineImages.length ? { inlineImages } : {}),
    ...(content.calendar ? { calendar: content.calendar, calendarMethod: content.calendarMethod } : {}),
    ...(!content.calendar && content.calendarAttachmentId ? { calendarAttachmentId: content.calendarAttachmentId, calendarMethod: content.calendarMethod } : {}),
    ...(content.reaction ? { reaction: content.reaction } : {}),
    inReplyTo: getHeader(headers, 'In-Reply-To') || undefined,
    references: getHeader(headers, 'References') || undefined,
    listUnsubscribe: getHeader(headers, 'List-Unsubscribe') || undefined,
    listUnsubscribePost: getHeader(headers, 'List-Unsubscribe-Post') || undefined,
    tls: wasSentWithTLS(receivedHeaders),
  };
}

