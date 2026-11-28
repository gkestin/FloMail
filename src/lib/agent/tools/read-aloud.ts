/**
 * Voice read-aloud (docs/VOICE-V3.md §6.1): the app speaks the SOURCE text.
 *
 * read_email_aloud / read_draft_aloud emit one `speak` event per paragraph —
 * quotes and signatures stripped, attachments announced — and end the turn.
 * The model is told only "Reading N words aloud": zero output tokens,
 * guaranteed verbatim, interruptible between paragraphs, and the screen can
 * highlight the part being read (`ref`). Voice mode only; get_email_content /
 * get_draft_content stay for the model's own reasoning.
 */
import type { EmailDraft, EmailMessage, EmailThread } from '@/types';
import { displayName } from '@/lib/intelligence/heuristics';
import { sentMessages } from '../intro-text';
import { messageBodyText } from '../prompt';
import { splitParagraphs, stripQuotedAndSignature, wordCount } from '../text';
import type { AgentContext, AgentTool, SpeakKind, ToolResult } from '../types';
import { currentDraft } from './draft';
import { describeThread, fail, isToolResult, requireFocusThread, stringArg } from './helpers';

/** Hard stop for one read-aloud (≈ 12 minutes of speech); the rest stays on screen. */
const MAX_READ_CHARS = 12_000;
export const SEND_OR_CHANGE = 'Send it, or change something?';

export interface SpokenPart {
  text: string;
  kind: SpeakKind;
}

/** Pure: what is spoken for one message — its paragraphs, then one line per attachment. */
export function messageParts(message: Pick<EmailMessage, 'body' | 'bodyHtml' | 'attachments'>): string[] {
  const body = stripQuotedAndSignature(messageBodyText(message as EmailMessage)).trim();
  const attachments = (message.attachments || []).map((a) => `Attachment: ${a.filename}.`);
  return [...splitParagraphs(body), ...attachments];
}

export type Which = 'latest' | 'all' | 'first';

/** Pure: which messages a read covers. Unsent drafts inside the thread are never read as mail. */
export function pickMessages(thread: EmailThread, which: Which, messageId?: string): EmailMessage[] {
  const messages = sentMessages(thread);
  if (messageId) {
    const byId = messages.find((m) => m.id === messageId);
    return byId ? [byId] : [];
  }
  if (which === 'all') return messages;
  if (which === 'first') return messages.slice(0, 1);
  return messages.slice(-1);
}

function parseWhich(value: string | undefined): Which {
  return value === 'all' || value === 'first' ? value : 'latest';
}

interface ReadTotals {
  words: number;
  parts: number;
  truncated: boolean;
}

/** Emits the parts of one message as `speak {kind:'email'}` events; returns false once the size cap is hit. */
function speakMessage(ctx: AgentContext, thread: EmailThread, message: EmailMessage, totals: ReadTotals, budget: { chars: number }, label?: string): boolean {
  const parts = messageParts(message);
  for (let i = 0; i < parts.length; i++) {
    if (budget.chars - parts[i].length < 0 && totals.parts > 0) {
      totals.truncated = true;
      return false;
    }
    budget.chars -= parts[i].length;
    ctx.emit({
      type: 'speak',
      text: parts[i],
      kind: 'email',
      ref: { threadId: thread.id, messageId: message.id, part: i, parts: parts.length },
      ...(i === 0 && label ? { label } : {}),
    });
    totals.words += wordCount(parts[i]);
    totals.parts += 1;
  }
  return true;
}

async function readEmailAloud(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const thread = await requireFocusThread(ctx);
  if (isToolResult(thread)) return thread;
  const which = parseWhich(stringArg(args, 'which'));
  const messageId = stringArg(args, 'message_id');
  const picked = pickMessages(thread, which, messageId);
  if (!picked.length) return fail(messageId ? `No message ${messageId} in this thread.` : 'This thread has no messages to read.');
  const totals: ReadTotals = { words: 0, parts: 0, truncated: false };
  const budget = { chars: MAX_READ_CHARS };
  for (const message of picked) {
    const who = displayName(message.from);
    // Several messages: say whose turn it is. One message: the intro already did.
    if (picked.length > 1) ctx.emit({ type: 'speak', text: `From ${who}:`, kind: 'canned' });
    if (!speakMessage(ctx, thread, message, totals, budget, `Reading ${who}'s message`)) break;
  }
  if (!totals.parts) {
    return { content: 'The message has no readable text (it may be images only). Told the user.', endTurn: true, spoken: 'There is no readable text in this one — it may be all images.' };
  }
  if (totals.truncated) ctx.emit({ type: 'speak', text: 'That is the first part of a long message; the rest is on screen.', kind: 'canned' });
  const scope = picked.length > 1 ? `${picked.length} messages` : which === 'first' ? 'the first message' : 'the latest message';
  ctx.log({ kind: 'read', label: `Read ${scope} of ${describeThread(thread)} aloud (${totals.words} words)`, threadId: thread.id });
  return {
    content: `Reading ${totals.words} words aloud (${scope}, word for word from the source${totals.truncated ? '; cut at the length limit' : ''}); the user can interrupt.`,
    endTurn: true,
  };
}

/** How to say a recipient: the name the thread knows them by (any message that names them), else the mailbox name. */
function nameFor(address: string, thread: EmailThread | null): string {
  const lower = address.toLowerCase();
  const seen = thread ? [...thread.messages.flatMap((m) => [m.from, ...m.to, ...(m.cc || [])]), ...thread.participants] : [];
  const named = seen.find((p) => p.email.toLowerCase() === lower && p.name?.trim());
  return named ? displayName(named) : address.split('@')[0];
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] || 'nobody yet';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Pure: what is spoken for a draft — who it goes to (the safety check before a send), then the body. */
export function draftParts(draft: EmailDraft, thread: EmailThread | null): string[] {
  const to = joinNames(draft.to.map((a) => nameFor(a, thread)));
  const cc = draft.cc?.length ? `, copying ${joinNames(draft.cc.map((a) => nameFor(a, thread)))}` : '';
  const subject = draft.type === 'reply' ? '' : ` Subject: ${draft.subject}.`;
  const attachments = (draft.attachments || []).map((a) => `Attachment: ${a.filename}.`);
  return [`To ${to}${cc}.${subject}`, ...splitParagraphs((draft.body || '').trim()), ...attachments];
}

async function readDraftAloud(ctx: AgentContext): Promise<ToolResult> {
  const current = await currentDraft(ctx);
  if (!current) return fail('There is no draft right now. Call prepare_draft first.');
  const thread = ctx.session.focus.threadId ? await ctx.getFocusThread() : null;
  const parts = draftParts(current.draft, thread);
  parts.forEach((text, i) => {
    ctx.emit({
      type: 'speak',
      text,
      kind: 'draft',
      ref: { threadId: current.draft.threadId, part: i, parts: parts.length },
      ...(i === 0 ? { label: 'Reading your draft' } : {}),
    });
  });
  const words = parts.reduce((n, p) => n + wordCount(p), 0);
  ctx.patchSession({ lastOffer: { kind: 'send', threadId: current.draft.threadId, at: ctx.now.getTime() } });
  return {
    content: `Reading the draft aloud (${words} words, word for word), then asking "${SEND_OR_CHANGE}". The user can interrupt.`,
    endTurn: true,
    spoken: SEND_OR_CHANGE,
  };
}

export const readEmailAloudTool: AgentTool = {
  name: 'read_email_aloud',
  description:
    'Read the open email out loud, word for word. The app speaks the source text itself (quoted replies and signatures removed, attachments announced) and the screen highlights the part being read; you do not get the text and must not repeat it. Ends your turn. Use for "read it", "read it to me", "what does it say exactly". For a summary or a question about the content use get_email_content instead.',
  input_schema: {
    type: 'object',
    properties: {
      which: { type: 'string', enum: ['latest', 'all', 'first'], description: 'Which message(s): the latest (default), all in order, or the first.' },
      message_id: { type: 'string', description: 'A specific message id from the thread block (overrides `which`).' },
    },
    required: [],
  },
  statusLabel: 'Reading it to you…',
  modes: ['voice'],
  execute: readEmailAloud,
};

export const readDraftAloudTool: AgentTool = {
  name: 'read_draft_aloud',
  description:
    'Read the current draft out loud, word for word (recipients first, then the body as it is on screen), and ask "Send it, or change something?". The app speaks it; you do not repeat it. Ends your turn. Call it after prepare_draft / update_draft and for "read it back". An unsent Gmail draft in the open thread counts as the current draft.',
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Reading your draft…',
  modes: ['voice'],
  execute: async (ctx) => readDraftAloud(ctx),
};
