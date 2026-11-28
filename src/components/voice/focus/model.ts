/**
 * Pure view-model helpers for the voice focus screen (docs/VOICE-UX.md §4, §5):
 * what an email card shows, which actions it offers in which slot, how long a
 * read takes. No React.
 */
import type { EmailDraft, EmailMessage, EmailThread } from '@/types';
import type { ItemHeader } from '@/lib/agent/types';
import { buildReadPlan, type ReadPlan } from '@/lib/agent/read-plan';
import { GIST_MIN_WORDS, type VoiceCard } from '@/lib/agent/view-model';
import { readerText } from '@/lib/mail/text';

/** Average speaking rate the "Read · 25 s" estimate uses (words per minute at 1.0×). */
export const READ_WPM = 165;

const AVATAR = ['#93c5fd', '#86efac', '#fcd34d', '#c4b5fd', '#fda4af', '#fdba74', '#a5b4fc'];

export function avatarColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return AVATAR[Math.abs(h) % AVATAR.length];
}

export function initialOf(name: string): string {
  const m = /[\p{L}\p{N}]/u.exec(name);
  return m ? m[0].toUpperCase() : '?';
}

/** "35m" / "2h" within 12 h, else "9:14 AM" today, else "Mon" this week, else "Nov 27". */
export function timeLabel(at: number, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  const diff = now - at;
  if (diff >= 0 && diff < 60 * 60_000) return `${Math.max(1, Math.round(diff / 60_000))}m`;
  if (diff >= 0 && diff < 12 * 60 * 60_000) return `${Math.round(diff / 3_600_000)}h`;
  const d = new Date(at);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (diff >= 0 && diff < 6 * 86_400_000) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** "25 s" / "1 min" / "4 min" (words ÷ rate ÷ speed). */
export function readDuration(words: number, speed = 1): string {
  const secs = Math.max(1, Math.round((words / READ_WPM / Math.max(0.5, speed)) * 60));
  if (secs < 55) return `${Math.max(5, Math.round(secs / 5) * 5)} s`;
  return `${Math.round(secs / 60)} min`;
}

/** "1:10" for a remaining-time label. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface CardModel {
  threadId: string;
  sender: string;
  initial: string;
  color: string;
  time: string;
  count: number;
  subject: string;
  unread: boolean;
  starred: boolean;
  attachments: number;
  /** Latest message as reader paragraphs (quotes / signature stripped). */
  paragraphs: string[];
  /** The local read plan of the latest message (null: only a snippet is known). */
  plan: ReadPlan | null;
  wordCount: number;
  images: number;
  /** The gist line is shown (latest message > 60 words). */
  showGist: boolean;
  earlier: EmailMessage[];
  inInbox: boolean;
  category?: ItemHeader['category'];
  hasUnsubscribe: boolean;
  /** Only a snippet is on hand (a card opened from the list): Read waits for the server's plan. */
  snippetOnly: boolean;
  /** A web page (the page card / its reading view), not an email. */
  page?: boolean;
  /** The latest message in full (for "Original": the email as designed). */
  latest?: EmailMessage;
}

/**
 * The listener's zone as the voice client sends it to /api/agent/turn (agent-client.ts userTz), so the
 * card's local plan says invitation times like the server's plan and both hash the same.
 */
export function listenerTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * A message's own words for display — the earlier-message rows, the card's fallback paragraphs: the
 * reader text (body + forwarded parts; no quoted history, signature or footers, and none of the agent
 * text's markup such as "### …" or "[button: … → host]"). '' when there is none (or it cannot be had).
 */
export function displayText(m: EmailMessage): string {
  try {
    return readerText(m).trim();
  } catch {
    return '';
  }
}

function sentMessagesOf(thread: EmailThread | undefined): EmailMessage[] {
  if (!thread) return [];
  return thread.messages.filter((m) => !m.labels?.includes('DRAFT'));
}

/** Everything the card shows, from the reducer's card (server `item`) and whatever thread data the app holds. */
export function cardModel(threadId: string, card: VoiceCard | null, thread: EmailThread | undefined, listThread: EmailThread | undefined, now = Date.now(), tz = listenerTz()): CardModel {
  const header = card?.header ?? null;
  const messages = sentMessagesOf(thread ?? listThread);
  const latest = messages[messages.length - 1];
  const senderName = header ? header.from.name?.trim() || header.from.email : latest?.from?.name?.trim() || latest?.from?.email || 'Unknown sender';
  const full = !!thread && !thread._metadataOnly && !!latest && !latest._metadataOnly;
  let plan: ReadPlan | null = null;
  let paragraphs: string[] = [];
  if (full && thread) {
    plan = buildReadPlan(thread, { tz });
    const m = plan.messages[0];
    paragraphs = m ? m.blocks.filter((b) => b.kind === 'paragraph').map((b) => b.sentences.join(' ')) : [];
  }
  if (!paragraphs.length) {
    const raw = latest ? displayText(latest) : '';
    const text = raw || header?.snippet || latest?.snippet || thread?.snippet || listThread?.snippet || '';
    paragraphs = text
      .split(/\n\s*\n/)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }
  const wordCount = header?.wordCount ?? plan?.words ?? paragraphs.join(' ').split(/\s+/).filter(Boolean).length;
  const date = header?.date ?? (latest ? Date.parse(latest.date) : Date.parse(thread?.lastMessageDate ?? listThread?.lastMessageDate ?? ''));
  const count = header?.messageCount ?? Math.max(1, messages.length);
  return {
    threadId,
    sender: senderName,
    initial: initialOf(senderName),
    color: avatarColor(header?.from.email ?? latest?.from?.email ?? senderName),
    time: timeLabel(date, now),
    count,
    subject: header?.subject ?? thread?.subject ?? listThread?.subject ?? '(no subject)',
    unread: header?.unread ?? !(thread ?? listThread)?.isRead,
    starred: header?.starred ?? !!(thread ?? listThread)?.labels?.includes('STARRED'),
    attachments: header?.hasAttachments ? Math.max(1, latest?.attachments?.length ?? 1) : 0,
    paragraphs,
    plan,
    wordCount,
    images: header?.imageCount ?? plan?.messages[0]?.images ?? 0,
    showGist: !!card?.gist?.text && (header?.wordCount === undefined || header.wordCount > GIST_MIN_WORDS),
    earlier: messages.slice(0, -1),
    inInbox: header?.inInbox ?? (thread ?? listThread)?.labels?.includes('INBOX') ?? true,
    category: header?.category,
    hasUnsubscribe: header?.hasUnsubscribe ?? !!latest?.listUnsubscribe,
    snippetOnly: !full,
    ...(full && latest ? { latest } : {}),
  };
}

// ── actions (§5: primary · secondary · secondary · ⋯, fixed slots) ─────────

export type ActionId =
  | 'archive'
  | 'reply'
  | 'snooze'
  | 'unsubscribe'
  | 'star'
  | 'unstar'
  | 'summary'
  | 'move_to_inbox'
  | 'send'
  | 'edit'
  | 'discard'
  | 'read'
  | 'start'
  | 'cleanup'
  | 'waiting'
  | 'search'
  | 'batch_confirm'
  | 'batch_cancel'
  // tools (docs/VOICE-TOOLS.md)
  | 'open_first'
  | 'results_more'
  | 'refine'
  | 'archive_these'
  | 'back'
  | 'offer'
  | 'no_thanks'
  | 'remind';

export const ACTION_LABEL: Record<ActionId, string> = {
  archive: 'Archive',
  reply: 'Reply',
  snooze: 'Snooze',
  unsubscribe: 'Unsubscribe',
  star: 'Star',
  unstar: 'Unstar',
  summary: 'Summary',
  move_to_inbox: 'Move to inbox',
  send: 'Send',
  edit: 'Edit',
  discard: 'Discard',
  read: 'Read',
  start: 'Start',
  cleanup: 'Clean up noise',
  waiting: 'Waiting on',
  search: 'Search',
  batch_confirm: 'Confirm',
  batch_cancel: 'Cancel',
  open_first: 'Open',
  results_more: 'More',
  refine: 'Refine',
  archive_these: 'Archive these',
  back: 'Back',
  offer: 'Yes',
  no_thanks: 'No thanks',
  remind: 'Remind me',
};

/** In-progress label after 1 s (L5, §5). */
export const ACTION_PROGRESS: Partial<Record<ActionId, string>> = {
  archive: 'Archiving…',
  snooze: 'Snoozing…',
  send: 'Sending…',
  move_to_inbox: 'Moving…',
  star: 'Starring…',
  unstar: 'Unstarring…',
  discard: 'Discarding…',
};

export interface ActionSet {
  /** Emphasized (outline + 600). null: nothing predicted, nothing emphasized. */
  primary: ActionId | null;
  /** The two or three visible slots after the primary (fixed order). */
  secondary: ActionId[];
  overflow: ActionId[];
}

export interface ActionContext {
  kind: 'email' | 'inbox' | 'batch' | 'results' | 'page';
  /** results: the top hit is a clear winner (Open is the primary); there are more; it is a catch-up. */
  confident?: boolean;
  hasMore?: boolean;
  catchUp?: boolean;
  /** An offer the user can take with one tap ("Also archive 2 from Klarna"): it is the primary (§13.4). */
  offer?: boolean;
  category?: ItemHeader['category'];
  hasUnsubscribe?: boolean;
  inInbox?: boolean;
  starred?: boolean;
  draft?: boolean;
  /** A send is waiting in its undo window: nothing is emphasized. */
  sending?: boolean;
  /** Reading view: the action bar stays, with no emphasized button (⏸ is the one). */
  reading?: boolean;
  /** Inbox: how many are waiting on others (secondary label). */
  waitingCount?: number;
}

/** The action bar for a context (VOICE-UX §5 table). */
export function actionsFor(ctx: ActionContext): ActionSet {
  const star: ActionId = ctx.starred ? 'unstar' : 'star';
  if (ctx.kind === 'inbox') return { primary: 'start', secondary: ['cleanup', 'waiting'], overflow: ['search'] };
  // The batch card (§4, §5): "Archive N" · Cancel, nothing else.
  if (ctx.kind === 'batch') return { primary: 'batch_confirm', secondary: ['batch_cancel'], overflow: [] };
  // The results card (VOICE-TOOLS §3.5): Open only when the top hit is confident; More · Refine; ⋯ Archive these.
  if (ctx.kind === 'results') {
    if (ctx.catchUp) return { primary: 'open_first', secondary: ['cleanup'], overflow: ['archive_these'] };
    const secondary = [...(ctx.confident ? [] : (['open_first'] as ActionId[])), ...(ctx.hasMore ? (['results_more'] as ActionId[]) : []), 'refine' as ActionId];
    return { primary: ctx.confident ? 'open_first' : null, secondary, overflow: ['archive_these'] };
  }
  // The page card (§14.5): one way back, no stepper.
  if (ctx.kind === 'page') return { primary: null, secondary: ['back'], overflow: [] };
  let set: ActionSet;
  if (ctx.draft) set = { primary: 'send', secondary: ['edit', 'discard'], overflow: ['archive', 'snooze', star] };
  else if (ctx.inInbox === false) set = { primary: 'move_to_inbox', secondary: ['reply', 'snooze'], overflow: [star, 'summary'] };
  else if (ctx.category === 'noise' || (ctx.hasUnsubscribe && ctx.category !== 'needs_you')) set = { primary: 'archive', secondary: ['unsubscribe', 'snooze'], overflow: ['reply', star, 'summary'] };
  else if (ctx.category === 'needs_you') set = { primary: 'reply', secondary: ['archive', 'snooze'], overflow: [star, 'summary'] };
  else set = { primary: 'archive', secondary: ['reply', 'snooze'], overflow: [star, 'summary'] };
  if (ctx.sending) return { primary: null, secondary: ['archive', 'snooze'], overflow: ['reply', star, 'remind'] };
  if (!ctx.draft) set = { ...set, overflow: [...set.overflow, 'remind'] };
  // An offer is the one primary (VOICE-UX §5 "agent offered something"); the card's own actions stay under ⋯.
  if (ctx.offer && !ctx.reading) {
    const rest = [set.primary, ...set.secondary, ...set.overflow].filter((a): a is ActionId => !!a);
    return { primary: 'offer', secondary: ['no_thanks'], overflow: [...new Set(rest)] };
  }
  if (ctx.reading) {
    // The same three in their usual places, nothing emphasized.
    const visible = [set.primary, ...set.secondary].filter((a): a is ActionId => !!a);
    return { primary: null, secondary: visible, overflow: set.overflow };
  }
  return set;
}

/** The voice command a reflex tool means, for the pressed state (L4). */
export const TOOL_ACTION: Record<string, ActionId> = {
  archive_email: 'archive',
  snooze_email: 'snooze',
  star_email: 'star',
  unstar_email: 'unstar',
  send_email: 'send',
  move_to_inbox: 'move_to_inbox',
  read_email_aloud: 'read',
};

export function draftForThread(draft: EmailDraft | null, threadId: string): EmailDraft | null {
  if (!draft) return null;
  return draft.threadId === threadId ? draft : null;
}

/** "Parth Nikumbh" for parth@…, when any card or the list knows the address; else the local part. */
export function nameForAddress(address: string, known: ReadonlyArray<{ name?: string; email: string }>): string {
  const email = address.replace(/^.*<(.+)>.*$/, '$1').trim().toLowerCase();
  const hit = known.find((k) => k.email.toLowerCase() === email && k.name);
  return hit?.name ?? email.split('@')[0];
}

const BATCH_VERB: Record<string, string> = { archive: 'Archive', star: 'Star', unstar: 'Unstar', snooze: 'Snooze', unsubscribe: 'Unsubscribe', batch: 'Apply to' };

/** The batch card's title and primary: "Archive 14 emails?" · "Archive 14" (§4). */
export function batchLabels(action: string, count: number): { title: string; primary: string } {
  const verb = BATCH_VERB[action] ?? 'Apply to';
  const noun = count === 1 ? 'email' : 'emails';
  return { title: `${verb} ${count} ${noun}?`, primary: `${verb} ${count}` };
}

/** A web page as a card model (the reading view's header: host and title). */
export function pageCardModel(page: { ref: string; host: string; title: string; minutes: number; plan: ReadPlan }): CardModel {
  const words = page.plan.words || 0;
  return {
    threadId: page.plan.threadId,
    sender: page.host,
    initial: initialOf(page.host),
    color: avatarColor(page.host),
    time: '',
    count: 1,
    subject: page.title,
    unread: false,
    starred: false,
    attachments: 0,
    paragraphs: [],
    plan: page.plan,
    wordCount: words,
    images: 0,
    showGist: false,
    earlier: [],
    inInbox: true,
    hasUnsubscribe: false,
    snippetOnly: false,
    page: true,
  };
}
