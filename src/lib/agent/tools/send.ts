/**
 * send_email (undo-send: arms a pending send, does NOT send yet) and undo_send.
 * Commit happens via /api/agent/commit-send (client, after 5 s) or the cron
 * sweeper (jobs/pending-sends.ts) — see send-commit.ts.
 */
import type { EmailDraft } from '@/types';
import { cancelPendingSendTx } from '../send-commit';
import { replaceSessionFields } from '../session';
import { SEND_UNDO_WINDOW_MS, type AgentContext, type AgentTool, type PendingSend, type ToolResult } from '../types';
import { clipSentText } from '../memory';
import { currentDraft, syncGmailDraft } from './draft';
import { errorText, fail, voiceResult } from './helpers';

function pendingFromDraft(draft: EmailDraft, draftId: string, now: number): PendingSend {
  return {
    draftId,
    threadId: draft.threadId,
    to: draft.to,
    subject: draft.subject,
    commitAt: now + SEND_UNDO_WINDOW_MS,
    createdAt: now,
  };
}

export const SENT_SPOKEN = 'Sent — say undo within five seconds if you change your mind.';

/**
 * Arms the undo-send window for the current draft (shared with the UI Send
 * button). With no draft in the session, an unsent Gmail draft in the focus
 * thread is adopted and sent exactly as Gmail holds it.
 */
export async function armSend(ctx: AgentContext): Promise<ToolResult> {
  const current = await currentDraft(ctx);
  if (!current) return fail('There is no draft to send. Call prepare_draft first.');
  const { draft, adopted } = current;
  if (ctx.session.pendingSend && ctx.session.pendingSend.commitAt > ctx.now.getTime()) {
    return fail('A send is already pending. Wait for it or call undo_send.');
  }
  if (draft.to.length === 0) return fail('The draft has no recipient.');
  let synced: EmailDraft = draft;
  if (!adopted) {
    try {
      synced = await syncGmailDraft(ctx, draft);
    } catch (e) {
      return fail(`Could not save the draft to Gmail, so nothing was sent: ${errorText(e)}. The draft is still on screen.`);
    }
  }
  if (!synced.gmailDraftId) return fail('Gmail did not return a draft id; nothing was sent.');
  const pending = pendingFromDraft(synced, synced.gmailDraftId, ctx.now.getTime());
  // Write through BEFORE telling the screen: an Undo tap during this turn must find it,
  // and the sweeper must see it even if the rest of the turn fails to persist.
  try {
    await replaceSessionFields(ctx.uid, ctx.session.id, { pendingSend: pending, draft: synced });
  } catch (e) {
    return fail(`Could not arm the send (${errorText(e)}); nothing was sent. The draft is saved in Gmail and still on screen.`);
  }
  ctx.session.draft = synced;
  ctx.session.pendingSend = pending;
  ctx.patchSession({ draft: synced, pendingSend: pending });
  ctx.emit({ type: 'send_pending', pending });
  ctx.log({
    kind: 'send',
    label: `Queued send to ${synced.to.join(', ')} re '${synced.subject}' (5 s undo)`,
    threadId: synced.threadId,
    detail: clipSentText(synced.body || ''),
  });
  return voiceResult(ctx, `Send queued to ${synced.to.join(', ')}. It goes out in five seconds unless the user says undo.`, SENT_SPOKEN, false);
}

/**
 * Cancels the pending send and puts the draft back on screen. Atomic against
 * commit: the transaction refuses once a committer has claimed the send, and
 * the live document (not this turn's memory) decides whether one exists.
 */
export async function cancelSend(ctx: AgentContext): Promise<ToolResult> {
  const pending = ctx.session.pendingSend;
  let outcome: Awaited<ReturnType<typeof cancelPendingSendTx>>;
  try {
    outcome = await cancelPendingSendTx(ctx.uid, ctx.session.id, ctx.now.getTime());
  } catch (e) {
    return fail(`Could not cancel the send: ${errorText(e)}. Say it again, or check Sent in Gmail.`);
  }
  if (outcome === 'committing') {
    ctx.session.pendingSend = undefined;
    return { content: 'ERROR: Too late — that email was already being sent and has gone out. Offer to write a follow-up.', spoken: 'Too late — it already went out.' };
  }
  if (outcome === 'gone' || !pending) {
    ctx.session.pendingSend = undefined;
    return voiceResult(ctx, 'Nothing to undo: there is no pending send; it was already sent or cancelled. Check Sent in Gmail if unsure.', 'Nothing to undo — it already went out.', false);
  }
  ctx.session.pendingSend = undefined;
  ctx.patchSession({ pendingSend: undefined });
  ctx.emit({ type: 'send_cancelled', draftId: pending.draftId });
  if (ctx.session.draft) ctx.emit({ type: 'draft', draft: ctx.session.draft });
  ctx.log({ kind: 'send', label: `Undid the send to ${pending.to.join(', ')}`, threadId: pending.threadId });
  return voiceResult(ctx, 'Send cancelled. The draft is back on screen, still saved in Gmail.', 'Send cancelled — the draft is back on screen.', false);
}

export const sendEmailTool: AgentTool = {
  name: 'send_email',
  description: 'Send the current draft (an unsent Gmail draft in the open thread counts). Only after the user confirms. The email actually goes out five seconds later unless the user says undo.',
  input_schema: {
    type: 'object',
    properties: { confirm: { type: 'string', enum: ['confirmed'], description: 'Must be "confirmed".' } },
    required: ['confirm'],
  },
  statusLabel: 'Sending…',
  execute: async (ctx, args) => {
    if (args.confirm !== 'confirmed') return fail('Ask the user to confirm before sending.');
    return armSend(ctx);
  },
};

export const undoSendTool: AgentTool = {
  name: 'undo_send',
  description: 'Cancel a send that is still inside its five-second undo window. Use when the user says undo / wait / stop / don\'t send right after send_email.',
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Cancelling send…',
  execute: async (ctx) => cancelSend(ctx),
};
