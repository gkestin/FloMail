/**
 * One spoken line per thread ("From Sarah: wants to move lunch to Friday.").
 * Pure: the prompt for the fast model, parsing/cleaning of its answer, and the
 * code-written fallbacks. I/O (cache, Gmail, model call) is in intros.ts.
 */
import type { EmailMessage, EmailThread } from '@/types';
import { cleanSubject, displayName, sameEmail, spokenSubject } from '@/lib/intelligence/heuristics';
import { isDraftMessage, messageBodyText } from './prompt';
import { clipText, plainLabel, stripQuotedAndSignature } from './text';
import type { BriefItem } from './types';

export const MAX_INTRO_WORDS = 22;
export const MAX_INTRO_THREADS = 3;
const EXCERPT_CHARS = 600;
/** A brief item describes the thread as it was then; a newer message makes its reason stale. */
const BRIEF_SLACK_MS = 60_000;

export interface IntroRow {
  threadId: string;
  /** Who the line names: the sender, or the recipient when the latest message is the user's own. */
  who: string;
  fromUser: boolean;
  fromAddress: string;
  subject: string;
  lastMessageId: string;
  lastMessageAt: number;
  messageCount: number;
  /** Latest message, quotes and signature stripped, at most 600 characters. */
  excerpt: string;
}

/** Messages that were actually sent or received (Gmail keeps unsent drafts inside the thread). */
export function sentMessages(thread: EmailThread): EmailMessage[] {
  return thread.messages.filter((m) => !isDraftMessage(m));
}

/** Id of the newest real message: the key an intro is cached under. */
export function lastMessageIdOf(thread: EmailThread): string | undefined {
  const messages = sentMessages(thread);
  return messages[messages.length - 1]?.id;
}

export function introRow(thread: EmailThread, userEmail: string): IntroRow | null {
  const messages = sentMessages(thread);
  const last = messages[messages.length - 1];
  if (!last) return null;
  const fromUser = sameEmail(last.from.email, userEmail);
  const other = fromUser ? last.to[0] || last.from : last.from;
  return {
    threadId: thread.id,
    who: plainLabel(displayName(other)) || 'someone',
    fromUser,
    fromAddress: last.from.email,
    subject: cleanSubject(thread.subject || last.subject || ''),
    lastMessageId: last.id,
    lastMessageAt: new Date(last.date).getTime() || 0,
    messageCount: messages.length,
    excerpt: clipText(stripQuotedAndSignature(messageBodyText(last)).replace(/\s+/g, ' ').trim(), EXCERPT_CHARS),
  };
}

export const INTRO_SYSTEM = `You write ONE spoken line per email thread for a voice email assistant. The line tells the listener who the latest message is from and its gist — what they say or want — so they can decide what to do with it.

Rules:
- Exactly one line per thread, at most ${MAX_INTRO_WORDS} words, plain speech, in the form "From <who>: <gist>."
- <who>: the first name for a person, the brand name for a company or a newsletter.
- If the latest message was written by the user themselves, use "Your message to <who>: <gist>." instead.
- No questions. No offers ("want me to read it?"). No greetings, no markdown, no quotation marks around the line, no email addresses.
- Only what the text says; never invent details.

Answer with the write_intros tool: one entry per thread id you were given.`;

export const INTRO_TOOL = {
  name: 'write_intros',
  description: 'Return the one-line spoken intro for each thread.',
  input_schema: {
    type: 'object' as const,
    properties: {
      intros: {
        type: 'array',
        items: {
          type: 'object',
          properties: { thread_id: { type: 'string' }, line: { type: 'string' } },
          required: ['thread_id', 'line'],
        },
      },
    },
    required: ['intros'],
  },
};

function rowText(row: IntroRow): string {
  const day = row.lastMessageAt ? new Date(row.lastMessageAt).toISOString().slice(0, 10) : 'unknown date';
  return [
    `Thread ${row.threadId}`,
    row.fromUser ? `Latest message: written by the user, to ${row.who}` : `From: ${row.who} <${row.fromAddress}>`,
    `Subject: ${row.subject}`,
    `Messages in thread: ${row.messageCount} · latest ${day}`,
    `Latest message text:\n${row.excerpt || '(no readable text)'}`,
  ].join('\n');
}

/** ONE request for up to three threads. */
export function buildIntroPrompt(rows: IntroRow[]): { system: string; user: string } {
  return { system: INTRO_SYSTEM, user: rows.slice(0, MAX_INTRO_THREADS).map(rowText).join('\n\n---\n\n') };
}

function withFullStop(line: string): string {
  return /[.!…]$/.test(line) ? line : `${line}.`;
}

function prefixFor(row: IntroRow): string {
  return row.fromUser ? `Your message to ${row.who}: ` : `From ${row.who}: `;
}

/** "From Sarah: Budget review." — used when the model is unavailable. Never cached. */
export function fallbackIntro(row: IntroRow): string {
  return withFullStop(`${prefixFor(row)}${spokenSubject(row.subject)}`);
}

/**
 * Makes a model- or brief-written line safe to speak: one line, no questions,
 * at most 22 words, in the "From <who>: …" shape. Null when nothing usable is left.
 */
export function cleanIntro(raw: string, row: IntroRow): string | null {
  const oneLine = plainLabel(raw).replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '').trim();
  const statements = (oneLine.match(/[^.!?…]+[.!?…]*/g) || []).map((s) => s.trim()).filter((s) => s && !s.endsWith('?'));
  let line = statements.join(' ').trim();
  if (!line) return null;
  if (!/^(from|your message to)\b/i.test(line)) line = `${prefixFor(row)}${line.charAt(0).toLowerCase()}${line.slice(1)}`;
  const words = line.split(' ');
  if (words.length > MAX_INTRO_WORDS) line = words.slice(0, MAX_INTRO_WORDS).join(' ').replace(/[,;:—–-]+$/, '');
  return withFullStop(line);
}

/** Validates the fast model's tool input against the rows we asked about. */
export function parseIntros(raw: unknown, rows: IntroRow[]): Map<string, string> {
  const out = new Map<string, string>();
  const list = raw && typeof raw === 'object' ? (raw as { intros?: unknown }).intros : undefined;
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const { thread_id: id, line } = entry as { thread_id?: unknown; line?: unknown };
    const row = rows.find((r) => r.threadId === id);
    if (!row || typeof line !== 'string' || out.has(row.threadId)) continue;
    const cleaned = cleanIntro(line, row);
    if (cleaned) out.set(row.threadId, cleaned);
  }
  return out;
}

/** The inbox brief already holds a one-line reason for most inbox threads: reuse it instead of a model call. */
export function introFromBrief(item: Pick<BriefItem, 'reason' | 'receivedAt'>, row: IntroRow): string | null {
  if (!item.reason?.trim() || row.fromUser) return null;
  if (row.lastMessageAt > item.receivedAt + BRIEF_SLACK_MS) return null;
  return cleanIntro(`${prefixFor(row)}${item.reason.trim()}`, row);
}
