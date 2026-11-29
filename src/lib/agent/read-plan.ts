/**
 * The reading model shared by the server and the client (docs/VOICE-UX.md §9).
 * Isomorphic and pure: no server imports, no DOM.
 *
 * The server builds the plan when a read starts and sends it in a `reading`
 * event; the client owns playback (pause, resume, repeat, skip, speed) and
 * reports where the listener is with a `ReadPlace` (`voice.reading`). The
 * server's plan is authoritative: a card opened from the list may hold only a
 * snippet, and if the client's text hash differs the server copy wins.
 *
 * Blocks come from the mail pipeline (src/lib/mail, docs/RENDERING.md §6): one parse of the
 * message (parse5 — the same tree on server and client, so the same hash), zoned into body /
 * forward / quote / signature / footer …, then only what an assistant would read: paragraphs,
 * headings and list items of the sender's text and of forwarded messages; one-line notes for a
 * forward ("Forwarded message from …"), an invitation, a button; tables by shape (small ones row by
 * row); images by meaningful alt text; one line per attachment and one "N images." line for the
 * rest. Quotes, signatures, mail-app lines, disclaimers and footers are never read.
 * Sentences come from the ONE splitter in src/lib/voice/text.ts, capped at MAX_SENTENCE_CHARS.
 *
 * Block kinds are additive over v1 (paragraph | attachment | heading | list_item): table, image and
 * note are new; a client that does not know a kind shows it as a paragraph. Optional view fields
 * (rows, src, level …) do not enter the hash.
 */
import type { Attachment, EmailMessage, EmailThread } from '@/types';
import { splitSentences } from '@/lib/voice/text';
import { analyzeMessage } from '@/lib/mail/analyze';
import { parseCalendar } from '@/lib/mail/calendar';
import { spokenBlocks, type SpokenBlock } from '@/lib/mail/speak';
import { isMeaninglessAlt } from '@/lib/mail/lexicon';
import type { MailBlock, MailDoc } from '@/lib/mail/types';
import { sentMessages } from './text';

export const READ_PLAN_VERSION = 1 as const;
/**
 * The splitter's soft cap for plan sentences (src/lib/voice/text.ts SentenceChunker): text that reaches no
 * sentence end within 4× this is cut at a clause or a space before it. It is not a hard maximum — a
 * sentence that does end within 4× the cap is kept whole, and so is the text's last sentence up to 2× the
 * cap when it ends in terminal punctuation.
 */
export const MAX_SENTENCE_CHARS = 200;

export interface ReadBlock {
  /**
   * paragraph · heading · list_item (mail and pages, docs/VOICE-TOOLS.md §13.24) · attachment (one line each,
   * and "N images.") · table ("A table, 5 rows by 3 columns: …" + small tables row by row) · image (alt text)
   * · note (a spoken summary line: a forward, an invitation, a button, a preformatted block).
   */
  kind: 'paragraph' | 'attachment' | 'heading' | 'list_item' | 'table' | 'image' | 'note';
  sentences: string[];
  /** View-only extras for the reader views (not hashed): heading / list level, list number, table cells, image. */
  level?: number;
  ordered?: boolean;
  index?: number;
  rows?: string[][];
  header?: boolean;
  /** table: colspans parallel to `rows`, only when some cell spans more than one column. */
  spans?: number[][];
  src?: string;
  /** note "Button: …": where the button goes (the reader shows it as a link chip with its label). */
  href?: string;
  /** image: the size the sender laid it out at (a 2×-resolution badge is shown at its design size). */
  width?: number;
  height?: number;
  rtl?: boolean;
}

export interface ReadMessagePlan {
  messageId: string;
  /** Display name of the sender (for "Message 3 of 20 — from Ana" separators). */
  from: string;
  blocks: ReadBlock[];
  /** Words in this message's blocks. */
  words: number;
  /** Image attachments + inline images of the message (an images-only message has no paragraphs). */
  images: number;
}

export type ReadWhich = 'latest' | 'all' | 'message';

export interface ReadPlan {
  version: typeof READ_PLAN_VERSION;
  /** The email read — or, for a page, the page id `page:<ref>`. */
  threadId: string;
  /** What is read (absent = 'email'). */
  source?: 'email' | 'page';
  /** 'all' = the whole thread, oldest to newest; 'message' = one message by id. */
  which: ReadWhich;
  messages: ReadMessagePlan[];
  words: number;
  /** planHash(): identifies the text. Same text → same hash, whichever `which` produced it. */
  hash: string;
}

/** A position in a plan: indexes into messages → blocks → sentences. */
export interface ReadPlace {
  message: number;
  block: number;
  sentence: number;
}

export interface ReadPlanOptions {
  which?: ReadWhich;
  /** Required for which = 'message'; with 'latest' / 'all' it is ignored. */
  messageId?: string;
  /** The listener's IANA time zone (invitation times); server and client pass the same one. */
  tz?: string;
}

export type ReadUnit = 'sentence' | 'block' | 'message';

// ---------------------------------------------------------------------------
// Text → blocks
// ---------------------------------------------------------------------------

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Blank lines separate paragraphs; single newlines inside one become spaces (hard-wrapped mail). */
export function paragraphsOf(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** One paragraph as sentences (the shared splitter, each at most MAX_SENTENCE_CHARS). */
export function sentencesOf(paragraph: string): string[] {
  return splitSentences(paragraph, MAX_SENTENCE_CHARS)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isImage(a: Pick<Attachment, 'mimeType'>): boolean {
  return /^image\//i.test(a.mimeType || '');
}

/** Inline <img> tags that are not tracking pixels and not cid: references (those are attachments already). */
export function inlineImageCount(html: string | undefined): number {
  if (!html) return 0;
  const tags = html.match(/<img\b[^>]*>/gi) || [];
  return tags.filter((tag) => {
    if (/\bsrc\s*=\s*["']?cid:/i.test(tag)) return false;
    if (/\b(width|height)\s*=\s*["']?\s*[01](px)?\s*["']?(?=[\s/>])/i.test(tag)) return false;
    if (/display\s*:\s*none/i.test(tag)) return false;
    return true;
  }).length;
}

function imagesLine(n: number): string {
  return n === 1 ? 'One image.' : `${n} images.`;
}

/** The "N images." line of a message (the reader views put the pictures it counts under it). */
export function isImagesLine(sentence: string | undefined): boolean {
  return !!sentence && /^(?:One image|\d+ images)\.$/.test(sentence);
}

/**
 * Sentences of one block's display text. Lines are joined with spaces (hard-wrapped mail), except
 * after a short line with no closing punctuation that is followed by a capitalised line ("Hi Greg" /
 * "Are you free…"): that line break is a sentence boundary.
 */
export function blockSentences(text: string): string[] {
  const lines = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const segments: string[] = [];
  let cur = '';
  lines.forEach((line, i) => {
    // a word hyphenated across a line break ("TAIL-" / "WAGGERS") is one word
    cur = cur ? (/\p{L}-$/u.test(cur) && /^\p{L}/u.test(line) ? `${cur}${line}` : `${cur} ${line}`) : line;
    const next = lines[i + 1];
    const boundary = !!next && line.length <= 40 && !/[.!?:;,…—–-]$/.test(line) && /^[\p{Lu}"“‘'(]/u.test(next) && !/^[\p{Lu}]\.?$/u.test(line);
    if (boundary) {
      segments.push(cur);
      cur = '';
    }
  });
  if (cur) segments.push(cur);
  return segments.flatMap((seg) => sentencesOf(seg));
}

function toReadBlock(b: SpokenBlock): ReadBlock | null {
  const sentences = blockSentences(b.text);
  if (!sentences.length) return null;
  const src = b.source;
  const extras: Partial<ReadBlock> = {};
  if (src?.level !== undefined && (b.kind === 'heading' || b.kind === 'list_item')) extras.level = src.level;
  if (b.kind === 'list_item' && src?.ordered) {
    extras.ordered = true;
    if (src.index !== undefined) extras.index = src.index;
  }
  if (b.kind === 'table' && src?.rows) {
    extras.rows = src.rows.slice(0, 40).map((r) => r.slice(0, 8));
    if (src.header) extras.header = true;
    if (src.spans) extras.spans = src.spans.slice(0, 40).map((r) => r.slice(0, 8));
  }
  // https: through the image proxy; cid: from the message's inline parts (the reader resolves both)
  if (b.kind === 'image' && src?.src && /^(?:https?|cid):/i.test(src.src)) extras.src = src.src;
  if (extras.src && src?.width && src.width >= 16) extras.width = Math.round(src.width);
  else if (extras.src && src?.height && src.height >= 16) extras.height = Math.round(src.height);
  if (b.kind === 'note' && src?.kind === 'button' && src.href && /^https?:/i.test(src.href) && /^Button: /.test(sentences[0] || '')) extras.href = src.href;
  if (src?.rtl) extras.rtl = true;
  return { kind: b.kind, sentences, ...extras };
}

export interface MessageBlockOptions {
  /** The listener's time zone (invitations say their time in it; without it, in the event's own zone). */
  tz?: string;
}

type PlanMessage = Pick<EmailMessage, 'body' | 'bodyHtml' | 'attachments'> & Partial<Pick<EmailMessage, 'id' | 'subject' | 'from' | 'listUnsubscribe' | 'calendar' | 'calendarMethod' | 'inlineImages' | 'to'>>;

/**
 * Images without words: body images with no meaningful alt (cid: ones only when the message carries
 * them — an unresolvable cid is not an image anyone can see), and image attachments. What the
 * "N images." line counts; the reader views show the same pictures under it.
 */
function countedImages(doc: MailDoc, message: PlanMessage): { body: MailBlock[]; attachments: Attachment[] } {
  const known = new Set((message.inlineImages || []).map((i) => i.contentId.toLowerCase()));
  const body = doc.blocks.filter(
    (b) =>
      b.kind === 'image' &&
      (b.zone === 'body' || b.zone === 'forward') &&
      (!b.alt || isMeaninglessAlt(b.alt)) &&
      (!/^cid:/i.test(b.src || '') || known.has((b.src || '').slice(4).toLowerCase())) &&
      !((b.width ?? 100) < 48),
  );
  return { body, attachments: (message.attachments || []).filter((a) => !a.inline && isImage(a)) };
}

/** What is read of one message (docs/RENDERING.md §6.2): spoken blocks, a line per (non-image) attachment, one line for the other images. */
export function messageBlocks(message: PlanMessage, options: MessageBlockOptions = {}): { blocks: ReadBlock[]; images: number } {
  const doc = analyzeMessage(message);
  const calendar = message.calendar ? parseCalendar(message.calendar, message.calendarMethod) : null;
  // An invitation's part carries its iTIP method (RFC 6047); an .ics file attached to a message does not.
  const calendarAttached = !!calendar && !message.calendarMethod;
  const spoken = spokenBlocks(doc, { calendar, calendarAttached, tz: options.tz, fromName: message.from?.name, fromEmail: message.from?.email, toName: message.to?.[0]?.name, subject: message.subject });
  const blocks: ReadBlock[] = [];
  for (const b of spoken.blocks) {
    const rb = toReadBlock(b);
    if (rb) blocks.push(rb);
  }
  // inline images the HTML shows are counted with the body images below, not read as attachments
  const attachments = (message.attachments || []).filter((a) => !a.inline);
  for (const a of attachments) if (!isImage(a) && !/\.ics$/i.test(a.filename) && a.mimeType !== 'application/ics') blocks.push({ kind: 'attachment', sentences: [`Attachment: ${a.filename}.`] });
  // Images without words: image attachments, and body images with no meaningful alt.
  const counted = countedImages(doc, message);
  const images = counted.attachments.length + counted.body.length;
  // "3 images." says something when the pictures are the message (photos sent with a line, an image-only
  // promo); after a whole newsletter of text it is noise. Attached pictures are always mentioned.
  const textWords = blocks.reduce((n, b) => n + (b.kind === 'attachment' ? 0 : b.sentences.join(' ').split(/\s+/).filter(Boolean).length), 0);
  if (images > 0 && (counted.attachments.length > 0 || textWords < 60)) blocks.push({ kind: 'attachment', sentences: [imagesLine(images)] });
  return { blocks, images };
}

/** What a reader view shows of a message besides its plan (never read, never in a plan or its hash). */
export interface MessageView {
  /** What the plan left out that the original shows: quoted history, the sender's signature (the "›" chips). */
  skipped: { quote: boolean; signature: boolean };
  /**
   * The pictures the "N images." line counts, in order: body images (`https:` / `cid:` src) then image
   * attachments (`att:<attachmentId>`). `data:` images are left to the original.
   */
  pictures: string[];
  /** The hidden inbox-preview text of designed mail (an images-only card shows it as its text). */
  preheader?: string;
}

/** The reader views' extras of one message, from the same analysis as its plan (memoized, so cheap to ask again). */
export function messageView(message: PlanMessage): MessageView {
  const doc = analyzeMessage(message);
  const counted = countedImages(doc, message);
  const pictures = [
    ...counted.body.map((b) => b.src || '').filter((src) => /^(?:https?|cid):/i.test(src)),
    ...counted.attachments.map((a) => `att:${a.id}`),
  ];
  const view: MessageView = {
    skipped: { quote: doc.blocks.some((b) => b.zone === 'quote'), signature: doc.blocks.some((b) => b.zone === 'signature') },
    pictures,
  };
  const preheader = (doc.preheader || '').replace(/\s+/g, ' ').trim();
  if (preheader) view.preheader = preheader;
  return view;
}

function senderName(message: Pick<EmailMessage, 'from'>): string {
  const name = (message.from?.name || '').trim();
  const label = name || (message.from?.email || '').split('@')[0] || 'someone';
  return label.replace(/[<>‹›]/g, ' ').replace(/\s+/g, ' ').trim() || 'someone';
}

/** Which messages a read covers. Unsent drafts inside the thread are never read as mail. */
export function pickPlanMessages(thread: Pick<EmailThread, 'messages'>, which: ReadWhich, messageId?: string): EmailMessage[] {
  const messages = sentMessages(thread);
  if (which === 'message') {
    const byId = messages.find((m) => m.id === messageId);
    return byId ? [byId] : [];
  }
  if (which === 'all') return messages;
  return messages.slice(-1);
}

function blockWords(blocks: ReadBlock[]): number {
  return blocks.reduce((n, b) => n + b.sentences.reduce((m, s) => m + countWords(s), 0), 0);
}

/**
 * The plan of a read: "read it" = the latest message; "the whole thread" =
 * every sent message, oldest to newest; `message` = one message by id (an
 * unknown id gives a plan with no messages).
 */
export function buildReadPlan(thread: Pick<EmailThread, 'id' | 'messages'>, options: ReadPlanOptions = {}): ReadPlan {
  const which: ReadWhich = options.which === 'all' || options.which === 'message' ? options.which : 'latest';
  const messages: ReadMessagePlan[] = pickPlanMessages(thread, which, options.messageId).map((m) => {
    const { blocks, images } = messageBlocks(m, { tz: options.tz });
    return { messageId: m.id, from: senderName(m), blocks, words: blockWords(blocks), images };
  });
  const plan: ReadPlan = { version: READ_PLAN_VERSION, threadId: thread.id, which, messages, words: messages.reduce((n, m) => n + m.words, 0), hash: '' };
  plan.hash = planHash(plan);
  return plan;
}

/**
 * A web page's reader text (docs/VOICE-TOOLS.md §4.4, §13.24) as blocks: the Tavily
 * extract is markdown-ish — "# " lines are headings, "- " / "* " / "1. " lines list
 * items, the rest paragraphs. Links and images are dropped to their text. No DOM.
 */
export function pageBlocks(text: string): ReadBlock[] {
  const blocks: ReadBlock[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    const p = paragraph.join(' ').replace(/\s+/g, ' ').trim();
    paragraph = [];
    const sentences = p ? sentencesOf(p) : [];
    if (sentences.length) blocks.push({ kind: 'paragraph', sentences });
  };
  const clean = (line: string): string =>
    line
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^[\]]*)\]\([^()]*\)/g, '$1')
      .replace(/[*_`]{1,3}([^*_`]+)[*_`]{1,3}/g, '$1')
      .replace(/<[^<>]+>/g, ' ')
      .trim();
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^(?:[-*•+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
    if (heading || item) {
      flush();
      const body = clean((heading ?? item)![1]);
      const sentences = body ? sentencesOf(body) : [];
      if (sentences.length) blocks.push({ kind: heading ? 'heading' : 'list_item', sentences });
      continue;
    }
    if (/^([-=_*]{3,}|\|.*\|)$/.test(line)) continue; // rules and table rows are not read
    const t = clean(line);
    if (t) paragraph.push(t);
  }
  flush();
  return blocks;
}

/** The plan of a page: one "message" (the page), `which` 'all', source 'page', id `page:<ref>`. */
export function buildPagePlan(ref: string, host: string, text: string): ReadPlan {
  const blocks = pageBlocks(text);
  const id = `page:${ref}`;
  const messages: ReadMessagePlan[] = blocks.length ? [{ messageId: id, from: host, blocks, words: blockWords(blocks), images: 0 }] : [];
  const plan: ReadPlan = { version: READ_PLAN_VERSION, threadId: id, source: 'page', which: 'all', messages, words: messages.reduce((n, m) => n + m.words, 0), hash: '' };
  plan.hash = planHash(plan);
  return plan;
}

/**
 * Cheap, stable, synchronous hash of the TEXT of a plan (message ids, block
 * kinds and sentences) — the same scheme as memory.ts draftSignature:
 * `${length}:${djb2 base36}`. `which`, `words` and `hash` itself do not enter it.
 */
export function planHash(plan: Pick<ReadPlan, 'threadId' | 'messages'>): string {
  const text = [
    plan.threadId,
    ...plan.messages.map((m) => [m.messageId, ...m.blocks.map((b) => `${b.kind}:${b.sentences.join('␟')}`)].join('␞')),
  ].join('␝');
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

export function isPlace(plan: Pick<ReadPlan, 'messages'>, place: ReadPlace | null | undefined): place is ReadPlace {
  if (!place) return false;
  const sentences = plan.messages[place.message]?.blocks[place.block]?.sentences;
  return !!sentences && Number.isInteger(place.sentence) && place.sentence >= 0 && place.sentence < sentences.length;
}

export function sentenceAt(plan: Pick<ReadPlan, 'messages'>, place: ReadPlace): string | undefined {
  return plan.messages[place.message]?.blocks[place.block]?.sentences[place.sentence];
}

/** Every place of the plan, in reading order. */
function places(plan: Pick<ReadPlan, 'messages'>): ReadPlace[] {
  const out: ReadPlace[] = [];
  plan.messages.forEach((m, message) => m.blocks.forEach((b, block) => b.sentences.forEach((_, sentence) => out.push({ message, block, sentence }))));
  return out;
}

/** The first sentence of the plan, or null when there is nothing to read. */
export function firstPlace(plan: Pick<ReadPlan, 'messages'>): ReadPlace | null {
  return places(plan)[0] ?? null;
}

function same(a: ReadPlace, b: ReadPlace): boolean {
  return a.message === b.message && a.block === b.block && a.sentence === b.sentence;
}

/**
 * Moves one unit from `place`:
 * - 'sentence' ±1: the next / previous sentence, across blocks and messages;
 * - 'block' ±1: the first sentence of the next / previous block (across messages);
 * - 'message' ±1: the first sentence of the next / previous message that has text.
 * Null at either end, or when `place` is not a place of this plan.
 */
export function step(plan: Pick<ReadPlan, 'messages'>, place: ReadPlace, unit: ReadUnit, dir: 1 | -1): ReadPlace | null {
  if (!isPlace(plan, place)) return null;
  const all = places(plan);
  const at = all.findIndex((p) => same(p, place));
  if (unit === 'sentence') return all[at + dir] ?? null;
  const key = (p: ReadPlace): string => (unit === 'block' ? `${p.message}/${p.block}` : `${p.message}`);
  const starts = all.filter((p, i) => i === 0 || key(all[i - 1]) !== key(p));
  const current = starts.findIndex((p) => key(p) === key(place));
  return starts[current + dir] ?? null;
}

/** Words from `place` (its sentence included) to the end of the plan; 0 for a place that is not in it. */
export function wordsFrom(plan: Pick<ReadPlan, 'messages'>, place: ReadPlace): number {
  if (!isPlace(plan, place)) return 0;
  const all = places(plan);
  const at = all.findIndex((p) => same(p, place));
  return all.slice(at).reduce((n, p) => n + countWords(sentenceAt(plan, p) || ''), 0);
}

/** The text of the plan's paragraphs, headings and list items as one text (what an intro reads "verbatim"; see introText). */
export function paragraphText(plan: Pick<ReadPlan, 'messages'>, message = 0): string {
  return introText(plan.messages[message]?.blocks ?? []).text;
}

const INTRO_KINDS = new Set<ReadBlock['kind']>(['paragraph', 'heading', 'list_item']);

/** Ends in . ! ? … : ; or , (before any closing quotes or brackets): the next piece follows with a space. */
function endsClause(s: string): boolean {
  let i = s.length - 1;
  while (i >= 0 && `"'”’)]`.includes(s[i])) i--;
  return i >= 0 && '.!?…:;,'.includes(s[i]);
}

/**
 * The sentences an intro reads verbatim (paragraphs, headings and list items, in order) joined into one
 * text, with each sentence's start offset in it — the voice card lights the sentence being heard from the
 * audio clock's character count. A piece without closing punctuation (a heading, a list item, "Hi Greg") is
 * followed by ". " — ", " between list items — so TTS does not run it into the next sentence; inside a block,
 * a piece followed by a lower-case one is a long sentence the splitter cut, and is joined with a space.
 */
export function introText(blocks: Pick<ReadBlock, 'kind' | 'sentences'>[]): { text: string; starts: number[] } {
  let text = '';
  let last = '';
  const starts: number[] = [];
  let prevKind: ReadBlock['kind'] | null = null;
  for (const b of blocks) {
    if (!INTRO_KINDS.has(b.kind)) continue;
    b.sentences.forEach((s, si) => {
      if (text) {
        if (endsClause(last) || (si > 0 && /^\p{Ll}/u.test(s))) text += ' ';
        else text += si === 0 && b.kind === 'list_item' && prevKind === 'list_item' ? ', ' : '. ';
      }
      starts.push(text.length);
      text += s;
      last = s;
    });
    if (b.sentences.length) prevKind = b.kind;
  }
  return { text, starts };
}
