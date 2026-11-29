/**
 * Pure heuristics for the inbox-intelligence layer. No I/O, no server-only
 * imports, so these can be unit-tested with a plain node script
 * (scripts/test-intelligence.mjs) and reused by the brain's prompt builders.
 */
import type { BriefItem, WaitingOnItem } from '@/lib/agent/types';
import type { MessageMeta, ThreadMeta } from './gmail-lite';

export type BriefCategory = BriefItem['category'];

const DAY_MS = 86_400_000;

/** Local parts that are automated senders (no human reads replies). */
const AUTOMATED_LOCAL_PARTS =
  /^(no-?reply|noreply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounce|bounces|newsletter|newsletters|news|notifications?|notify|alerts?|marketing|promo|promotions|digest|updates?|automated|auto-?mailer|calendar-notification|drive-shares-noreply|comments-noreply)(\+.*)?$/i;

/** Subjects from automated senders that may still need the user. */
const ACTION_SUBJECT = /\b(action required|action needed|verify|confirm|confirmation needed|expir|failed|declined|overdue|past due|urgent|reminder|deadline|respond|response needed|approve|approval|sign|signature)\b/i;

export function isAutomatedAddress(email: string): boolean {
  const local = (email.split('@')[0] || '').toLowerCase();
  return AUTOMATED_LOCAL_PARTS.test(local);
}

export function sameEmail(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** True when the message carries mailing-list / bulk markers. */
export function isBulkMessage(m: MessageMeta): boolean {
  if (m.listUnsubscribe || m.listId) return true;
  const prec = (m.precedence || '').toLowerCase();
  if (prec === 'bulk' || prec === 'list' || prec === 'junk') return true;
  const auto = (m.autoSubmitted || '').toLowerCase();
  if (auto && auto !== 'no') return true;
  return false;
}

export function looksLikeNewsletter(thread: ThreadMeta): boolean {
  return thread.messages.some(isBulkMessage);
}

export function lastMessage(thread: ThreadMeta): MessageMeta | undefined {
  return thread.messages[thread.messages.length - 1];
}

/** Last message in the thread not sent by the user. */
export function lastInbound(thread: ThreadMeta, userEmail: string): MessageMeta | undefined {
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const m = thread.messages[i];
    if (!sameEmail(m.from.email, userEmail)) return m;
  }
  return undefined;
}

export function displayName(addr: { name?: string; email: string }): string {
  if (addr.name && addr.name.trim()) return addr.name.trim();
  return addr.email.split('@')[0] || addr.email;
}

export function firstName(addr: { name?: string; email: string }): string {
  const full = displayName(addr);
  const first = full.split(/\s+/)[0] || full;
  // "Chen, Sarah" style
  if (full.includes(',')) return (full.split(',')[1] || first).trim() || first;
  return first;
}

export function cleanSubject(subject: string): string {
  return stripInviteTail((subject || '').replace(/^\s*((re|fwd?|fw|aw|wg)\s*:\s*)+/i, '').trim()) || '(no subject)';
}

/**
 * Calendar subjects carry the time and the invitee ("Invitation: Grant check-in @ Tue Dec 1, 2026 3pm -
 * 3:30pm (EST) (greg@example.com)") → "Invitation: Grant check-in". The invitation card and the spoken
 * note say the time; the subject line only needs what it is. Only invitation-shaped subjects change.
 */
export function stripInviteTail(subject: string): string {
  return subject.replace(/^((?:Updated )?invitation|Canceled event|Cancelled event|Accepted|Declined|Tentatively accepted)((?: with note)?:\s*)(.+)\s+@\s+[^@]*\d[^@]*?(?:\s+\([^()]*@[^()]*\))?$/i, '$1$2$3');
}

/** Short spoken form of a subject: ≤ maxWords words, no prefixes. */
export function spokenSubject(subject: string, maxWords = 7): string {
  const words = cleanSubject(subject).replace(/[\[\]{}<>|*_#`~]/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  if (words.length <= maxWords) return words.join(' ');
  return words.slice(0, maxWords).join(' ') + '…';
}

export interface PreClassification {
  category?: BriefCategory;
  priority: number;
  reason: string;
  /** True when the heuristic is sure enough to skip the model. */
  confident: boolean;
  /** Hints forwarded to the model when not confident. */
  hints: string[];
}

/**
 * Cheap classification before any model call.
 *  - newsletters / promotions / social → noise (confident)
 *  - user sent the latest message → fyi (confident)
 *  - automated sender with no action-y subject → fyi (confident)
 *  - unread/important from a human → needs_you candidate (model decides)
 */
export function preClassify(thread: ThreadMeta, userEmail: string, now: number): PreClassification {
  const last = lastMessage(thread);
  const hints: string[] = [];
  if (!last) return { category: 'fyi', priority: 10, reason: 'Empty thread', confident: true, hints };

  const labels = new Set(thread.labelIds);
  const unread = labels.has('UNREAD');
  const important = labels.has('IMPORTANT');
  const starred = labels.has('STARRED');
  const ageDays = Math.max(0, (now - thread.lastMessageAt) / DAY_MS);
  const inbound = lastInbound(thread, userEmail);
  const userParticipated = thread.messages.some((m) => sameEmail(m.from.email, userEmail));

  if (labels.has('CATEGORY_PROMOTIONS')) {
    return { category: 'noise', priority: 5, reason: 'Promotion', confident: true, hints };
  }
  if (labels.has('CATEGORY_SOCIAL')) {
    return { category: 'noise', priority: 8, reason: 'Social notification', confident: true, hints };
  }
  if (looksLikeNewsletter(thread) && !userParticipated) {
    const who = inbound ? displayName(inbound.from) : 'a mailing list';
    return { category: 'noise', priority: 10, reason: `Newsletter or mailing list from ${who}`, confident: true, hints };
  }
  if (sameEmail(last.from.email, userEmail)) {
    return { category: 'fyi', priority: 30, reason: 'You sent the latest message', confident: true, hints };
  }
  if (isAutomatedAddress(last.from.email) && !ACTION_SUBJECT.test(last.subject)) {
    return { category: 'fyi', priority: 20, reason: `Automated notification from ${displayName(last.from)}`, confident: true, hints };
  }

  // Not confident: build hints for the model and a fallback.
  if (unread) hints.push('unread');
  if (important) hints.push('marked important by Gmail');
  if (starred) hints.push('starred');
  if (userParticipated) hints.push('you have replied in this thread before');
  if (labels.has('CATEGORY_UPDATES')) hints.push('Gmail category: updates');
  if (labels.has('CATEGORY_FORUMS')) hints.push('Gmail category: forums');
  if (isAutomatedAddress(last.from.email)) hints.push('automated sender but the subject looks actionable');
  const toCount = last.to.length + last.cc.length;
  if (toCount > 6) hints.push(`sent to ${toCount} people`);
  if (ageDays > 7) hints.push(`${Math.round(ageDays)} days old`);

  let priority = 40;
  if (unread) priority += 15;
  if (important) priority += 15;
  if (starred) priority += 10;
  if (userParticipated) priority += 5;
  priority -= Math.min(20, Math.round(ageDays * 2));
  priority = Math.max(5, Math.min(95, priority));

  const category: BriefCategory = unread && important ? 'needs_you' : unread ? 'needs_you' : 'fyi';
  const reason = unread && important
    ? `Unread and marked important, from ${displayName(last.from)}`
    : unread
      ? `Unread message from ${displayName(last.from)}`
      : `From ${displayName(last.from)}`;
  return { category, priority, reason, confident: false, hints };
}

/** Deterministic priority ordering used everywhere a queue is built. */
export function sortByPriority<T extends { priority: number; category: BriefCategory; receivedAt: number }>(items: T[]): T[] {
  const rank: Record<BriefCategory, number> = { needs_you: 0, fyi: 1, noise: 2 };
  return [...items].sort((a, b) => {
    if (rank[a.category] !== rank[b.category]) return rank[a.category] - rank[b.category];
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.receivedAt - a.receivedAt;
  });
}

// ---------------------------------------------------------------------------
// Waiting-on
// ---------------------------------------------------------------------------

export interface WaitingOnOptions {
  /** Minimum days since the user's message with no reply (default 2). */
  minDaysWaiting?: number;
  /** Ignore threads with more recipients than this (mass mail) — default 8. */
  maxRecipients?: number;
}

/**
 * Pure filter: threads where the user's message is the latest, nobody replied
 * for ≥ minDays, and the recipient is a human (no noreply / lists).
 */
export function selectWaitingOn(
  threads: ThreadMeta[],
  userEmail: string,
  now: number,
  options: WaitingOnOptions = {}
): WaitingOnItem[] {
  const minDays = options.minDaysWaiting ?? 2;
  const maxRecipients = options.maxRecipients ?? 8;
  const out: WaitingOnItem[] = [];
  for (const t of threads) {
    const last = lastMessage(t);
    if (!last) continue;
    if (!sameEmail(last.from.email, userEmail)) continue; // someone replied after us
    if (t.labelIds.includes('TRASH') || t.labelIds.includes('SPAM') || t.labelIds.includes('DRAFT')) continue;
    if (looksLikeNewsletter(t)) continue;
    const recipients = [...last.to, ...last.cc].filter((r) => !sameEmail(r.email, userEmail));
    if (recipients.length === 0) continue; // note to self
    if (recipients.length > maxRecipients) continue;
    if (recipients.every((r) => isAutomatedAddress(r.email))) continue;
    const daysWaiting = (now - last.date) / DAY_MS;
    if (daysWaiting < minDays) continue;
    const primary = recipients.find((r) => !isAutomatedAddress(r.email)) || recipients[0];
    out.push({
      threadId: t.id,
      to: displayName(primary),
      subject: cleanSubject(last.subject || t.subject),
      sentAt: last.date,
      daysWaiting: Math.floor(daysWaiting),
    });
  }
  return out.sort((a, b) => b.daysWaiting - a.daysWaiting || b.sentAt - a.sentAt);
}
