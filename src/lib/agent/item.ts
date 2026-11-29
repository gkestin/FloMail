/**
 * The `item` event: what the card of an email needs before (or without) its
 * full content (docs/VOICE-UX.md §4, §16.2, §16.9). Built from the thread the
 * turn already fetched — never an extra Gmail call — and emitted with every
 * focus change in voice mode, BEFORE that email's intro.
 */
import type { EmailThread } from '@/types';
import { displayName, sameEmail, spokenSubject } from '@/lib/intelligence/heuristics';
import { buildReadPlan, countWords, paragraphText } from './read-plan';
import { INTRO_VERBATIM_MAX_WORDS, type IntroFacts } from './speech-policy';
import { isDraftMessage, plainLabel, sentMessages } from './text';
import type { BriefItem, EmailSummary, ItemHeader, SessionFocus, ThreadReadState } from './types';

export { INTRO_VERBATIM_MAX_WORDS };

export interface ItemHeaderOptions {
  focus?: Pick<SessionFocus, 'queue'>;
  /** The one-line gist (cached intro without its "From …" prefix). Shown only for long messages. */
  gist?: string | null;
  /** Inbox brief entry for this thread, when the brief has one. */
  brief?: Pick<BriefItem, 'category'> | null;
  /** The thread of the draft on screen (an unsent draft for this thread also counts). */
  draftThreadId?: string;
  /** The cached AI summary, read state applied (intros.ts cachedIntroEntry). */
  summary?: EmailSummary;
  /** What Greg has seen of the thread (intro-text.ts readStateOf). */
  readState?: ThreadReadState & { newIds?: string[] };
  /** The listener's IANA zone (ctx.tz), for the read plan (invitation times). */
  tz?: string;
}

/** Reader-text facts of the latest message (shared by the header and the intro rule). */
export function latestFacts(thread: EmailThread, tz?: string): { words: number; images: number; body: string } {
  const plan = buildReadPlan(thread, { tz });
  const body = paragraphText(plan);
  return { words: countWords(body), images: plan.messages[0]?.images ?? 0, body };
}

/** Pure: the card header of a thread as the turn sees it now. Null for a thread without any sent message. */
export function itemHeader(thread: EmailThread, options: ItemHeaderOptions = {}): ItemHeader | null {
  const messages = sentMessages(thread);
  const last = messages[messages.length - 1];
  if (!last) return null;
  const labels = thread.labels || [];
  const facts = latestFacts(thread, options.tz);
  const name = last.from?.name ? plainLabel(last.from.name) : '';
  const header: ItemHeader = {
    threadId: thread.id,
    from: name ? { name, email: last.from.email } : { email: last.from.email },
    subject: plainLabel(thread.subject || last.subject || '') || '(no subject)',
    date: Date.parse(last.date) || 0,
    snippet: last.snippet || thread.snippet || '',
    messageCount: messages.length,
    unread: !thread.isRead,
    starred: labels.includes('STARRED'),
    hasAttachments: messages.some((m) => (m.attachments || []).length > 0),
    latestMessageId: last.id,
    inInbox: labels.includes('INBOX'),
    wordCount: facts.words,
    hasUnsubscribe: !!last.listUnsubscribe,
    hasDraft: thread.messages.some(isDraftMessage) || options.draftThreadId === thread.id,
    imageCount: facts.images,
  };
  const at = options.focus?.queue.indexOf(thread.id) ?? -1;
  if (options.focus && at >= 0) header.position = { index: at + 1, total: options.focus.queue.length };
  const gist = options.gist?.trim();
  if (gist && facts.words > INTRO_VERBATIM_MAX_WORDS) header.gist = gist;
  if (options.brief?.category) header.category = options.brief.category;
  if (options.summary && facts.words > INTRO_VERBATIM_MAX_WORDS) header.summary = options.summary;
  if (options.readState) header.readState = { seen: options.readState.seen, newCount: options.readState.newCount, ...(options.readState.lastReadAt ? { lastReadAt: options.readState.lastReadAt } : {}) };
  return header;
}

/** "From Sarah: wants to meet." → "wants to meet." (the gist an intro line carries after its prefix). */
export function gistOf(introLine: string | null | undefined): string | null {
  if (!introLine) return null;
  const gist = introLine.replace(/^\s*(from|your message to)\s+[^:—–]{1,80}?\s*[:—–]\s*/i, '').trim();
  return gist || null;
}

/** What the intro rule needs to know about a thread (speech-policy.ts introLine). Null without a sent message. */
export function introFacts(thread: EmailThread, userEmail: string, gist?: string | null, tz?: string): IntroFacts | null {
  const messages = sentMessages(thread);
  const last = messages[messages.length - 1];
  if (!last) return null;
  const fromUser = sameEmail(last.from.email, userEmail);
  const other = fromUser ? last.to[0] || last.from : last.from;
  const facts = latestFacts(thread, tz);
  return {
    who: plainLabel(displayName(other)) || 'someone',
    fromUser,
    subject: plainLabel(spokenSubject(thread.subject || last.subject || '')),
    words: facts.words,
    images: facts.images,
    body: facts.body,
    gist: gist ?? null,
  };
}
