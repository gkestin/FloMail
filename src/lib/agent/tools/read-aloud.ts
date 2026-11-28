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
import { draftSignature } from '../memory';
import { plainLabel, splitParagraphs, stripQuotedAndSignature, wordCount } from '../text';
import { paragraphsOf, sentencesOf } from '../read-plan';
import { changedSentences, isBrief, sendQuestion } from '../speech-policy';
import type { AgentContext, AgentTool, ToolResult } from '../types';
import { currentDraft } from './draft';
import { boolArg, describeThread, fail, isToolResult, requireTargetThread, stringArg } from './helpers';

/** At most this many spoken parts per call (each ≤ 900 characters); "keep reading" continues from there. */
export const MAX_PARTS_PER_READ = 40;
export const KEEP_READING_LINE = "That's the first part — say 'keep reading' for the rest.";
/** ~ speaking rate, to estimate when a read-back's closing question is heard. */
const MS_PER_WORD = 330;

/** Pure: what is spoken for one message — its paragraphs (never longer than 900 characters), then one line per attachment. */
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

export interface ReadPart {
  text: string;
  message: EmailMessage;
  /** Index within its message, and that message's total. */
  part: number;
  parts: number;
}

/** Pure: every part of the selected messages, in reading order. */
export function readPlan(messages: EmailMessage[]): ReadPart[] {
  return messages.flatMap((message) => {
    const texts = messageParts(message);
    return texts.map((text, part) => ({ text, message, part, parts: texts.length }));
  });
}

/** Pure: the slice one call speaks — at most 40 parts from `fromPart` — and where the next call resumes. */
export function readWindow(plan: ReadPart[], fromPart: number): { window: ReadPart[]; nextPart: number | null } {
  const start = Math.min(Math.max(0, Math.floor(fromPart) || 0), plan.length);
  const window = plan.slice(start, start + MAX_PARTS_PER_READ);
  const end = start + window.length;
  return { window, nextPart: end < plan.length ? end : null };
}

function fromPartArg(args: Record<string, unknown>): number {
  const value = typeof args.from_part === 'string' ? Number.parseInt(args.from_part, 10) : args.from_part;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function speakWindow(ctx: AgentContext, thread: EmailThread, window: ReadPart[], several: boolean): number {
  let words = 0;
  window.forEach((item, i) => {
    const who = displayName(item.message.from);
    const newMessage = i === 0 || window[i - 1].message.id !== item.message.id;
    // Several messages: say whose turn it is. One message: the intro already did.
    if (several && newMessage) ctx.emit({ type: 'speak', text: `From ${who}:`, kind: 'canned' });
    ctx.emit({
      type: 'speak',
      text: item.text,
      kind: 'email',
      ref: { threadId: thread.id, messageId: item.message.id, part: item.part, parts: item.parts },
      ...(i === 0 ? { label: `Reading ${who}'s message` } : {}),
    });
    words += wordCount(item.text);
  });
  return words;
}

async function readEmailAloud(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const thread = await requireTargetThread(ctx, args);
  if (isToolResult(thread)) return thread;
  const which = parseWhich(stringArg(args, 'which'));
  const messageId = stringArg(args, 'message_id');
  const picked = pickMessages(thread, which, messageId);
  if (!picked.length) return fail(messageId ? `No message ${messageId} in this thread.` : 'This thread has no messages to read.');
  const plan = readPlan(picked);
  if (!plan.length) {
    return { content: 'The message has no readable text (it may be images only). Told the user.', endTurn: true, spoken: 'There is no readable text in this one — it may be all images.' };
  }
  const fromPart = fromPartArg(args);
  const { window, nextPart } = readWindow(plan, fromPart);
  if (!window.length) return { content: 'Nothing left to read: that was the end of the message.', endTurn: true, spoken: 'That was the end of it.' };
  const words = speakWindow(ctx, thread, window, picked.length > 1);
  // Where "keep reading" resumes; cleared when the whole text has been handed to the speaker.
  ctx.patchSession({ readCursor: nextPart === null ? undefined : { threadId: thread.id, which, messageId, nextPart, at: Date.now() } });
  const scope = picked.length > 1 ? `${picked.length} messages` : which === 'first' ? 'the first message' : 'the latest message';
  ctx.log({ kind: 'read', label: `Read ${fromPart ? 'more of ' : ''}${scope} of ${describeThread(thread)} aloud (${words} words)`, threadId: thread.id });
  const more = nextPart === null ? '' : ` Stopped at part ${nextPart} of ${plan.length}; "keep reading" (read_email_aloud with from_part=${nextPart}) continues.`;
  return {
    content: `Reading ${words} words aloud (${scope}, word for word from the source); the user can interrupt.${more}`,
    endTurn: true,
    ...(nextPart === null ? {} : { spoken: KEEP_READING_LINE }),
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

/** "Sarah Chen and bob" — how a list of recipient addresses is said. */
export function spokenRecipients(addresses: string[], thread: EmailThread | null): string {
  return joinNames(addresses.map((a) => plainLabel(nameFor(a, thread))));
}

/** "Send it to Sarah Chen, copying Cara?" — the app's question; recipients are always said before a send (VOICE-UX §10). */
export function sendQuestionFor(draft: Pick<EmailDraft, 'to' | 'cc'>, thread: EmailThread | null): string {
  return sendQuestion(spokenRecipients(draft.to, thread), draft.cc?.length ? spokenRecipients(draft.cc, thread) : undefined);
}

/** Pure: the body of a draft as spoken — its paragraphs, then one line per attachment. */
export function draftBodyParts(draft: EmailDraft): string[] {
  const attachments = (draft.attachments || []).map((a) => `Attachment: ${a.filename}.`);
  return [...splitParagraphs((draft.body || '').trim()), ...attachments];
}

/** Pure: what is spoken for a draft read in full — who it goes to (the safety check before a send), then the body. */
export function draftParts(draft: EmailDraft, thread: EmailThread | null): string[] {
  const to = spokenRecipients(draft.to, thread);
  const cc = draft.cc?.length ? `, copying ${spokenRecipients(draft.cc, thread)}` : '';
  const subject = draft.type === 'reply' ? '' : ` Subject: ${draft.subject}.`;
  return [`To ${to}${cc}.${subject}`, ...draftBodyParts(draft)];
}

function bodySentences(body: string | undefined): string[] {
  return paragraphsOf((body || '').trim()).flatMap(sentencesOf);
}

/**
 * Pure: what presenting a draft says before the send question (docs/VOICE-UX.md §8.1):
 * after a voice revision only the changed sentences; a new draft is read when the
 * user is only listening (Full) and not read when they can see it (Brief); `read`
 * (the user asked to hear it) reads recipients and body in both modes.
 */
export function presentDraftParts(draft: EmailDraft, thread: EmailThread | null, how: { read: boolean; brief: boolean; before?: EmailDraft }): string[] {
  if (how.read) return draftParts(draft, thread);
  if (how.before) {
    const changed = changedSentences(bodySentences(how.before.body), bodySentences(draft.body));
    return changed.length ? [changed.join(' ')] : [];
  }
  return how.brief ? [] : draftBodyParts(draft);
}

async function readDraftAloud(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const current = await currentDraft(ctx);
  if (!current) return fail('There is no draft right now. Call prepare_draft first.');
  const thread = ctx.session.focus.threadId ? await ctx.getFocusThread() : null;
  const read = boolArg(args, 'read');
  const all = presentDraftParts(current.draft, thread, { read, brief: isBrief(ctx.attention), before: read ? undefined : ctx.draftRevision?.before });
  const parts = all.slice(0, MAX_PARTS_PER_READ);
  parts.forEach((text, i) => {
    ctx.emit({
      type: 'speak',
      text,
      kind: 'draft',
      ref: { threadId: current.draft.threadId, part: i, parts: all.length },
      ...(i === 0 ? { label: 'Reading your draft' } : {}),
    });
  });
  if (all.length > parts.length) ctx.emit({ type: 'speak', text: 'The rest of the draft is on screen.', kind: 'canned' });
  const question = sendQuestionFor(current.draft, thread);
  const words = parts.reduce((n, p) => n + wordCount(p), 0) + wordCount(question);
  // The app's own literal question, about exactly this draft: the only way a bare "yes" may send (types.ts LastOffer).
  const heardInMs = words * MS_PER_WORD;
  const now = Date.now();
  ctx.patchSession({ lastOffer: { kind: 'send', threadId: ctx.session.focus.threadId, draftSig: draftSignature(current.draft), at: now + heardInMs, notBefore: now + heardInMs / 2 } });
  const said = parts.length ? `Reading ${words} words of the draft aloud (word for word)` : 'The draft is on screen; nothing of it was read aloud';
  return {
    content: `${said}, then asking "${question}". The user can interrupt.`,
    endTurn: true,
    spoken: question,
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
      from_part: { type: 'integer', minimum: 0, description: 'Continue a long read from this part (the previous result names it). Use for "keep reading" / "go on".' },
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
    'Present the current draft and ask "Send it to …?" (always naming the recipients). Call it after prepare_draft / update_draft: the app decides how much to read (the whole draft when the user is only listening, just the changed words after an edit, nothing more when they can see it). For "read it back" / "read me the draft" pass read=true: recipients first, then the body word for word. The app speaks it; you do not repeat it. Ends your turn. An unsent Gmail draft in the open thread counts as the current draft.',
  input_schema: { type: 'object', properties: { read: { type: 'boolean', description: 'true when the user asked to hear the draft.' } }, required: [] },
  statusLabel: 'Reading your draft…',
  modes: ['voice'],
  execute: readDraftAloud,
};
