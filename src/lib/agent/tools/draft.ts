/**
 * Draft tools: prepare_draft, update_draft, discard_draft, get_draft_content.
 * The session owns the draft; the Gmail draft is created/updated so nothing is
 * lost, and the screen renders from `draft` events.
 *
 * An unsent Gmail draft that already sits in the focus thread is ADOPTED when
 * the session has none (docs/VOICE-V3.md §6.5): update_draft, send_email,
 * get_draft_content and read_draft_aloud all work on it, the card appears and
 * a notice says "Restored your unsent draft".
 */
import type { DraftAttachment, EmailDraft } from '@/types';
import { mailOf, type FullGmailDraft } from '../mail-backend';
import { isDraftMessage } from '../prompt';
import { ADDED_FIELD, applyDraftPatch, buildDraft, keepAdded, withAdded, type DraftArgs, type DraftPatch } from '../draft-builder';
import { attachRefsFromGmailDraft, draftForStorage, needsAttachmentFetch } from '../draft-storage';
import type { AgentContext, AgentTool, ToolResult } from '../types';
import { isBrief } from '../speech-policy';
import { draftedNote, updatedNote } from '../notes';
import { plainLabel } from '../text';
import { nameFor } from './read-aloud';
import { currentThread, currentThreadId, describeThread, errorText, fail, ok, stringArg } from './helpers';

/**
 * Attachments that reference a message (a forward's originals, an adopted
 * Gmail draft's files) need their bytes before the MIME is rebuilt. If one
 * cannot be fetched the save FAILS: rebuilding without it would silently drop
 * the file from the draft — and from the email that is then sent.
 */
async function withAttachmentData(ctx: AgentContext, draft: EmailDraft): Promise<EmailDraft> {
  if (!draft.attachments?.some(needsAttachmentFetch)) return draft;
  const attachments = await Promise.all(
    draft.attachments.map(async (a): Promise<DraftAttachment> => {
      if (!needsAttachmentFetch(a) || !a.messageId || !a.attachmentId) return a;
      try {
        return { ...a, data: await mailOf(ctx).drafts.attachment(a.messageId, a.attachmentId) };
      } catch (e) {
        throw new Error(`the attachment "${a.filename}" could not be carried over (${errorText(e)})`);
      }
    }),
  );
  return { ...draft, attachments };
}

/**
 * Creates or updates the Gmail draft; returns the draft with gmailDraftId set
 * and attachment bytes dropped (Gmail holds them; the session must not).
 */
export async function syncGmailDraft(ctx: AgentContext, draft: EmailDraft): Promise<EmailDraft> {
  const complete = await withAttachmentData(ctx, draft);
  const id = complete.gmailDraftId
    ? await mailOf(ctx).drafts.update(complete.gmailDraftId, complete)
    : await mailOf(ctx).drafts.create(complete);
  let attachments = complete.attachments;
  if (attachments?.length) {
    // Re-point attachments at the parts of the saved draft so the bytes can be dropped here.
    const refs = await mailOf(ctx).drafts.attachmentRefs(id).catch((e) => {
      console.warn('[draft] could not read draft attachment refs', errorText(e));
      return [];
    });
    attachments = attachRefsFromGmailDraft(attachments, refs);
  }
  return draftForStorage({ ...complete, attachments, gmailDraftId: id });
}

function setDraft(ctx: AgentContext, draft: EmailDraft): void {
  ctx.session.draft = draft;
  ctx.patchSession({ draft });
  ctx.emit({ type: 'draft', draft });
}

/** Pure: a Gmail draft as the session's draft. Attachments point at the parts inside the saved draft. */
export function draftFromGmail(found: FullGmailDraft, refs: Array<{ messageId: string; attachmentId: string; filename: string; mimeType: string; size: number }>): EmailDraft {
  return {
    threadId: found.threadId,
    to: found.to,
    cc: found.cc?.length ? found.cc : undefined,
    bcc: found.bcc?.length ? found.bcc : undefined,
    subject: found.subject,
    body: found.body,
    type: found.type,
    inReplyTo: found.inReplyTo,
    references: found.references,
    attachments: refs.length ? refs.map((r) => ({ ...r })) : undefined,
    gmailDraftId: found.id,
  };
}

export interface CurrentDraft {
  draft: EmailDraft;
  /** True when it was just picked up from Gmail (it is exactly what Gmail holds: no re-sync needed before sending). */
  adopted: boolean;
}

/**
 * The session's draft, or — when there is none — the unsent Gmail draft of the
 * focus thread, adopted on the spot. Gmail is only asked when the thread shows
 * a [DRAFT] message, so the common "no draft anywhere" case costs nothing.
 */
export async function currentDraft(ctx: AgentContext): Promise<CurrentDraft | null> {
  if (ctx.session.draft) return { draft: ctx.session.draft, adopted: false };
  const threadId = currentThreadId(ctx);
  if (!threadId) return null;
  const thread = await currentThread(ctx);
  if (!thread?.messages.some(isDraftMessage)) return null;
  try {
    const found = await mailOf(ctx).drafts.forThread(threadId);
    if (!found) return null;
    const refs = await mailOf(ctx).drafts.attachmentRefs(found.id).catch(() => []);
    const draft = draftFromGmail(found, refs);
    setDraft(ctx, draft);
    ctx.emit({ type: 'notice', text: 'Restored your unsent draft' });
    ctx.log({ kind: 'draft', label: `Picked up the unsent Gmail draft to ${draft.to.join(', ') || '(no recipient yet)'}`, threadId });
    return { draft, adopted: true };
  } catch (e) {
    console.warn('[draft] could not adopt the Gmail draft', errorText(e));
    return null;
  }
}

export function clearDraft(ctx: AgentContext, reason: 'discarded' | 'sent' | 'replaced' | 'deleted'): void {
  ctx.session.draft = undefined;
  ctx.patchSession({ draft: undefined });
  ctx.emit({ type: 'draft_cleared', reason });
}

function draftArgs(args: Record<string, unknown>): DraftArgs {
  return {
    type: stringArg(args, 'type'),
    to: stringArg(args, 'to'),
    cc: stringArg(args, 'cc'),
    bcc: stringArg(args, 'bcc'),
    subject: stringArg(args, 'subject'),
    body: stringArg(args, 'body'),
  };
}

/** The draft is on screen but Gmail does not have this version: it cannot be sent until a save succeeds. Never silent. */
function notSavedNote(e: unknown): string {
  return ` BUT it could not be saved to Gmail: ${errorText(e)}. It cannot be sent like this — tell the user exactly that.`;
}

function summarise(draft: EmailDraft): string {
  const cc = draft.cc?.length ? ` CC: ${draft.cc.join(', ')}.` : '';
  return `Draft ready (${draft.type}). To: ${draft.to.join(', ')}.${cc} Subject: ${draft.subject}. The draft card is on screen${draft.gmailDraftId ? ' and saved in Gmail' : ''}.`;
}

async function prepareDraft(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const a = draftArgs(args);
  if (!a.body?.trim()) return fail('prepare_draft needs a body.');
  // "Reply to it" = the email the user was looking at (voice.displayedThreadId), like every thread action.
  const thread = await currentThread(ctx, args);
  const type = a.type === 'new' ? 'new' : a.type;
  const previous = ctx.session.draft;
  // The phrases the user did not say (§11.5): only exact substrings of the body survive.
  let draft = buildDraft({ ...a, type }, type === 'new' ? undefined : thread || undefined, ctx.userEmail);
  draft = withAdded(draft, keepAdded(draft.body, args.added));
  if (draft.to.length === 0) return fail('No recipient. Provide "to".');
  if (previous) {
    ctx.emit({ type: 'draft_cleared', reason: 'replaced' });
    if (previous.gmailDraftId && previous.threadId === draft.threadId) draft.gmailDraftId = previous.gmailDraftId;
  }
  let unsaved = '';
  try {
    draft = await syncGmailDraft(ctx, draft);
  } catch (e) {
    console.warn('[prepare_draft] Gmail draft sync failed', errorText(e));
    unsaved = notSavedNote(e);
  }
  setDraft(ctx, draft);
  ctx.log({ kind: 'draft', label: `Drafted a ${draft.type} to ${draft.to.join(', ')}${thread ? ` re ${describeThread(thread)}` : ''}`, threadId: draft.threadId });
  return { ...ok(`${summarise(draft)}${unsaved}${presentNext(ctx)}`), note: draftedNote(draft, firstNameOf(thread)) };
}

/** Voice: the draft is presented (read from the top, then "Send it to …?") by the read-aloud tool, never by the model's own words. */
function presentNext(ctx: AgentContext): string {
  return ctx.mode === 'voice' ? ' Next: call the read-aloud tool for the draft — it reads the draft aloud and asks the send question; say nothing yourself.' : '';
}

/** A recipient as a note names them: the first name the thread knows, else the mailbox name. */
function firstNameOf(thread: import('@/types').EmailThread | null): (address: string) => string {
  return (address) => plainLabel(nameFor(address, thread)).split(/\s+/)[0] || address.split('@')[0];
}

async function updateDraft(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const current = (await currentDraft(ctx))?.draft;
  if (!current) return fail('There is no draft to update. Call prepare_draft first.');
  const patch: DraftPatch = {
    to: stringArg(args, 'to'),
    cc: stringArg(args, 'cc'),
    bcc: stringArg(args, 'bcc'),
    subject: stringArg(args, 'subject'),
    body: stringArg(args, 'body'),
  };
  if (Object.values(patch).every((v) => v === undefined)) return fail('update_draft needs at least one field (to, cc, bcc, subject, body).');
  // The AI-added phrases still in the body, plus the ones this edit adds (§11.5).
  let next = applyDraftPatch(current, patch);
  next = withAdded(next, keepAdded(next.body, [...(current.added ?? []), ...(Array.isArray(args.added) ? args.added : [])]));
  if (next.to.length === 0) return fail('A draft needs at least one recipient.');
  let unsaved = '';
  try {
    next = await syncGmailDraft(ctx, next);
  } catch (e) {
    console.warn('[update_draft] Gmail draft sync failed', errorText(e));
    unsaved = notSavedNote(e);
  }
  setDraft(ctx, next);
  ctx.draftRevision = { before: current };
  const changed = Object.entries(patch).filter(([, v]) => v !== undefined).map(([k]) => k).join(', ');
  ctx.log({ kind: 'draft', label: `Updated the draft (${changed})`, threadId: next.threadId });
  const thread = next.threadId ? await ctx.getThread(next.threadId).catch(() => null) : null;
  return { ...ok(`Draft updated (${changed}). ${summarise(next)}${unsaved}${presentNext(ctx)}`), note: updatedNote(current, next, firstNameOf(thread)) };
}

async function discardDraft(ctx: AgentContext): Promise<ToolResult> {
  const current = ctx.session.draft;
  if (!current) return fail('There is no draft to discard.');
  if (current.gmailDraftId) {
    try {
      await mailOf(ctx).drafts.remove(current.gmailDraftId);
    } catch (e) {
      console.warn('[discard_draft] Gmail delete failed', errorText(e));
    }
  }
  clearDraft(ctx, 'discarded');
  ctx.log({ kind: 'draft', label: `Discarded the draft to ${current.to.join(', ')}`, threadId: current.threadId });
  // Voice: the draft block leaving the card is the confirmation when the user can see it; listening only, one sentence.
  if (ctx.mode === 'voice') return { content: 'Draft discarded. Nothing was sent.', endTurn: true, ...(isBrief(ctx.attention) ? {} : { spoken: 'Discarded the draft.' }) };
  return ok('Draft discarded. Nothing was sent.');
}

async function getDraftContent(ctx: AgentContext): Promise<ToolResult> {
  const d = (await currentDraft(ctx))?.draft;
  if (!d) return fail('There is no draft right now.');
  const cc = d.cc?.length ? `\nCC: ${d.cc.join(', ')}` : '';
  return ok(`To: ${d.to.join(', ')}${cc}\nSubject: ${d.subject}\n\n${d.body}`);
}

const DRAFT_FIELDS = {
  to: { type: 'string', description: 'Comma-separated recipient email addresses.' },
  cc: { type: 'string', description: 'Comma-separated CC addresses. Pass "" to force no CC (overrides Reply All).' },
  bcc: { type: 'string', description: 'Comma-separated BCC addresses.' },
  subject: { type: 'string', description: 'Subject line. "Re: …" for replies, "Fwd: …" for forwards.' },
  body: {
    type: 'string',
    description: 'The new message text only. Quoted / forwarded content is added automatically — never include "---------- Forwarded message ----------" or the original text.',
  },
  added: ADDED_FIELD,
} as const;

export const prepareDraftTool: AgentTool = {
  name: 'prepare_draft',
  description:
    'Create an email draft for the user to review. While a thread is open and the user wants to write/respond/answer/tell them/write back, use type="reply" (the word "reply" need not appear). type="forward" only when they say forward; type="new" only for a fresh email to someone outside the thread. Replaces any existing draft.',
  input_schema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['reply', 'forward', 'new'], description: 'Default "reply" when a thread is open.' },
      ...DRAFT_FIELDS,
    },
    required: ['type', 'to', 'subject', 'body'],
  },
  statusLabel: 'Drafting…',
  execute: prepareDraft,
};

export const updateDraftTool: AgentTool = {
  name: 'update_draft',
  description: 'Edit the current draft in place (an unsent Gmail draft in the open thread counts). Pass only the fields that change (e.g. body for "make it shorter", to/cc for recipients). Use prepare_draft for a full rewrite.',
  input_schema: { type: 'object', properties: { ...DRAFT_FIELDS }, required: [] },
  statusLabel: 'Updating draft…',
  execute: updateDraft,
};

export const discardDraftTool: AgentTool = {
  name: 'discard_draft',
  description: 'Discard the current draft (also deletes it from Gmail drafts). Use when the user says cancel, discard, throw it away, never mind.',
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Discarding draft…',
  execute: discardDraft,
};

export const getDraftContentTool: AgentTool = {
  name: 'get_draft_content',
  description: 'Return the exact text of the current draft (as edited on screen) for your own reasoning. To read a draft out loud in voice mode use read_draft_aloud instead.',
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Reading draft…',
  readOnly: true,
  execute: async (ctx) => getDraftContent(ctx),
};
