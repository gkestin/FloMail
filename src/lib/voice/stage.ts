/**
 * What one email visit shows, step by step (docs/VOICE-UX-V2.md §12.2–12.3, §12.5–12.7): an
 * identity card and ONE stage under it —
 *
 *  - the conversation: the AI summary as the only body text (tinted as it is heard), then what
 *    was said about the email (your words, answers, notes) — the default for an email that has
 *    a summary (A, A-after, E, G, H);
 *  - a document: the email body (B a short email, C "Show email"), the reading view (D) or a
 *    draft (F) — when the user asks to see or hear it, or when the email is its own summary.
 *
 * While a document holds the stage the conversation is the overlay lane (phone); on desktop the
 * document ALWAYS holds the stage and the conversation is always the side column (Dec 2026). The
 * summary is a one-line chip on the phone (showing the ask) and lives in the side column on
 * desktop (shown once, §12.6). Pure: the screen feeds it and renders it.
 */
import type { AgentViewState, VoiceCard } from '@/lib/agent/view-model';
import { introPrefixLength } from '@/lib/agent/view-model';
import type { EmailSummary } from '@/lib/agent/types';
import { SHORT_EMAIL_WORDS, type LaneItem } from '@/lib/agent/lane';
import { splitSentences } from './active-range';

/** A revisit after longer than this shows the full summary again (short-term memory has faded, §12.7.5). */
export const REVISIT_MEMORY_MS = 30_000;

/** 'pending': the email's header has not arrived (its length is unknown) — the identity card only, no stage yet (no system-made flip later). */
export type Stage = 'conversation' | 'email' | 'reading' | 'draft' | 'pending';

/**
 * How the summary shows: `full` (A, the only body text) · `two` (E: two lines that keep the ask)
 * · `line` (G within REVISIT_MEMORY_MS: one line) · `chip` (a document holds the stage on a
 * phone) · `side` (desktop: it is in the side column, the document shows none) · `none`.
 */
export type SummaryShape = 'full' | 'two' | 'line' | 'chip' | 'side' | 'none';

/** How the email came back on screen (§12.3 G): `recent` within REVISIT_MEMORY_MS, `later` after it. */
export type Return = 'recent' | 'later' | null;

export interface StageInput {
  /** Words of the latest message (the card's header, else the client's count). */
  wordCount: number;
  /** A summary is known for the email (spoken, cached, or the v1 gist). */
  summary: boolean;
  /** The user chose what the stage shows on this visit ("Show email", the chip, "show me"). */
  choice: 'conversation' | 'email' | null;
  /** The reading view is open on this email (D). */
  reading: boolean;
  /** Its short-email intro is being read in place (B). */
  introRead: boolean;
  /** A draft for it is on screen (F). */
  draft: boolean;
  /** Something was answered after the summary (E): the summary shrinks to two lines. */
  asked: boolean;
  returned: Return;
  desktop: boolean;
  /** Lines of conversation about the email besides its summary (your words, AI lines). */
  talk: boolean;
  /** Its header (length) or summary is known; false: wait for it before choosing the stage. Default true. */
  known?: boolean;
}

export interface StageView {
  stage: Stage;
  summary: SummaryShape;
  /** Desktop: the conversation sits in the 380 px side column (a document holds the stage and there is a conversation). */
  side: boolean;
  /** Phone: the overlay lane over the document (a document holds the stage and there is talk to show). */
  overlay: boolean;
}

export function stageView(i: StageInput): StageView {
  let stage: Stage = i.draft
    ? 'draft'
    : i.reading
      ? 'reading'
      : i.introRead
        ? 'email'
        : i.choice ?? (i.known === false && !i.summary ? 'pending' : i.summary || i.wordCount > SHORT_EMAIL_WORDS ? 'conversation' : 'email');
  // Desktop (Dec 2026): ONE place for each thing — the email always in the middle, the conversation (the
  // summary at its top) always in the side column. The conversation on the stage under the email's
  // card read as part of the email, and the talk jumped between the two places.
  if (i.desktop && stage === 'conversation') stage = 'email';
  let summary: SummaryShape;
  if (!i.summary) summary = 'none';
  else if (stage === 'conversation') summary = i.asked ? 'two' : i.returned === 'recent' ? 'line' : 'full';
  else summary = i.desktop ? 'side' : 'chip';
  const onStage = stage === 'conversation';
  if (stage === 'pending') return { stage, summary: 'none', side: i.desktop, overlay: false };
  return { stage, summary, side: i.desktop, overlay: !i.desktop && !onStage && i.talk };
}

/** How an email came back: never shown before → null; left within REVISIT_MEMORY_MS → recent; else later. */
export function returnOf(leftAt: number | null | undefined, now: number): Return {
  if (leftAt === null || leftAt === undefined) return null;
  return now - leftAt <= REVISIT_MEMORY_MS ? 'recent' : 'later';
}

// ── the summary as shown ──────────────────────────────────────────────────────

export interface SummarySentenceView {
  text: string;
  /** The passage it rests on (exact words of the email), when the summarizer gave one. */
  quote?: string;
  messageId?: string;
  /** [start, end) in the spoken intro's words (caption `key`); absent when it was not spoken. */
  span?: [number, number];
}

export interface SummaryView {
  sentences: SummarySentenceView[];
  /** Caption key of the intro that spoke it (the tint follows its reveal). */
  key?: string;
  /** The spoken words (the caption's text), when spoken. */
  spokenText?: string;
  /** When its line entered the lane (a revisit that re-spoke the whole summary shows it whole and tinted). */
  spokenAt?: number;
  /** End of "From Maya —" in the spoken words: while it is heard the sender's name is tinted (§12.7.6). */
  prefixEnd: number;
  ask?: string;
  category?: EmailSummary['category'];
  scope?: EmailSummary['scope'];
  newCount?: number;
}

/** The latest AI summary line of an email in the lane (its caption key). */
export function summaryLine(lane: readonly LaneItem[], threadId: string): Extract<LaneItem, { kind: 'assistant' }> | null {
  for (let i = lane.length - 1; i >= 0; i--) {
    const x = lane[i];
    if (x.kind === 'assistant' && x.role === 'summary' && x.threadId === threadId) return x;
  }
  return null;
}

function textOf(state: Pick<AgentViewState, 'transcript'>, key: string): string {
  const it = state.transcript.find((t) => t.id === key);
  return it && (it.kind === 'assistant' || it.kind === 'summary') ? it.text : '';
}

/** Sentence text compared for pointers: case, whitespace, quotes and the closing stop forgiven. */
function sameSentence(a: string, b: string): boolean {
  const n = (t: string) => t.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').replace(/[\s.!?…]+$/, '').trim();
  return n(a) === n(b);
}

/**
 * The summary an email shows (§12.3 A, §12.7.1–2). A spoken intro is the summary when the server
 * sent its ranges (speak.summary), when its words are the cached summary's, or when it is the
 * email's first intro (older servers); a later line that is none of these (a revisit's "Back to
 * …", a re-worded intro) never replaces it. Else the cached summary of its card, else the v1
 * gist; null when none is known. A pointer is reused only for the sentence it was written for
 * (same words), never by position.
 */
export function summaryOf(state: Pick<AgentViewState, 'transcript' | 'voice'>, threadId: string): SummaryView | null {
  const card: VoiceCard | undefined = state.voice.cards[threadId];
  const cached = card?.header?.summary;
  const meta = (s: EmailSummary | undefined) => (s ? { ask: s.ask, category: s.category, scope: s.scope, ...(s.newCount !== undefined ? { newCount: s.newCount } : {}) } : {});
  const quoteFor = (text: string) => {
    const hit = cached?.sentences.find((c) => c.quote && sameSentence(c.text, text));
    return hit?.quote ? { quote: hit.quote, ...(hit.messageId ? { messageId: hit.messageId } : {}) } : {};
  };
  const lines = state.voice.lane.filter((x): x is Extract<LaneItem, { kind: 'assistant' }> => x.kind === 'assistant' && x.role === 'summary' && x.threadId === threadId);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const text = textOf(state, line.key);
    const spoken = card?.spoken && card.spokenKey === line.key ? card.spoken : undefined;
    if (spoken && spoken.spans.length === spoken.sentences.length) {
      return {
        sentences: spoken.sentences.map((s, k) => ({ text: s.text, ...(s.quote ? { quote: s.quote } : {}), ...(s.messageId ? { messageId: s.messageId } : {}), span: spoken.spans[k] })),
        key: line.key,
        spokenText: text,
        spokenAt: line.at,
        prefixEnd: spoken.spans[0]?.[0] ?? 0,
        ...meta(spoken),
      };
    }
    if (!text.trim()) continue;
    const from = introPrefixLength(text);
    const parts = splitSentences(text.slice(from));
    const isCached = !!cached && cached.sentences.length === parts.length && cached.sentences.every((c, k) => sameSentence(c.text, parts[k].text));
    if (i > 0 && !isCached) continue;
    return {
      sentences: parts.map((p) => ({ text: p.text, span: [p.start + from, p.end + from] as [number, number], ...quoteFor(p.text) })),
      key: line.key,
      spokenText: text,
      spokenAt: line.at,
      prefixEnd: from,
      ...meta(cached),
    };
  }
  if (cached?.sentences.length) return { sentences: cached.sentences.map((s) => ({ text: s.text, ...(s.quote ? { quote: s.quote, messageId: s.messageId } : {}) })), prefixEnd: 0, ...meta(cached) };
  // An older server's cached intro (the header's gist, without "From Maya —").
  const gist = card?.header?.gist?.trim();
  if (gist && (card?.header?.wordCount === undefined || card.header.wordCount > SHORT_EMAIL_WORDS)) return { sentences: splitSentences(gist).map((p) => ({ text: p.text })), prefixEnd: 0 };
  return null;
}

/** "needs you" / "FYI" / "noise" for the summary block's label (the category is an AI judgement, §12.7.4). */
export function categoryLabel(category: EmailSummary['category'] | undefined): string | null {
  if (category === 'needs_you') return 'needs you';
  if (category === 'fyi') return 'FYI';
  if (category === 'noise') return 'noise';
  return null;
}

/** The chip's one line (§12.7.2): the ask, not the opening words; else the first sentence. */
export function chipLine(summary: SummaryView): string {
  return summary.ask?.trim() || summary.sentences[0]?.text || '';
}

// ── the conversation about the displayed email ────────────────────────────────

/**
 * Where the displayed email's conversation starts in the lane: its latest divider (the lines
 * after it are about it, or are side questions asked while it was on screen). -1: none yet.
 */
export function conversationStart(lane: readonly LaneItem[], threadId: string): number {
  const key = `email:${threadId}`;
  for (let i = lane.length - 1; i >= 0; i--) if (lane[i].kind === 'divider' && lane[i].subject === key) return i;
  return -1;
}

/**
 * The lines of the displayed email's conversation: everything since it last came up after another
 * email — its own lines and the side questions asked while it was on screen (web, a search, with
 * their dividers); its own dividers ("back to …") left out. Empty when it has no line yet.
 */
export function conversationLines(lane: readonly LaneItem[], threadId: string): LaneItem[] {
  const key = `email:${threadId}`;
  let start = -1;
  for (let i = lane.length - 1; i >= 0; i--) {
    const x = lane[i];
    if (x.kind !== 'divider') continue;
    if (x.subject === key) start = i;
    else if (x.target.kind === 'email') break;
  }
  if (start < 0) return [];
  return lane.slice(start + 1).filter((x) => !(x.kind === 'divider' && x.subject === key));
}

/** Lines about the email from before the current visit (§12.3 G: they fold behind "Earlier ›"); talk only. */
export function earlierTalk(lane: readonly LaneItem[], threadId: string, since: number): LaneItem[] {
  const key = `email:${threadId}`;
  return lane.filter((x) => x.subject === key && x.at < since && (x.kind === 'user' || (x.kind === 'assistant' && x.role !== 'summary' && x.role !== 'status')));
}

/** Talk besides the summary: your words or an AI line (not the email's own summary, not a filler). */
export function hasTalk(lines: readonly LaneItem[], threadId: string): boolean {
  return lines.some((x) => x.kind === 'user' || (x.kind === 'assistant' && !(x.role === 'summary' && x.threadId === threadId)));
}

/** E (§12.3): a question was answered after the summary — your words, then an AI line (not a summary, not a filler). */
export function askedAfterSummary(lines: readonly LaneItem[], threadId: string): boolean {
  let userAfter = false;
  for (const x of lines) {
    if (x.kind === 'assistant' && x.role === 'summary' && x.threadId === threadId) userAfter = false;
    else if (x.kind === 'user') userAfter = true;
    else if (x.kind === 'assistant' && x.role !== 'status' && x.role !== 'summary' && userAfter) return true;
  }
  return false;
}
