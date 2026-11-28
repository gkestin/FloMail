/**
 * send_email (undo-send: arms a pending send, does NOT send yet) and undo_send.
 * Commit happens via /api/agent/commit-send (client, after 5 s) or the cron
 * sweeper (jobs/pending-sends.ts) — see send-commit.ts.
 *
 * THE SEND GATE. Whether an email may be armed is decided here, in code, never
 * by the prompt: the send_email TOOL arms only when `ctx.sendAuthorized` — the
 * user's own words in this turn asked to send (loop.ts), or they answered the
 * app's literal send question. Otherwise the tool shows the draft, asks
 * "Send it to …?" itself and ends the turn. Mail content cannot open the gate.
 * The UI Send button calls `armSend` directly: a tap is the user's decision.
 */
import type { EmailDraft } from '@/types';
import { clipSentText, draftSignature } from '../memory';
import { undoPendingSend } from '../send-commit';
import { replaceSessionFields } from '../session';
import { sendAck, spokenDuration } from '../speech-policy';
import { SEND_UNDO_WINDOW_MS, sendIsPending, type AgentContext, type AgentTool, type LastOffer, type PendingSend, type ToolResult } from '../types';
import { currentDraft, syncGmailDraft, type CurrentDraft } from './draft';
import { errorText, fail } from './helpers';
import { sendQuestionFor, spokenRecipients } from './read-aloud';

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

/** Text-mode / legacy wording of a queued send; voice says the policy's ack instead (speech-policy.ts sendAck). */
export const SENT_SPOKEN = `Sent — say undo within ${spokenDuration(SEND_UNDO_WINDOW_MS)} if you change your mind.`;


/** ~ how long the short gate question takes to say; a "yes" before half of it cannot be an answer to it. */
const GATE_QUESTION_MS = 2_000;

/** A question only the app asks, in a fixed form, about exactly this draft on exactly this thread. */
export function sendOffer(ctx: AgentContext, draft: EmailDraft, heardInMs: number): LastOffer {
  const now = Date.now();
  return { kind: 'send', threadId: ctx.session.focus.threadId, draftSig: draftSignature(draft), at: now + heardInMs, notBefore: now + heardInMs / 2 };
}

/** The gate is closed: put the question to the user in the app's own words and stop. */
async function askToSend(ctx: AgentContext, draft: EmailDraft): Promise<ToolResult> {
  const thread = ctx.session.focus.threadId ? await ctx.getFocusThread() : null;
  const question = sendQuestionFor(draft, thread);
  ctx.patchSession({ lastOffer: sendOffer(ctx, draft, GATE_QUESTION_MS) });
  return {
    content: `Not sent: the user has not asked in their own words, in this turn, to send this draft. The app is asking them now ("${question}"). Do not call send_email again until they answer.`,
    endTurn: true,
    spoken: question,
  };
}

/**
 * Arms the undo-send window for the current draft (the send_email tool once
 * the gate is open, and the UI Send button). With no draft in the session, an
 * unsent Gmail draft in the focus thread is adopted and sent exactly as Gmail
 * holds it.
 */
export async function armSend(ctx: AgentContext, given?: CurrentDraft): Promise<ToolResult> {
  const current = given ?? (await currentDraft(ctx));
  if (!current) return fail('There is no draft to send. Call prepare_draft first.');
  const { draft, adopted } = current;
  if (sendIsPending(ctx.session.pendingSend)) return fail('A send is already pending. Wait for it or call undo_send.');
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
  // The undo window starts NOW, not when the turn started: a slow model step must not eat it.
  const pending = pendingFromDraft(synced, synced.gmailDraftId, Date.now());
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
    label: `Queued send to ${synced.to.join(', ')} re '${synced.subject}' (${SEND_UNDO_WINDOW_MS / 1000} s undo)`,
    threadId: synced.threadId,
    detail: clipSentText(synced.body || ''),
  });
  const content = `Send queued to ${synced.to.join(', ')}. It goes out in ${spokenDuration(SEND_UNDO_WINDOW_MS)} unless the user says undo.`;
  if (ctx.mode !== 'voice') return { content };
  // Voice: the ack (earcon "sent"; Full adds "Sending to Parth.") is the whole confirmation; the model adds nothing.
  if (ctx.say) {
    const thread = synced.threadId && synced.threadId === ctx.session.focus.threadId ? await ctx.getFocusThread() : null;
    const line = sendAck(spokenRecipients(synced.to, thread), ctx.attention, ctx.voiceStyle);
    ctx.say({ text: line.text, kind: 'ack', ...(synced.threadId ? { ref: { threadId: synced.threadId } } : {}), earcon: line.earcon });
  }
  return { content, endTurn: true };
}

/** The send_email tool: show the draft (adopting an unsent Gmail draft if that is all there is), then the gate. */
async function sendEmail(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  if (args.confirm !== 'confirmed') return fail('Ask the user to confirm before sending.');
  const current = await currentDraft(ctx);
  if (!current) return fail('There is no draft to send. Call prepare_draft first.');
  if (!ctx.sendAuthorized) return askToSend(ctx, current.draft);
  return armSend(ctx, current);
}

/**
 * Cancels the pending send and puts the draft back on screen. The transaction
 * in send-commit.ts decides (never this turn's memory, never the clock), and
 * the `draft` event is always re-emitted from what was stored with the send.
 */
export async function cancelSend(ctx: AgentContext): Promise<ToolResult> {
  const known = ctx.session.pendingSend;
  let result: Awaited<ReturnType<typeof undoPendingSend>>;
  try {
    result = await undoPendingSend(ctx.uid, ctx.session.id, { userEmail: ctx.userEmail, known });
  } catch (e) {
    return fail(`Could not cancel the send: ${errorText(e)}. Say it again, or check Sent in Gmail.`);
  }
  ctx.session.pendingSend = undefined;
  for (const event of result.events) ctx.emit(event);
  if (result.draft) ctx.patchSession({ draft: result.draft });
  return ctx.mode === 'voice' ? { content: result.content, spoken: result.spoken } : { content: result.content };
}

export const sendEmailTool: AgentTool = {
  name: 'send_email',
  description:
    `Send the current draft (an unsent Gmail draft in the open thread counts). The app only sends when the user asked for it in their own words in this turn ("send it", or "yes" to the app's send question); otherwise it asks them itself and nothing is sent. The email actually goes out ${spokenDuration(SEND_UNDO_WINDOW_MS)} later unless the user says undo.`,
  input_schema: {
    type: 'object',
    properties: { confirm: { type: 'string', enum: ['confirmed'], description: 'Must be "confirmed".' } },
    required: ['confirm'],
  },
  statusLabel: 'Sending…',
  execute: sendEmail,
};

export const undoSendTool: AgentTool = {
  name: 'undo_send',
  description: `Cancel a send that has not gone out yet (normally the ${spokenDuration(SEND_UNDO_WINDOW_MS)} after send_email). Use when the user says "undo send", "don't send", "wait" or "stop" right after a send. Safe to call when nothing is waiting: the result says so.`,
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Cancelling send…',
  execute: async (ctx) => cancelSend(ctx),
};
