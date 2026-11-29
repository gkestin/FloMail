'use client';

/**
 * The reader rendering of a read plan's blocks (docs/RENDERING.md §7.7) — what the voice card's body
 * and the reading view show: exactly the sentences that are heard, each a span the audio clock can
 * light, laid out by kind: headings, list items (• or 1.), tables (the spoken summary line, then the
 * table with one highlight target per spoken row), images (the picture, capped, + its alt line), the
 * pictures an "N images." line counts (thumbnails), notes (forward / invitation / button lines, muted),
 * attachments. Text blocks are <p data-block data-kind> so the reading view's highlight CSS applies.
 * URLs inside sentences show as a host chip ("conf.example ↗") — display only: the sentence in the plan,
 * and its span, are unchanged. The host is linkInfo's (a redirect is unwrapped only for known wrappers);
 * when linkInfo calls the link suspicious the chip is amber and a click goes through the link check.
 * Display only, the plan untouched: an invitation's spoken note shows as a compact invitation card (its
 * sentences stay in the DOM, unseen, for the highlight and screen readers), and a one-time code — a short
 * bold block of capitals / digits, or a 4–8 digit code after "code" in a sentence — is shown large with Copy.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import type { EmailMessage } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import { getAttachment } from '@/lib/gmail';
import { isImagesLine, type ReadBlock } from '@/lib/agent/read-plan';
import { analyzeMessage } from '@/lib/mail/analyze';
import { parseCalendar } from '@/lib/mail/calendar';
import { linkInfo, registrableDomain } from '@/lib/mail/links';
import { BASE64, SAFE_IMAGE_TYPE, base64ToBlob } from '@/lib/mail/bytes';
import { URL_IN_TEXT } from '@/lib/mail/patterns';
import type { MailBlock } from '@/lib/mail/types';
import { openExternal } from '@/lib/native';
import { imageProxyUrl, labDirectImages, labImageUrl, useImageTicket } from './image-ticket';
import { LinkCheck, type LinkCheckState } from './EmailFrame';
import { CalendarSummary } from './CalendarCard';

export type LoadAttachment = (messageId: string, attachmentId: string) => Promise<string | null>;
/**
 * What cid: images and image attachments load from — and, when the caller has the whole message, its
 * invitation (the compact card) and its bold one-time code (shown large, with Copy).
 */
export type PictureMessage = Pick<EmailMessage, 'id' | 'inlineImages' | 'attachments'> & Partial<Pick<EmailMessage, 'body' | 'bodyHtml' | 'subject' | 'from' | 'listUnsubscribe' | 'reaction' | 'calendar' | 'calendarMethod'>>;

export interface ReaderBlocksProps {
  blocks: ReadBlock[];
  /** data-block value of block `bi` (ReadingView: "m.b"; the card: its paragraph index). */
  blockKey: (bi: number) => string;
  /** data-s value of sentence `si` of block `bi`. */
  sentenceKey: (bi: number, si: number) => string;
  sentenceClass?: string;
  /** The reading view's paragraph progress bar. */
  progressClass?: string;
  /** Use data-para (the card) instead of data-block. */
  attr?: 'data-block' | 'data-para';
  /** Images straight from senders (render lab). */
  directImages?: boolean;
  /** After each block (asides in the reading view). */
  after?: (bi: number) => ReactNode;
  /** The message these blocks are of: its cid: images and image attachments load with the user's Gmail token. */
  message?: PictureMessage;
  /** The pictures the "N images." line counts (messageView().pictures), shown under that line. */
  pictures?: string[];
  /** The card: pictures as ≈120 px thumbnails (the reading view caps them at 40% of the viewport height). */
  compact?: boolean;
}

/** Pictures shown under an "N images." line (the line says how many there are). */
const MAX_PICTURES = 8;
/** cid: / attachment pictures above this size are left to the original. */
const MAX_PICTURE_BYTES = 15 * 1024 * 1024;

/** Loads an attachment's bytes (base64) with the signed-in user's Gmail token; null when signed out. */
export function useAttachmentLoader(): LoadAttachment {
  const { getAccessToken } = useAuth();
  return useCallback(
    async (messageId: string, attachmentId: string): Promise<string | null> => {
      const token = await getAccessToken();
      return token ? getAttachment(token, messageId, attachmentId) : null;
    },
    [getAccessToken],
  );
}

interface PicturePart {
  attachmentId?: string;
  data?: string;
  mime: string;
  size: number;
}

/**
 * A picture no bigger than the sender laid it out (a 2×-resolution badge at its design size), as caps
 * only — the box keeps the picture's own ratio (no letterboxing) under the card's and the view's limits.
 */
function designSize(b: { width?: number; height?: number }, compact?: boolean): CSSProperties | undefined {
  const cap = compact ? '120px' : '40vh';
  if (b.width) return { maxWidth: `min(100%, ${b.width}px)` };
  if (b.height) return { maxHeight: `min(${cap}, ${b.height}px)` };
  return undefined;
}

/** The message part behind `cid:<id>` / `att:<attachmentId>` (only image parts). */
function partOf(message: PictureMessage | undefined, ref: string): PicturePart | null {
  if (!message) return null;
  let part: PicturePart | null = null;
  if (/^cid:/i.test(ref)) {
    const cid = ref.slice(4).toLowerCase();
    const inline = (message.inlineImages || []).find((i) => i.contentId.toLowerCase() === cid);
    const att = inline ? null : (message.attachments || []).find((a) => (a.contentId || '').toLowerCase() === cid);
    if (inline) part = { attachmentId: inline.attachmentId, data: inline.data, mime: inline.mimeType, size: inline.size };
    else if (att) part = { attachmentId: att.id, mime: att.mimeType, size: att.size };
  } else if (/^att:/.test(ref)) {
    const att = (message.attachments || []).find((a) => a.id === ref.slice(4));
    if (att) part = { attachmentId: att.id, mime: att.mimeType, size: att.size };
  }
  return part && SAFE_IMAGE_TYPE.test(part.mime) && (part.size || 0) <= MAX_PICTURE_BYTES ? part : null;
}

/** A part Gmail returned with its bytes, as a data: URL — only a plain image type and clean base64. */
function inlineDataUrl(part: PicturePart | null): string | null {
  return part?.data && BASE64.test(part.data) ? `data:${part.mime};base64,${part.data}` : null;
}

/**
 * URLs for picture refs (https: · cid: · att:): remote ones through the image proxy (or straight, in the
 * lab), cid: parts Gmail inlined as data: URLs, the rest fetched once as attachments into blob: URLs that
 * are revoked on unmount (as EmailFrame does). Null until a picture can be shown.
 */
function usePictureUrls(refs: string[], message: PictureMessage | undefined, directImages: boolean): (ref: string) => string | null {
  const ticket = useImageTicket(!directImages && refs.some((r) => /^https?:/i.test(r)));
  const load = useAttachmentLoader();
  const [blobs, setBlobs] = useState<Record<string, string>>({});
  const cache = useRef(new Map<string, Promise<string | null>>());
  const made = useRef<string[]>([]);
  const fetchKey = (message && refs.filter((r) => { const p = partOf(message, r); return !!p?.attachmentId && !inlineDataUrl(p); }).join('\n')) || '';
  useEffect(() => {
    if (!message || !fetchKey) return;
    let alive = true;
    for (const ref of fetchKey.split('\n')) {
      const part = partOf(message, ref);
      if (!part?.attachmentId) continue;
      const key = `${message.id}\u0000${part.attachmentId}`;
      let pending = cache.current.get(key);
      if (!pending) {
        const mime = part.mime;
        pending = load(message.id, part.attachmentId)
          .then((b64) => {
            if (!b64) throw new Error('no data');
            const url = URL.createObjectURL(base64ToBlob(b64, mime));
            made.current.push(url);
            return url;
          })
          .catch(() => {
            cache.current.delete(key); // a later render may try again
            return null;
          });
        cache.current.set(key, pending);
      }
      void pending.then((url) => {
        if (alive && url) setBlobs((b) => (b[key] === url ? b : { ...b, [key]: url }));
      });
    }
    return () => {
      alive = false;
    };
  }, [message, fetchKey, load]);
  useEffect(() => {
    const cached = cache.current;
    const urls = made.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.length = 0;
      cached.clear();
    };
  }, []);
  return (ref: string): string | null => {
    if (/^https?:/i.test(ref)) return directImages ? labImageUrl(ref) : ticket ? imageProxyUrl(ref, ticket) : null;
    const part = partOf(message, ref);
    if (!part || !message) return null;
    return inlineDataUrl(part) ?? (part.attachmentId ? blobs[`${message.id}\u0000${part.attachmentId}`] ?? null : null);
  };
}

// ── URLs inside sentences: a host chip ─────────────────────────────────────────

interface Chip {
  href: string;
  host: string;
  title: string;
  /** Set when the link is suspicious (linkInfo): the click asks first. */
  check: LinkCheckState | null;
}

function linkChip(raw: string): Chip | null {
  const bare = raw.replace(/^<|>$/g, '');
  const href = /^www\./i.test(bare) ? `https://${bare}` : bare;
  try {
    const u = new URL(href);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  const info = linkInfo(bare, href);
  if (!info.realHost) return null;
  // an address (1.2.3.4, [::1]) is shown whole — it has no registrable domain
  const host = /^[\d.]+$|:/.test(info.realHost) ? info.realHost : registrableDomain(info.realHost) || info.realHost;
  const check = info.suspicious ? { href, host: info.realHost, shown: bare.slice(0, 80), display: info.display.slice(0, 300) } : null;
  return { href, host, title: info.display, check };
}

const AMBER_CHIP = { color: '#fbbf24', borderColor: 'rgba(245,158,11,.6)' } as const;

/** One URL as a "host ↗" chip; a suspicious one is amber and opens through the link check (as in the frame). */
function LinkChip({ chip, label }: { chip: Chip; label?: string }) {
  const [checking, setChecking] = useState(false);
  const anchor = useRef<HTMLAnchorElement>(null);
  const close = useCallback(() => setChecking(false), []);
  const refocus = useCallback(() => anchor.current?.focus({ preventScroll: true }), []);
  const open = (e: MouseEvent<HTMLAnchorElement>): void => {
    e.preventDefault();
    e.stopPropagation(); // the card's body tap opens the reading view
    if (chip.check) setChecking(true);
    else void openExternal(chip.href);
  };
  return (
    <>
      <a
        ref={anchor}
        className="fm-rlink"
        href={chip.href}
        target="_blank"
        rel="noopener noreferrer"
        title={chip.check ? `Check this link: it goes to ${chip.check.host}` : chip.title}
        data-suspicious={chip.check ? '1' : undefined}
        style={chip.check ? AMBER_CHIP : undefined}
        onClick={open}
        // a middle click would open a suspicious link's tab straight away: same check
        onAuxClick={(e) => {
          if (e.button === 1 && chip.check) open(e);
        }}
      >
        {label ?? chip.host}
        <span aria-hidden="true"> ↗</span>
      </a>
      {checking && chip.check && (
        <LinkCheck
          check={chip.check}
          onCancel={close}
          returnFocus={refocus}
          onOpen={() => {
            setChecking(false);
            void openExternal(chip.href);
          }}
        />
      )}
    </>
  );
}

/** A sentence for the eye: URLs become "host ↗" chips (the voice says "a link to host"). */
export function SentenceText({ text }: { text: string }): ReactNode {
  if (!/https?:\/\/|www\./i.test(text)) return text;
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const chip = linkChip(m[0]);
    if (!chip || m.index === undefined) continue;
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push(<LinkChip key={m.index} chip={chip} />);
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/** A designed email's button ("Button: Shop new arrivals." when heard): its label as a link chip, to where it goes. */
function ButtonChip({ href, text }: { href: string; text: string }) {
  const chip = linkChip(href);
  const label = text.replace(/^Button: /, '').replace(/\.$/, '');
  return chip ? <LinkChip chip={chip} label={label} /> : <>{text}</>;
}

function Sentences({ b, bi, only, sentenceKey, sentenceClass }: { b: ReadBlock; bi: number; only?: number[]; sentenceKey: ReaderBlocksProps['sentenceKey']; sentenceClass?: string }) {
  const shown = only ?? b.sentences.map((_, si) => si);
  return (
    <>
      {shown.map((si, i) => (
        <span key={si}>
          <span className={sentenceClass} data-s={sentenceKey(bi, si)}>
            {si === 0 && b.href ? <ButtonChip href={b.href} text={b.sentences[0]} /> : <SentenceText text={b.sentences[si]} />}
          </span>
          {i < shown.length - 1 ? ' ' : ''}
        </span>
      ))}
    </>
  );
}

// ── one-time codes ─────────────────────────────────────────────────────────────

/** A code token: 4–10 capitals / digits, or two groups ("482917", "G-482917", "AB12 CD34"). */
const CODE_TOKEN = /^(?=[A-Z0-9 -]{4,13}$)[A-Z0-9]{1,10}(?:[ -][A-Z0-9]{2,8})?$/;
const CODE_CONTEXT = /\b(code|passcode|pin|otp|one-time|verification|verify)\b/i;
const NOT_A_CODE = /\b(zip|postal|post|area|country|source|qr|bar|dress|error|status|sort|swift|routing|tax)\s+code\b/i;
/** "… your code is 482917", "code: 123-456" → the code (4–8 digits, one group break at most). */
const CODE_IN_SENTENCE = /\bcode\b[^.!?\d]{0,30}?\b(\d{4,8}|\d{3,4}[- ]\d{3,4})\b/i;
const codeText = (s: string): string => s.trim().replace(/\.$/, '');
/** A code compared by its letters and digits ("482 917" = "482917"; "G-482917" covers "482917"). */
const codeKey = (s: string): string => s.replace(/[^A-Z0-9]/gi, '').toUpperCase();

/**
 * The email's bold one-time codes: a short strong block (body / forward) that is a code token with a
 * digit (not a year) — or, letters only, right after a block that talks about a code.
 */
function strongCodes(blocks: MailBlock[]): Set<string> {
  const out = new Set<string>();
  let prev = '';
  for (const b of blocks) {
    if (b.zone !== 'body' && b.zone !== 'forward') continue;
    if (b.kind !== 'paragraph' && b.kind !== 'heading') continue;
    const t = codeText(b.text);
    if (b.strong && CODE_TOKEN.test(t)) {
      const digits = /\d/.test(t);
      if ((digits && !/^(19|20)\d\d$/.test(t)) || (!digits && CODE_CONTEXT.test(prev))) out.add(t);
    }
    prev = b.text;
  }
  return out;
}

/** The 4–8 digit codes said after "code" in a block's sentences (not a zip / area / country code). */
function sentenceCodes(sentences: string[]): string[] {
  const out: string[] = [];
  for (const s of sentences) {
    if (NOT_A_CODE.test(s)) continue;
    const m = CODE_IN_SENTENCE.exec(s);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** Copy a code (no data-primary: never the emphasized control). Its tap stays here (the card's body tap reads). */
function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="fm-rcopy"
      data-testid="fm-copy-code"
      aria-label={copied ? 'Copied' : 'Copy code'}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(code.replace(/\s+/g, '')).then(
          () => setCopied(true),
          () => undefined,
        );
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

// ── tables ─────────────────────────────────────────────────────────────────────

const alnum = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Which sentences of a table block are spoken from which row (speak.ts reads small tables row by row:
 * "Label: value." or "a, b, c."). Matched by their letters and digits only, in order, so the format of
 * a row line may change without breaking this. `summary` = the sentences before the first row ("A table,
 * 5 rows by 3 columns: …"), shown as text; `rowOf[r]` = the sentence row r carries. Null when the
 * sentences do not map onto rows one to one (the block is then shown as text + the table).
 */
export function tableSentenceRows(sentences: string[], rows: string[][], header?: boolean): { summary: number[]; rowOf: (number | null)[] } | null {
  const keys = rows.map((r) => alnum(r.join(' ')));
  const rowOf: (number | null)[] = rows.map(() => null);
  const summary: number[] = [];
  let next = header ? 1 : 0;
  let matched = false;
  for (let si = 0; si < sentences.length; si++) {
    const k = alnum(sentences[si]);
    let found = -1;
    if (k) for (let ri = next; ri < rows.length && found < 0; ri++) if (keys[ri] === k) found = ri;
    if (found >= 0) {
      rowOf[found] = si;
      next = found + 1;
      matched = true;
    } else if (matched) return null;
    else summary.push(si);
  }
  return matched ? { summary, rowOf } : null;
}

const NUMERIC = (c: string): boolean => /\d/.test(c) && !/\p{L}{2,}/u.test(c);

/** The spoken shape of a table ("A table, 6 rows by 3 columns: Item, Qty, Price."): heard, never shown as text. */
const TABLE_SHAPE = /^A table, \d+ rows? by \d+ columns?\b/;

function ReaderTable({ b, bi, rowOf, shape, sentenceKey, sentenceClass }: { b: ReadBlock; bi: number; rowOf: (number | null)[] | null; shape?: number; sentenceKey: ReaderBlocksProps['sentenceKey']; sentenceClass?: string }) {
  const rows = b.rows || [];
  const width = Math.max(1, ...rows.map((r) => r.length));
  // Amount columns are right-aligned; a short row (a "Subtotal" / "Total" line, whose label spanned
  // columns in the email) lines its last cells up under the last columns: the label spans the rest.
  const body = rows.filter((r, ri) => !(ri === 0 && b.header) && r.length === width);
  const numericCol = Array.from({ length: width }, (_, ci) => {
    const cells = body.map((r) => r[ci]).filter((c) => c && c.trim());
    return cells.length > 0 && cells.every(NUMERIC);
  });
  return (
    // When its rows carry the spoken sentences the table is the text (screen readers read it); else the
    // sentences are all in the line above and the table only repeats them. Its spoken shape is not shown as
    // a line: it lights the header row while heard (the whole table when there is no header).
    <div
      className={['fm-rtable', shape !== undefined && !b.header && sentenceClass ? sentenceClass : ''].filter(Boolean).join(' ')}
      aria-hidden={rowOf || shape !== undefined ? undefined : 'true'}
      data-s={shape !== undefined && !b.header ? sentenceKey(bi, shape) : undefined}
    >
      <div className="fm-rtable-x">
        <table>
          <tbody>
            {rows.map((r, ri) => {
              const si = ri === 0 && b.header && shape !== undefined ? shape : (rowOf?.[ri] ?? null);
              const exact = b.spans?.[ri];
              const span = width - r.length + 1;
              let at = 0;
              return (
                <tr key={ri} className={[ri === 0 && b.header ? 'fm-rth' : '', si !== null && sentenceClass ? sentenceClass : ''].filter(Boolean).join(' ') || undefined} data-s={si !== null ? sentenceKey(bi, si) : undefined}>
                  {r.map((c, ci) => {
                    // the email's own colspans when we have them; else the label spans the leading columns
                    const cs = exact ? (exact[ci] ?? 1) : ci === 0 ? span : 1;
                    const col = exact ? at + cs - 1 : ci === 0 ? 0 : ci + span - 1;
                    at += cs;
                    return (
                      <td key={ci} colSpan={cs > 1 ? cs : undefined} className={numericCol[col] && ci > 0 ? 'fm-rnum' : undefined}>
                        <SentenceText text={c} />
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ReaderBlocks({ blocks, blockKey, sentenceKey, sentenceClass, progressClass, attr = 'data-block', directImages: direct, after, message, pictures, compact }: ReaderBlocksProps) {
  const directImages = direct ?? labDirectImages();
  let imagesAt = -1;
  for (let bi = 0; pictures?.length && bi < blocks.length; bi++) if (blocks[bi].kind === 'attachment' && isImagesLine(blocks[bi].sentences[0])) imagesAt = bi;
  const shownPictures = imagesAt >= 0 ? (pictures || []).slice(0, MAX_PICTURES) : [];
  const refs = [...blocks.filter((b) => b.kind === 'image' && b.src).map((b) => b.src as string), ...shownPictures];
  const urlOf = usePictureUrls(refs, message, directImages);
  // The invitation (its spoken note shows as the compact card) and the bold codes, from the same analysis as
  // the plan (memoized in analyzeMessage; only when the caller handed over the whole message).
  const calendar = message?.calendar;
  const calendarMethod = message?.calendarMethod;
  const event = useMemo(() => (calendar ? parseCalendar(calendar, calendarMethod) : null), [calendar, calendarMethod]);
  const codes = useMemo(() => (message && typeof message.body === 'string' ? strongCodes(analyzeMessage({ ...message, body: message.body, bodyHtml: message.bodyHtml }).blocks) : new Set<string>()), [message]);
  const noteAt = event && event.method !== 'REPLY' ? blocks.findIndex((b) => b.kind === 'note' && /^(Invitation|Updated invitation|Canceled):/.test(b.sentences[0] || '')) : -1;
  const shownCodes = new Set<string>();
  return (
    <>
      {blocks.map((b, bi) => {
        const props = {
          [attr]: blockKey(bi),
          'data-kind': b.kind,
          dir: b.rtl ? 'rtl' : undefined,
          'data-button': b.kind === 'note' && b.href ? '1' : undefined,
          'data-warn': b.kind === 'note' && /^Careful: /.test(b.sentences[0] || '') ? '1' : undefined,
          // a picture shown: its "Image: …" line is heard, not shown (it outlines the picture while heard); shown again if the picture fails
          'data-pic': b.kind === 'image' && b.src && urlOf(b.src) ? '1' : undefined,
        } as Record<string, string | undefined>;
        const prog = progressClass ? <i className={progressClass} data-prog="1" aria-hidden="true" /> : null;
        const marker = b.kind === 'list_item' ? <span className="fm-rmark" aria-hidden="true">{b.ordered ? `${b.index ?? ''}.` : '•'}</span> : null;
        // Tables (§7.7): the summary line as text, then the table — each spoken row is its own highlight target.
        const layout = b.kind === 'table' && b.rows?.length ? tableSentenceRows(b.sentences, b.rows, b.header) : null;
        const lineAbove = b.kind === 'table' && b.rows?.length ? (layout?.summary ?? b.sentences.map((_, si) => si)) : undefined;
        const shape = lineAbove?.find((si) => TABLE_SHAPE.test(b.sentences[si]));
        const visible = shape !== undefined ? lineAbove?.filter((si) => si !== shape) : layout?.summary;
        const table = b.kind === 'table' && b.rows?.length ? <ReaderTable b={b} bi={bi} rowOf={layout?.rowOf ?? null} shape={shape} sentenceKey={sentenceKey} sentenceClass={sentenceClass} /> : null;
        const imgUrl = b.kind === 'image' && b.src ? urlOf(b.src) : null;
        const shown = imagesAt === bi ? shownPictures.map((ref) => urlOf(ref)).filter((u): u is string => !!u) : [];
        const sentences = <Sentences b={b} bi={bi} only={visible} sentenceKey={sentenceKey} sentenceClass={sentenceClass} />;
        // A bold code on its own: the block itself, large, with Copy. A code inside a sentence: a row after it.
        const ownCode = (b.kind === 'paragraph' || b.kind === 'heading') && b.sentences.length === 1 && codes.has(codeText(b.sentences[0])) ? codeText(b.sentences[0]) : null;
        if (ownCode) shownCodes.add(codeKey(ownCode));
        const inline = !ownCode && b.kind !== 'table' && b.kind !== 'attachment' ? sentenceCodes(b.sentences).filter((c) => ![...shownCodes].some((k) => k.includes(codeKey(c)))).slice(0, 2) : [];
        for (const c of inline) shownCodes.add(codeKey(c));
        if (bi === noteAt && event) {
          return (
            <Fragment key={bi}>
              <p {...props} data-cal="1">
                {prog}
                <CalendarSummary event={event} />
                <span className="fm-rsr">{sentences}</span>
              </p>
              {after?.(bi)}
            </Fragment>
          );
        }
        return (
          <Fragment key={bi}>
            {imgUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                className={compact ? 'fm-rimg fm-rimg-sm' : 'fm-rimg'}
                src={imgUrl}
                alt=""
                referrerPolicy="no-referrer"
                loading="lazy"
                style={designSize(b, compact)}
                onError={(e) => {
                  e.currentTarget.dataset.failed = '1';
                }}
              />
            )}
            <p {...props} data-bare={visible && !visible.length ? '1' : undefined} data-code={ownCode ? '1' : undefined} style={b.kind === 'list_item' && (b.level ?? 1) > 1 ? { marginLeft: ((b.level ?? 1) - 1) * 16 } : undefined}>
              {prog}
              {marker}
              {sentences}
              {ownCode && <CopyCode code={ownCode} />}
            </p>
            {inline.map((c) => (
              <div key={c} className="fm-rcode" data-testid="fm-code">
                <span className="fm-rcode-v">{c}</span>
                <CopyCode code={c} />
              </div>
            ))}
            {table}
            {shown.length > 0 && (
              <div className={compact ? 'fm-rpics fm-rpics-sm' : 'fm-rpics'} aria-hidden="true">
                {shown.map((url, i) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={i} className="fm-rpic" src={url} alt="" referrerPolicy="no-referrer" loading="lazy" />
                ))}
              </div>
            )}
            {after?.(bi)}
          </Fragment>
        );
      })}
    </>
  );
}
