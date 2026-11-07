/**
 * Draft tools: prepare_draft, update_draft, discard_draft, get_draft_content.
 * The session owns the draft; the Gmail draft is created/updated so nothing is
 * lost, and the screen renders from `draft` events.
 */
import type { DraftAttachment, EmailDraft } from '@/types';
import { createGmailDraft, deleteGmailDraft, getAttachment, getDraftAttachmentRefs, updateGmailDraft } from '@/lib/gmail';
import { applyDraftPatch, buildDraft, type DraftArgs, type DraftPatch } from '../draft-builder';
import { attachRefsFromGmailDraft, draftForStorage, needsAttachmentFetch } from '../draft-storage';
import type { AgentContext, AgentTool, ToolResult } from '../types';
import { describeThread, errorText, fail, ok, stringArg } from './helpers';

/** Forwarded attachments reference the original message; fetch their bytes before the MIME build. */
async function withAttachmentData(ctx: AgentContext, draft: EmailDraft): Promise<EmailDraft> {
  if (!draft.attachments?.some(needsAttachmentFetch)) return draft;
  const attachments = await Promise.all(
    draft.attachments.map(async (a) => {
      if (!needsAttachmentFetch(a) || !a.messageId || !a.attachmentId) return a;
      try {
        return { ...a, data: await getAttachment(ctx.accessToken, a.messageId, a.attachmentId) };
      } catch (e) {
        console.warn('[draft] attachment fetch failed, skipping', a.filename, errorText(e));
        return null;
      }
    }),
  );
  return { ...draft, attachments: attachments.filter((a): a is DraftAttachment => a !== null) };
}

/**
 * Creates or updates the Gmail draft; returns the draft with gmailDraftId set
 * and attachment bytes dropped (Gmail holds them; the session must not).
 */
export async function syncGmailDraft(ctx: AgentContext, draft: EmailDraft): Promise<EmailDraft> {
  const complete = await withAttachmentData(ctx, draft);
  const id = complete.gmailDraftId
    ? await updateGmailDraft(ctx.accessToken, complete.gmailDraftId, complete)
    : await createGmailDraft(ctx.accessToken, complete);
  let attachments = complete.attachments;
  if (attachments?.length) {
    // Re-point attachments at the parts of the saved draft so the bytes can be dropped here.
    const refs = await getDraftAttachmentRefs(ctx.accessToken, id).catch((e) => {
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

function summarise(draft: EmailDraft): string {
  const cc = draft.cc?.length ? ` CC: ${draft.cc.join(', ')}.` : '';
  return `Draft ready (${draft.type}). To: ${draft.to.join(', ')}.${cc} Subject: ${draft.subject}. The draft card is on screen${draft.gmailDraftId ? ' and saved in Gmail' : ''}.`;
}

async function prepareDraft(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const a = draftArgs(args);
  if (!a.body?.trim()) return fail('prepare_draft needs a body.');
  const thread = ctx.session.focus.threadId ? await ctx.getFocusThread() : null;
  const type = a.type === 'new' ? 'new' : a.type;
  const previous = ctx.session.draft;
  let draft = buildDraft({ ...a, type }, type === 'new' ? undefined : thread || undefined, ctx.userEmail);
  if (draft.to.length === 0) return fail('No recipient. Provide "to".');
  if (previous) {
    ctx.emit({ type: 'draft_cleared', reason: 'replaced' });
    if (previous.gmailDraftId && previous.threadId === draft.threadId) draft.gmailDraftId = previous.gmailDraftId;
  }
  try {
    draft = await syncGmailDraft(ctx, draft);
  } catch (e) {
    console.warn('[prepare_draft] Gmail draft sync failed', errorText(e));
  }
  setDraft(ctx, draft);
  ctx.log({ kind: 'draft', label: `Drafted a ${draft.type} to ${draft.to.join(', ')}${thread ? ` re ${describeThread(thread)}` : ''}`, threadId: draft.threadId });
  return ok(summarise(draft));
}

async function updateDraft(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const current = ctx.session.draft;
  if (!current) return fail('There is no draft to update. Call prepare_draft first.');
  const patch: DraftPatch = {
    to: stringArg(args, 'to'),
    cc: stringArg(args, 'cc'),
    bcc: stringArg(args, 'bcc'),
    subject: stringArg(args, 'subject'),
    body: stringArg(args, 'body'),
  };
  if (Object.values(patch).every((v) => v === undefined)) return fail('update_draft needs at least one field (to, cc, bcc, subject, body).');
  let next = applyDraftPatch(current, patch);
  if (next.to.length === 0) return fail('A draft needs at least one recipient.');
  try {
    next = await syncGmailDraft(ctx, next);
  } catch (e) {
    console.warn('[update_draft] Gmail draft sync failed', errorText(e));
  }
  setDraft(ctx, next);
  const changed = Object.entries(patch).filter(([, v]) => v !== undefined).map(([k]) => k).join(', ');
  ctx.log({ kind: 'draft', label: `Updated the draft (${changed})`, threadId: next.threadId });
  return ok(`Draft updated (${changed}). ${summarise(next)}`);
}

async function discardDraft(ctx: AgentContext): Promise<ToolResult> {
  const current = ctx.session.draft;
  if (!current) return fail('There is no draft to discard.');
  if (current.gmailDraftId) {
    try {
      await deleteGmailDraft(ctx.accessToken, current.gmailDraftId);
    } catch (e) {
      console.warn('[discard_draft] Gmail delete failed', errorText(e));
    }
  }
  clearDraft(ctx, 'discarded');
  ctx.log({ kind: 'draft', label: `Discarded the draft to ${current.to.join(', ')}`, threadId: current.threadId });
  return ok('Draft discarded. Nothing was sent.');
}

function getDraftContent(ctx: AgentContext): ToolResult {
  const d = ctx.session.draft;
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
  description: 'Edit the current draft in place. Pass only the fields that change (e.g. body for "make it shorter", to/cc for recipients). Use prepare_draft for a full rewrite.',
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
  description: 'Return the exact text of the current draft (as edited on screen). In voice mode ALWAYS call this after prepare_draft/update_draft and read it back verbatim.',
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Reading draft…',
  execute: async (ctx) => getDraftContent(ctx),
};
