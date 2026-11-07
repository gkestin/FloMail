/**
 * Server-side port of the client's draft construction (ChatInterface →
 * buildDraftFromToolCall in lib/agent-tools.ts). Pure: no I/O.
 *
 * Given the focus thread and tool args, computes Reply-All recipients
 * (excluding the user), subject prefixes, quotedContent (reply: last message,
 * Gmail-style; forward: all messages + attachments), inReplyTo/references.
 */
import type { DraftAttachment, EmailDraft, EmailDraftType, EmailThread } from '@/types';
import { buildReplyQuote, computeReplyAllRecipients } from '@/lib/agent-tools';

export interface DraftArgs {
  type?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
}

export function splitAddresses(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normaliseType(raw: string | undefined, hasThread: boolean): EmailDraftType {
  if (raw === 'reply' || raw === 'forward' || raw === 'new') return raw;
  return hasThread ? 'reply' : 'new';
}

function stripPrefixes(subject: string): string {
  return subject.replace(/^\s*((re|fwd?|fw)\s*:\s*)+/i, '').trim();
}

export function subjectFor(type: EmailDraftType, requested: string | undefined, thread?: EmailThread): string {
  const base = (requested && requested.trim()) || thread?.subject || '';
  if (type === 'new') return base;
  const bare = stripPrefixes(base);
  if (type === 'reply') return /^re:/i.test(base.trim()) ? base.trim() : `Re: ${bare}`;
  return /^fwd?:/i.test(base.trim()) || /^fw:/i.test(base.trim()) ? base.trim() : `Fwd: ${bare}`;
}

function formatQuoteDate(dateStr: string): string {
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) return dateStr;
  return date.toLocaleDateString('en-US', {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function cleanTextForForward(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&zwnj;|&zwj;/gi, '')
    .replace(/&#x?[0-9a-f]+;/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** All messages, oldest first, as the client does for forwards. */
export function buildForwardQuote(thread: EmailThread): string {
  if (thread.messages.length === 0) return '';
  const parts = thread.messages.map((msg) => {
    const from = msg.from.name ? `${msg.from.name} <${msg.from.email}>` : msg.from.email;
    const to = msg.to.map((t) => (t.name ? `${t.name} <${t.email}>` : t.email)).join(', ');
    const body = cleanTextForForward(msg.body);
    const clipped = body.length > 500 ? `${body.slice(0, 500)}...` : body;
    return `---------- Forwarded message ----------\nFrom: ${from}\nDate: ${formatQuoteDate(msg.date)}\nSubject: ${msg.subject}\nTo: ${to}\n\n${clipped}`;
  });
  return `\n\n${parts.join('\n\n')}`;
}

function forwardAttachments(thread: EmailThread): DraftAttachment[] | undefined {
  const out: DraftAttachment[] = [];
  for (const msg of thread.messages) {
    for (const att of msg.attachments || []) {
      out.push({
        messageId: msg.id,
        attachmentId: att.id,
        filename: att.filename,
        mimeType: att.mimeType,
        size: att.size,
        isFromOriginal: true,
      });
    }
  }
  return out.length ? out : undefined;
}

function referencesChain(thread: EmailThread): string | undefined {
  const refs = thread.messages.map((m) => m.messageId).filter((id): id is string => !!id);
  return refs.length ? refs.join(' ') : undefined;
}

function sanitiseBody(body: string, type: EmailDraftType): string {
  if (type !== 'forward') return body;
  return body.replace(/\n*-{5,}\s*Forwarded message\s*-{5,}[\s\S]*$/i, '').trim();
}

interface Recipients {
  to: string[];
  cc?: string[];
  bcc?: string[];
}

function recipientsFor(args: DraftArgs, type: EmailDraftType, thread: EmailThread | undefined, userEmail: string | undefined): Recipients {
  let to = splitAddresses(args.to);
  let cc = splitAddresses(args.cc);
  const bcc = splitAddresses(args.bcc);
  const last = thread?.messages[thread.messages.length - 1];
  if (type === 'reply' && thread && last) {
    const explicitCc = args.cc !== undefined;
    if (to.length <= 1 && !explicitCc) {
      const all = computeReplyAllRecipients(thread, last, userEmail);
      to = all.to;
      cc = all.cc;
    }
    if (to.length === 0) to = [last.replyTo || last.from.email];
  }
  return { to, cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined };
}

/** Builds a complete EmailDraft from model-provided args and the focus thread. */
export function buildDraft(args: DraftArgs, thread: EmailThread | undefined, userEmail: string | undefined): EmailDraft {
  const type = normaliseType(args.type, !!thread);
  const last = thread?.messages[thread.messages.length - 1];
  const threaded = (type === 'reply' || type === 'forward') && !!thread && !!last;
  const recipients = recipientsFor(args, type, thread, userEmail);
  return {
    threadId: threaded ? thread?.id : undefined,
    ...recipients,
    subject: subjectFor(type, args.subject, threaded ? thread : undefined),
    body: sanitiseBody(args.body || '', type),
    quotedContent: threaded && thread ? (type === 'reply' ? buildReplyQuote(thread) : buildForwardQuote(thread)) : undefined,
    type,
    inReplyTo: type === 'reply' && threaded ? last?.messageId : undefined,
    references: threaded && thread ? referencesChain(thread) : undefined,
    attachments: type === 'forward' && threaded && thread ? forwardAttachments(thread) : undefined,
  };
}

export interface DraftPatch {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
}

/** Applies a partial field patch (model or user) to an existing draft. */
export function applyDraftPatch(draft: EmailDraft, patch: DraftPatch): EmailDraft {
  const next: EmailDraft = { ...draft };
  if (patch.to !== undefined) next.to = splitAddresses(patch.to);
  if (patch.cc !== undefined) next.cc = splitAddresses(patch.cc);
  if (patch.bcc !== undefined) next.bcc = splitAddresses(patch.bcc);
  if (patch.subject !== undefined) next.subject = patch.subject;
  if (patch.body !== undefined) next.body = patch.body;
  return next;
}
