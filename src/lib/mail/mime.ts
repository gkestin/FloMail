/**
 * MIME → message content (docs/RENDERING.md §4.1). Pure and isomorphic: the same code runs in the
 * browser (FloMailApp → fetchThread) and on the server (the agent's mail backend), so the read plan
 * built on either side is identical.
 *
 * Input is Gmail's `format=full` payload tree (already split into parts, transfer-decoded, body
 * bytes base64url). What this adds over the old `extractBody`:
 *  - charset-correct decoding (windows-1252, ISO-8859-x, Shift_JIS … — not just UTF-8), with a
 *    windows-1252 fallback for mislabeled UTF-8;
 *  - real multipart semantics: `alternative` picks the richest child, `related` keeps its root and
 *    turns the rest into cid: resources, `mixed` concatenates inline text parts in order (Apple
 *    Mail interleaves HTML fragments and photos) — an attached .txt or a forwarded message's own
 *    text part can no longer replace the body;
 *  - text/calendar (invites), message/rfc822 (forward-as-attachment), inline vs attached images;
 *  - format=flowed plain text unwrapped (RFC 3676).
 */

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

/** An image (or other resource) the HTML references as cid:… */
export interface InlineResource {
  contentId: string;
  mimeType: string;
  filename?: string;
  attachmentId?: string;
  /** base64 (standard alphabet) when Gmail returned the bytes inline (small parts). */
  data?: string;
  size: number;
}

export interface MimeAttachment {
  /** Gmail attachment id (absent when the bytes came inline). */
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  /** Content-ID without brackets, when the part has one. */
  contentId?: string;
  /** Content-Disposition: inline. Not `Attachment.inline` (a cid: part the HTML shows; see gmail-message.ts). */
  inline?: boolean;
  partId?: string;
  /** The invitation's own text/calendar part: listed only when no .ics file is attached next to it. */
  invitation?: true;
}

export interface MessageContent {
  html?: string;
  text?: string;
  /** The ICS text of a text/calendar part, when its bytes were inline. */
  calendar?: string;
  /** METHOD of the calendar part (REQUEST, CANCEL, REPLY …). */
  calendarMethod?: string;
  /** The calendar part's attachmentId when Gmail did not inline its bytes (Google Calendar invites). */
  calendarAttachmentId?: string;
  /** A Gmail emoji reaction (text/vnd.google.email-reaction+json): the emoji. */
  reaction?: string;
  inline: InlineResource[];
  /** Real attachments: everything a person would call an attachment (not cid images used by the HTML). */
  attachments: MimeAttachment[];
}

// ── bytes ────────────────────────────────────────────────────────────────────

export function base64UrlToBytes(data: string): Uint8Array {
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  const padded = b64 + '==='.slice((b64.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const CHARSET_ALIASES: Record<string, string> = {
  'us-ascii': 'utf-8',
  ascii: 'utf-8',
  'ansi_x3.4-1968': 'utf-8',
  latin1: 'windows-1252',
  'iso-8859-1': 'windows-1252',
  'iso_8859-1': 'windows-1252',
  'x-unknown': 'utf-8',
  unknown: 'utf-8',
  'unicode-1-1-utf-7': 'utf-8',
  utf8: 'utf-8',
  cp1252: 'windows-1252',
  'ks_c_5601-1987': 'euc-kr',
  gb2312: 'gbk',
  'x-sjis': 'shift_jis',
  sjis: 'shift_jis',
};

function decoderFor(charset: string): TextDecoder | null {
  try {
    return new TextDecoder(charset, { fatal: false });
  } catch {
    return null;
  }
}

/**
 * Bytes → string in the declared charset. UTF-8 that does not decode cleanly (mislabeled
 * Latin-1 mail is common) falls back to windows-1252, as browsers and mail clients do.
 */
export function decodeBytes(bytes: Uint8Array, charset?: string): string {
  const declared = (charset || 'utf-8').trim().toLowerCase().replace(/^["']|["']$/g, '');
  let name = CHARSET_ALIASES[declared] ?? declared;
  // A single-byte label on bytes that are valid UTF-8 with multi-byte sequences is UTF-8 mislabeled
  // (Outlook / list servers re-label without re-encoding): reading it as Windows-1252 gives "weâ€™ve".
  if (/^(windows-125\d|iso-8859-\d+|iso_8859-\d+|cp125\d)$/.test(name) && hasUtf8Multibyte(bytes)) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
    } catch {
      /* not UTF-8 after all */
    }
  }
  if (name === 'gbk' && !decoderFor('gbk')) name = 'gb18030';
  if (name === 'utf-8') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
    } catch {
      // Real UTF-8 with a stray or truncated byte (list footers, cut bodies): decode it as UTF-8 with
      // U+FFFD for the bad bytes, as browsers do. Only bytes with no UTF-8 sequences at all are Latin-1.
      if (hasUtf8Multibyte(bytes)) return new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
      return (decoderFor('windows-1252') as TextDecoder).decode(bytes);
    }
  }
  const dec = decoderFor(name) ?? decoderFor('utf-8');
  return (dec as TextDecoder).decode(bytes).replace(/^﻿/, '');
}

function hasUtf8Multibyte(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length - 1; i++) {
    const b = bytes[i];
    if (b >= 0xc2 && b <= 0xf4 && (bytes[i + 1] & 0xc0) === 0x80) return true;
  }
  return false;
}

// ── headers ──────────────────────────────────────────────────────────────────

export function header(part: Pick<GmailPart, 'headers'>, name: string): string {
  const lower = name.toLowerCase();
  return part.headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? '';
}

/** `text/html; charset="x"; name=y` → { value: 'text/html', params: { charset: 'x', name: 'y' } }. */
export function parseHeaderParams(value: string): { value: string; params: Record<string, string> } {
  const [head, ...rest] = splitParams(value);
  const params: Record<string, string> = {};
  for (const p of rest) {
    const eq = p.indexOf('=');
    if (eq < 0) continue;
    const key = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    // RFC 2231 (filename*=utf-8''…) — keep the decoded form under the plain key.
    if (key.endsWith('*')) {
      const m = /^([^']*)'[^']*'(.*)$/.exec(v);
      try {
        params[key.slice(0, -1)] = m ? decodeURIComponent(m[2]) : decodeURIComponent(v);
      } catch {
        params[key.slice(0, -1)] = v;
      }
    } else if (!(key in params)) params[key] = v;
  }
  return { value: (head || '').trim().toLowerCase(), params };
}

function splitParams(value: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '"' && value[i - 1] !== '\\') quoted = !quoted;
    if (c === ';' && !quoted) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

// ── format=flowed (RFC 3676) ─────────────────────────────────────────────────

/** Joins soft-broken lines (ending in a space) of the same quote depth; space-stuffing removed. */
export function unwrapFlowed(text: string, delsp = false): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let buf: string | null = null;
  let bufDepth = -1;
  for (const raw of lines) {
    const m = /^(>+)?/.exec(raw);
    const depth = m && m[1] ? m[1].length : 0;
    let line = raw.slice(depth);
    if (line.startsWith(' ')) line = line.slice(1); // space-stuffing
    const isSig = line === '-- ';
    const soft = !isSig && line.endsWith(' ');
    const content = soft && delsp ? line.slice(0, -1) : line;
    if (buf !== null && depth === bufDepth) buf += content;
    else {
      if (buf !== null) out.push('>'.repeat(bufDepth) + (bufDepth ? ' ' : '') + buf);
      buf = content;
      bufDepth = depth;
    }
    if (!soft) {
      out.push('>'.repeat(bufDepth) + (bufDepth ? ' ' : '') + buf);
      buf = null;
      bufDepth = -1;
    }
  }
  if (buf !== null) out.push('>'.repeat(bufDepth) + (bufDepth ? ' ' : '') + buf);
  return out.join('\n');
}

// ── the walk ─────────────────────────────────────────────────────────────────

interface Walked {
  html: string[];
  text: string[];
  calendar?: { text?: string; method?: string; attachmentId?: string };
  reaction?: string;
  inline: InlineResource[];
  attachments: MimeAttachment[];
}

function contentIdOf(part: GmailPart): string | undefined {
  const raw = header(part, 'Content-ID') || header(part, 'X-Attachment-Id');
  const id = raw.trim().replace(/^<|>$/g, '').trim();
  return id || undefined;
}

function dispositionOf(part: GmailPart): { type: string; filename?: string } {
  const { value, params } = parseHeaderParams(header(part, 'Content-Disposition'));
  return { type: value, filename: params.filename };
}

function partText(part: GmailPart): string | null {
  const data = part.body?.data;
  if (!data) return part.body?.attachmentId ? null : '';
  const { params } = parseHeaderParams(header(part, 'Content-Type') || part.mimeType || '');
  let text = decodeBytes(base64UrlToBytes(data), params.charset);
  if ((part.mimeType || '').toLowerCase() === 'text/plain' && (params.format || '').toLowerCase() === 'flowed') {
    text = unwrapFlowed(text, (params.delsp || '').toLowerCase() === 'yes');
  }
  return text;
}

/** A MIME type as a token pair; anything else (quotes, parentheses, spaces) is not trusted into CSS or URLs. */
export function safeMime(t: string | undefined): string {
  const v = (t || '').trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,128}$/.test(v) ? v : 'application/octet-stream';
}

function attachmentOf(part: GmailPart, fallbackName: string): MimeAttachment {
  const disp = dispositionOf(part);
  const ct = parseHeaderParams(header(part, 'Content-Type') || part.mimeType || '');
  const filename = part.filename || disp.filename || ct.params.name || fallbackName;
  return {
    id: part.body?.attachmentId || `part:${part.partId ?? filename}`,
    filename,
    mimeType: safeMime(part.mimeType || ct.value),
    size: part.body?.size ?? 0,
    contentId: contentIdOf(part),
    inline: disp.type === 'inline' || undefined,
    partId: part.partId,
  };
}

function isAttachmentPart(part: GmailPart): boolean {
  const disp = dispositionOf(part);
  return disp.type === 'attachment' || !!part.filename;
}

function empty(): Walked {
  return { html: [], text: [], inline: [], attachments: [] };
}

function merge(into: Walked, from: Walked): void {
  into.html.push(...from.html);
  into.text.push(...from.text);
  into.inline.push(...from.inline);
  into.attachments.push(...from.attachments);
  if (from.calendar && !into.calendar) into.calendar = from.calendar;
  if (from.reaction && !into.reaction) into.reaction = from.reaction;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function walk(part: GmailPart, depth: number): Walked {
  const w = empty();
  if (depth > 12) return w;
  const type = (part.mimeType || 'text/plain').toLowerCase();

  if (type === 'multipart/alternative') {
    const kids = (part.parts || []).map((p) => walk(p, depth + 1));
    // The richest alternative is the last one with HTML; plain text comes from the last with text.
    const withHtml = [...kids].reverse().find((k) => k.html.some((h) => h.trim()));
    const withText = [...kids].reverse().find((k) => k.text.some((t) => t.trim()));
    if (withHtml) {
      w.html.push(...withHtml.html);
      w.inline.push(...withHtml.inline);
    }
    if (withText) w.text.push(...withText.text);
    for (const k of kids) {
      if (k.calendar && !w.calendar) w.calendar = k.calendar;
      if (k.reaction && !w.reaction) w.reaction = k.reaction;
      if (k !== withHtml) w.inline.push(...k.inline.filter((i) => !w.inline.some((x) => x.contentId === i.contentId)));
      w.attachments.push(...k.attachments);
    }
    return w;
  }

  if (type === 'multipart/related') {
    const kids = part.parts || [];
    const { params } = parseHeaderParams(header(part, 'Content-Type'));
    const start = params.start?.replace(/^<|>$/g, '');
    const rootIndex = Math.max(0, start ? kids.findIndex((k) => contentIdOf(k) === start) : 0);
    kids.forEach((k, i) => {
      if (i === rootIndex) return merge(w, walk(k, depth + 1));
      const cid = contentIdOf(k);
      const kt = (k.mimeType || '').toLowerCase();
      if (cid && !kt.startsWith('multipart/')) {
        w.inline.push({ contentId: cid, mimeType: safeMime(kt), filename: k.filename || undefined, attachmentId: k.body?.attachmentId, data: k.body?.data ? bytesToBase64(base64UrlToBytes(k.body.data)) : undefined, size: k.body?.size ?? 0 });
        // A related image is also an attachment in Gmail's list only if it has a filename AND is not used by the HTML
        // (decided in extractContent, once the HTML is known).
        w.attachments.push(attachmentOf(k, `image-${i}`));
      } else merge(w, walk(k, depth + 1));
    });
    return w;
  }

  if (type.startsWith('multipart/')) {
    // mixed / signed / report / digest …: inline text parts in order; inline images between HTML
    // fragments are shown where they occur (Apple Mail); everything else is an attachment.
    const kids = part.parts || [];
    let sawHtml = false;
    kids.forEach((k, i) => {
      const kt = (k.mimeType || '').toLowerCase();
      if (kt === 'application/pgp-signature' || kt === 'application/pkcs7-signature' || kt === 'application/x-pkcs7-signature') return;
      if (kt.startsWith('image/') && sawHtml && dispositionOf(k).type !== 'attachment' && i > 0) {
        const cid = contentIdOf(k) || `fm-part-${k.partId ?? i}`;
        w.inline.push({ contentId: cid, mimeType: safeMime(kt), filename: k.filename || undefined, attachmentId: k.body?.attachmentId, data: k.body?.data ? bytesToBase64(base64UrlToBytes(k.body.data)) : undefined, size: k.body?.size ?? 0 });
        w.html.push(`<div><img src="cid:${escapeHtml(cid)}" alt="${escapeHtml(k.filename || '')}"></div>`);
        w.attachments.push({ ...attachmentOf(k, `image-${i}`), contentId: cid });
        return;
      }
      const sub = walk(k, depth + 1);
      // A text part after the HTML body (a mailing list's footer, which Mailman adds as its own part; a
      // note a gateway appended) is shown after it, as Gmail does — as plain text, line breaks kept.
      if (sawHtml && !sub.html.length && sub.text.some((t) => t.trim())) {
        for (const t of sub.text) if (t.trim()) w.html.push(`<div style="white-space:pre-wrap">${escapeHtml(t.replace(/\r\n?/g, '\n').trim())}</div>`);
      }
      if (sub.html.length) sawHtml = true;
      merge(w, sub);
    });
    return w;
  }

  if (type === 'message/rfc822' || type === 'message/global') {
    w.attachments.push(attachmentOf(part, 'Forwarded message.eml'));
    return w;
  }

  if (type === 'text/vnd.google.email-reaction+json') {
    // {"version":1,"emoji":"👍"} — Gmail's own reactions; other clients get the text/html alternatives.
    try {
      const emoji = JSON.parse(partText(part) || '{}')?.emoji;
      if (typeof emoji === 'string' && emoji.length <= 16) w.reaction = emoji;
    } catch {
      /* not a reaction we understand: ignore the machine part */
    }
    return w;
  }

  if (type === 'text/calendar' || type === 'application/ics') {
    const { params } = parseHeaderParams(header(part, 'Content-Type') || type);
    const text = partText(part);
    // an ICS Gmail didn't inline is fetched later by attachmentId — only if it is a sane size (an invite is a few KB)
    const fetchable = text === null && (part.body?.size ?? 0) <= 256_000 ? part.body?.attachmentId : undefined;
    w.calendar = { text: text ?? undefined, method: params.method?.toUpperCase(), attachmentId: fetchable };
    // Gmail lists invite.ics once: Google sends the invitation part (named invite.ics too) AND the same file
    // attached; Outlook sends only the invitation part — then that is the one listed
    if (dispositionOf(part).type === 'attachment' || type === 'application/ics') w.attachments.push(attachmentOf(part, 'invite.ics'));
    else if (part.filename || part.body?.attachmentId) w.attachments.push({ ...attachmentOf(part, 'invite.ics'), invitation: true });
    return w;
  }

  if (isAttachmentPart(part) || (!type.startsWith('text/') && type !== 'text/plain')) {
    if (part.body?.attachmentId || part.body?.data || part.filename) w.attachments.push(attachmentOf(part, `attachment-${part.partId ?? depth}`));
    return w;
  }

  const text = partText(part);
  if (text === null) {
    // A text part whose bytes Gmail did not inline (very large bodies): surface as an attachment.
    w.attachments.push(attachmentOf(part, type === 'text/html' ? 'message.html' : 'message.txt'));
    return w;
  }
  if (type === 'text/html') w.html.push(text);
  else if (type === 'text/plain' || type === 'text/enriched' || type === 'text/markdown') w.text.push(text);
  // An unnamed text part of another type is an alternative for some other app (text/x-amp-html,
  // text/watch-html), not something a person attached.
  return w;
}

/** cid: references in an HTML body (lower-cased, URL-decoded). */
export function cidRefs(html: string): Set<string> {
  const out = new Set<string>();
  for (const m of html.matchAll(/cid:([^"'\s)>]+)/gi)) {
    let id = m[1];
    try {
      id = decodeURIComponent(id);
    } catch {
      /* keep */
    }
    out.add(id.toLowerCase());
  }
  return out;
}

/** Everything the renderers need from one message's payload. */
export function extractContent(payload: GmailPart | undefined | null): MessageContent {
  if (!payload) return { inline: [], attachments: [] };
  const w = walk(payload, 0);
  const html = w.html.length ? w.html.join('\n') : undefined;
  const text = w.text.length ? w.text.join('\n\n') : undefined;
  const refs = html ? cidRefs(html) : new Set<string>();
  // Inline resources used by the HTML are not attachments; unused ones (or ones with a real filename that
  // the HTML never shows) stay in the attachment list, like Gmail.
  const used = (cid?: string): boolean => !!cid && refs.has(cid.toLowerCase());
  const attachments: MimeAttachment[] = [];
  const seen = new Set<string>();
  const icsAttached = w.attachments.some((a) => !a.invitation && (/\.ics$/i.test(a.filename) || /^(?:text\/calendar|application\/ics)$/i.test(a.mimeType)));
  let invitationListed = false;
  for (const a0 of w.attachments) {
    // one invitation file: the attached one when there is one, else the first calendar part
    if (a0.invitation && (icsAttached || invitationListed)) continue;
    if (a0.invitation) invitationListed = true;
    const { invitation: _inv, ...a } = a0;
    void _inv;
    if (used(a.contentId)) continue;
    // Gmail emoji reactions carry a machine part; it is not something a person attached.
    if (/^(application|text)\/(vnd\.google\.email-reaction\+json|pgp-keys|ms-tnef)$/i.test(a.mimeType) || /^winmail\.dat$/i.test(a.filename)) continue;
    if (a.mimeType.startsWith('image/') && a.contentId && !a.filename.includes('.') && !html) continue;
    const key = `${a.id}|${a.filename}`;
    if (seen.has(key)) continue;
    seen.add(key);
    attachments.push(a);
  }
  const inline: InlineResource[] = [];
  const seenCid = new Set<string>();
  for (const r of w.inline) {
    const k = r.contentId.toLowerCase();
    if (seenCid.has(k)) continue;
    seenCid.add(k);
    inline.push(r);
  }
  return { html, text, calendar: w.calendar?.text || undefined, calendarMethod: w.calendar?.method, ...(w.calendar && !w.calendar.text && w.calendar.attachmentId ? { calendarAttachmentId: w.calendar.attachmentId } : {}), ...(w.reaction ? { reaction: w.reaction } : {}), inline, attachments };
}
