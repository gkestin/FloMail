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
 * v1 blocks (VOICE-UX §18): paragraphs of the latest message as reader text
 * (quoted history and signature stripped) plus one line per attachment and one
 * "N images." line. No HTML parser yet — headings, tables and alt text are v2.
 * Sentences come from the ONE splitter in src/lib/voice/text.ts, capped at
 * MAX_SENTENCE_CHARS.
 */
import type { Attachment, EmailMessage, EmailThread } from '@/types';
import { splitSentences } from '@/lib/voice/text';
import { messageBodyText, sentMessages, stripQuotedAndSignature } from './text';

export const READ_PLAN_VERSION = 1 as const;
/** No sentence of a plan is longer than this (long text without punctuation is cut at a clause or a space). */
export const MAX_SENTENCE_CHARS = 200;

export interface ReadBlock {
  /** 'heading' / 'list_item': pages (docs/VOICE-TOOLS.md §13.24); mail plans use paragraph and attachment. */
  kind: 'paragraph' | 'attachment' | 'heading' | 'list_item';
  sentences: string[];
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

/** What is read of one message: its paragraphs, a line per (non-image) attachment, one line for the images. */
export function messageBlocks(message: Pick<EmailMessage, 'body' | 'bodyHtml' | 'attachments'>): { blocks: ReadBlock[]; images: number } {
  const body = stripQuotedAndSignature(messageBodyText(message)).trim();
  const blocks: ReadBlock[] = paragraphsOf(body).map((p) => ({ kind: 'paragraph' as const, sentences: sentencesOf(p) })).filter((b) => b.sentences.length > 0);
  const attachments = message.attachments || [];
  for (const a of attachments) if (!isImage(a)) blocks.push({ kind: 'attachment', sentences: [`Attachment: ${a.filename}.`] });
  const images = attachments.filter(isImage).length + inlineImageCount(message.bodyHtml);
  if (images > 0) blocks.push({ kind: 'attachment', sentences: [imagesLine(images)] });
  return { blocks, images };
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
    const { blocks, images } = messageBlocks(m);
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
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`]{1,3}([^*_`]+)[*_`]{1,3}/g, '$1')
      .replace(/<[^>]+>/g, ' ')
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

/** The text of the plan's paragraphs, joined with single spaces (what an intro reads "verbatim"). */
export function paragraphText(plan: Pick<ReadPlan, 'messages'>, message = 0): string {
  const m = plan.messages[message];
  if (!m) return '';
  return m.blocks
    .filter((b) => b.kind === 'paragraph')
    .flatMap((b) => b.sentences)
    .join(' ');
}
