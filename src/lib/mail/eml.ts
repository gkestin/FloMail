/**
 * Raw RFC 822 (.eml) → a Gmail `format=full`-shaped message (docs/RENDERING.md §9). For the render
 * lab and the fixtures only: production reads Gmail's own payload, and converting raw mail into the
 * same shape means the lab and the tests exercise exactly the production path (mime.ts).
 *
 * Like Gmail: headers are unfolded and RFC 2047-decoded; bodies are transfer-decoded and given as
 * base64url `body.data` (attachments also get a synthetic `attachmentId` so the UI treats them as
 * Gmail does). Pure, isomorphic.
 */
import { bytesToBase64, decodeBytes, parseHeaderParams, type GmailHeader, type GmailPart } from './mime';

export interface GmailLikeMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  internalDate?: string;
  payload: GmailPart;
  sizeEstimate: number;
}

function latin1Bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** RFC 2047 encoded-words (=?charset?B|Q?…?=), adjacent ones joined. */
export function decodeEncodedWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[bqBQ]\?[^?]*\?=)\s+(?==\?[^?]+\?[bqBQ]\?[^?]*\?=)/g, '$1')
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bqBQ])\?([^?]*)\?=/g, (_, charset: string, enc: string, text: string) => {
      let bytes: Uint8Array;
      if (enc.toUpperCase() === 'B') {
        try {
          bytes = latin1Bytes(atob(text.replace(/[^A-Za-z0-9+/=]/g, '')));
        } catch {
          return text;
        }
      } else {
        bytes = latin1Bytes(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))));
      }
      return decodeBytes(bytes, charset);
    });
}

function parseHeaders(block: string): GmailHeader[] {
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  const out: GmailHeader[] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const name = line.slice(0, i).trim();
    const raw = line.slice(i + 1).trim();
    // Raw 8-bit header bytes are UTF-8 in practice (the string is latin1 here).
    let value = raw;
    if (/[\x80-\xff]/.test(raw)) value = decodeBytes(latin1Bytes(raw), 'utf-8');
    out.push({ name, value: decodeEncodedWords(value) });
  }
  return out;
}

function headerOf(headers: GmailHeader[], name: string): string {
  const l = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === l)?.value ?? '';
}

function decodeQuotedPrintable(s: string): Uint8Array {
  const text = s.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      out.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(text.charCodeAt(i) & 0xff);
  }
  return Uint8Array.from(out);
}

function decodeTransfer(body: string, encoding: string): Uint8Array {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') {
    try {
      return latin1Bytes(atob(body.replace(/[^A-Za-z0-9+/=]/g, '')));
    } catch {
      return latin1Bytes(body);
    }
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  return latin1Bytes(body.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
}

/** Splits "headers\r\n\r\nbody" (the raw string is latin1: one char per byte). */
function splitEntity(raw: string): { headers: GmailHeader[]; body: string } {
  const m = /\r?\n\r?\n/.exec(raw);
  if (!m) return { headers: parseHeaders(raw), body: '' };
  return { headers: parseHeaders(raw.slice(0, m.index)), body: raw.slice(m.index + m[0].length) };
}

let attSeq = 0;

function parsePart(raw: string, partId: string, depth: number): GmailPart {
  const { headers, body } = splitEntity(raw);
  const ct = parseHeaderParams(headerOf(headers, 'Content-Type') || 'text/plain; charset=us-ascii');
  const mimeType = ct.value || 'text/plain';
  const disp = parseHeaderParams(headerOf(headers, 'Content-Disposition'));
  const filename = disp.params.filename || ct.params.name || '';
  const part: GmailPart = { partId, mimeType, filename, headers };
  if (mimeType.startsWith('multipart/') && ct.params.boundary && depth < 12) {
    const boundary = `--${ct.params.boundary}`;
    const pieces = body.split(new RegExp(`\\r?\\n?${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*\\r?\\n?`));
    const kids = pieces.slice(1).filter((p, i, arr) => i < arr.length - 1 || p.trim().length > 0);
    part.parts = kids.filter((k) => k.trim().length > 0).map((k, i) => parsePart(k, partId ? `${partId}.${i}` : String(i), depth + 1));
    part.body = { size: 0 };
    return part;
  }
  if (mimeType === 'message/rfc822') {
    const bytes = decodeTransfer(body, headerOf(headers, 'Content-Transfer-Encoding'));
    part.body = { attachmentId: `att-${++attSeq}`, size: bytes.length, data: toBase64Url(bytes) };
    if (!filename) part.filename = 'Forwarded message.eml';
    return part;
  }
  const bytes = decodeTransfer(body, headerOf(headers, 'Content-Transfer-Encoding'));
  part.body = { size: bytes.length, data: toBase64Url(bytes) };
  if (filename || disp.value === 'attachment') part.body.attachmentId = `att-${++attSeq}`;
  return part;
}

/** Raw message bytes (or a latin1 string of them) → a Gmail-shaped message. */
export function emlToGmailMessage(raw: string | Uint8Array, id = 'eml', labelIds: string[] = ['INBOX']): GmailLikeMessage {
  let s: string;
  if (typeof raw === 'string') s = raw;
  else {
    s = '';
    for (let i = 0; i < raw.length; i += 0x8000) s += String.fromCharCode(...raw.subarray(i, i + 0x8000));
  }
  // An mbox "From " line or a leading BOM is not a header.
  s = s.replace(/^﻿/, '').replace(/^From [^\r\n]*\r?\n/, '');
  const payload = parsePart(s, '', 0);
  return { id, threadId: id, labelIds, snippet: '', payload, sizeEstimate: s.length };
}

/** "a@b.c" / "Name <a@b.c>" / '"Last, First" <a@b.c>' → { name, email }. */
export function parseAddress(value: string): { name?: string; email: string } {
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/.exec(value);
  if (m) return { name: m[1]?.trim() || undefined, email: m[2].trim() };
  return { email: value.trim() };
}

/** Splits an address list on commas outside quotes / angle brackets. */
export function parseAddressList(value: string): { name?: string; email: string }[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  let a = 0;
  for (const c of value) {
    if (c === '"') q = !q;
    if (!q && c === '<') a++;
    if (!q && c === '>') a--;
    if (c === ',' && !q && a <= 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean).map(parseAddress);
}

export { headerOf, decodeBytes };
