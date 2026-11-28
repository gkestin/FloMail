/**
 * Pending unsubscribe (docs/VOICE-TOOLS.md §5, §13.2, §14.1, §14.9).
 *
 * "Unsubscribe" (the user's own words — T5 gate — or the card's button) on an RFC 8058
 * one-click list: the email is archived at once (the card leaves like an archive), and
 * the request waits 10 s in the session's own `pendingUnsubscribe` field (written
 * through, like pendingSend) — pinned in the outcome slot, undoable. The client commits
 * at commitAt (POST /api/agent/commit-pending); a cron job (pending-unsubscribes) is the
 * backstop; both run commitPendingUnsubscribe (unsubscribe-commit.ts). The commit is
 * silent; only a failure is said and shown, and then the email comes back to the inbox.
 *
 * Never sends mail from the user's address (mailto: lists get an offer to archive their
 * mail instead); an https link without one-click is left to the user (a web page).
 * "Also archive the other 6" is offered at command time (offers.ts).
 */
import { mailOf } from '../mail-backend';
import { makeOffer } from '../offers';
import { replaceSessionFields, getSession } from '../session';
import { isBrief, numberWord, undoAck } from '../speech-policy';
import { plainLabel } from '../text';
import type { AgentContext, AgentTool, PendingActionView, ToolResult, UndoEntry } from '../types';
import { advanceAfterRemoval, arriveAt, continueInVoice, NO_ADVANCE, reinsertAfterCurrent, setFocus, unflag } from './focus';
import { errorText, fail, isToolResult, requireTargetThread, spokenFirstName } from './helpers';
import { recordAction, speakAck } from './record';
import { isJustLeft } from './actions';
import { turnSeed } from './results';

export const UNSUBSCRIBE_DELAY_MS = 10_000;

export interface PendingUnsubscribe {
  id: string;
  threadId: string;
  /** The https one-click URL from List-Unsubscribe. */
  url: string;
  sender: { name?: string; email: string };
  /** "Unsubscribing from Klarna". */
  label: string;
  /** How the sender is said ("Klarna"). */
  who: string;
  commitAt: number;
  createdAt: number;
  /** Other inbox emails from the sender (the offer made at command time). */
  alsoArchive?: number;
  /** The email was in the inbox and this archived it (cancel / failure put it back). */
  archived: boolean;
  committing?: boolean;
  committingAt?: number;
  attempts?: number;
  lastError?: string;
}

/** The parts of a List-Unsubscribe header (RFC 2369) and whether RFC 8058 one-click applies. */
export function parseUnsubscribe(header: string | undefined, post: string | undefined): { https?: string; mailto?: string; oneClick: boolean } {
  const uris = [...(header || '').matchAll(/<([^>]+)>/g)].map((m) => m[1].trim());
  const https = uris.find((u) => /^https:\/\//i.test(u));
  const mailto = uris.find((u) => /^mailto:/i.test(u));
  const oneClick = !!https && /List-Unsubscribe\s*=\s*One-Click/i.test(post || '');
  return { ...(https ? { https } : {}), ...(mailto ? { mailto } : {}), oneClick };
}

export function pendingView(p: PendingUnsubscribe): PendingActionView {
  return { id: p.id, kind: 'unsubscribe', threadId: p.threadId, label: p.label, commitAt: p.commitAt, ...(p.alsoArchive ? { alsoArchive: p.alsoArchive } : {}) };
}

function pendingId(seed: string): string {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) | 0;
  return `unsub-${(h >>> 0).toString(36)}`;
}

/** Inbox threads from `email` (for the "archive the others" offer). */
async function inboxFrom(ctx: AgentContext, email: string): Promise<string[]> {
  const page = await mailOf(ctx).search(`in:inbox from:(${email})`, { max: 50 }).catch(() => ({ messages: [] as { id: string; threadId: string }[], estimate: 0 }));
  return [...new Set(page.messages.map((m) => m.threadId))];
}

/** Offer to archive a sender's inbox mail (the answer when one-click is not possible). */
async function offerArchiveInstead(ctx: AgentContext, threadId: string, who: string, email: string, line: string): Promise<ToolResult> {
  const all = await inboxFrom(ctx, email);
  const ids = all.includes(threadId) || !all.length ? all : [threadId, ...all];
  if (!ids.length) return { content: `${line} (Nothing from them is in the inbox.)`, spoken: line.replace(/ — want me to.*$/, '.'), endTurn: true };
  makeOffer(ctx, { label: `Archive ${ids.length} from ${who}`, seed: `${threadId}|archive-instead`, run: { tool: 'archive_threads', args: { thread_ids: ids, who } } });
  return { content: `${line} The app offered to archive ${ids.length} email${ids.length === 1 ? '' : 's'} from them; a "yes" runs it.`, spoken: line, endTurn: true };
}

async function unsubscribeEmail(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const thread = await requireTargetThread(ctx, args);
  if (isToolResult(thread)) return thread;
  const messages = [...thread.messages].reverse();
  const last = messages.find((m) => m.listUnsubscribe) || messages[0];
  const who = spokenFirstName(thread);
  const sender = { ...(last?.from?.name ? { name: plainLabel(last.from.name) } : {}), email: last?.from?.email || '' };
  if (!last?.listUnsubscribe) return offerArchiveInstead(ctx, thread.id, who, sender.email, "There's no unsubscribe link — want me to archive their mail instead?");
  const parsed = parseUnsubscribe(last.listUnsubscribe, last.listUnsubscribePost);
  if (!parsed.oneClick || !parsed.https) {
    if (parsed.https) return { content: 'Their unsubscribe needs a web page; the link is in the email. Nothing was done.', spoken: 'Their unsubscribe needs a web page — the link is in the email.', endTurn: true };
    // mailto: only — never send mail from the user's address (§13.2).
    return offerArchiveInstead(ctx, thread.id, who, sender.email, `${who} only takes unsubscribes by email — want me to archive their mail instead?`);
  }
  const live = await getSession(ctx.uid, ctx.session.id).catch(() => null);
  const waiting = live?.pendingUnsubscribe as PendingUnsubscribe | undefined;
  if (waiting && !waiting.committing && waiting.commitAt + 60_000 > Date.now()) return fail(`An unsubscribe (${waiting.who}) is still waiting — try again in a few seconds.`);
  const others = (await inboxFrom(ctx, sender.email)).filter((id) => id !== thread.id);
  const wasInInbox = (thread.labels || []).includes('INBOX');
  if (wasInInbox) {
    try {
      await mailOf(ctx).archive(thread.id);
    } catch (e) {
      return { ...fail(`Could not archive it: ${errorText(e)}. Nothing was unsubscribed.`), retryable: true };
    }
    thread.labels = (thread.labels || []).filter((l) => l !== 'INBOX');
  }
  const now = Date.now();
  const pending: PendingUnsubscribe = {
    id: pendingId(`${ctx.session.id}|${thread.id}|${turnSeed(ctx)}`),
    threadId: thread.id,
    url: parsed.https,
    sender,
    label: `Unsubscribing from ${who}`,
    who,
    commitAt: now + UNSUBSCRIBE_DELAY_MS,
    createdAt: now,
    ...(others.length ? { alsoArchive: others.length } : {}),
    archived: wasInInbox,
  };
  // Written through before the screen hears of it: the commit endpoint and the cron job must find it.
  try {
    await replaceSessionFields(ctx.uid, ctx.session.id, { pendingUnsubscribe: pending });
  } catch (e) {
    if (wasInInbox) await mailOf(ctx).moveToInbox(thread.id).catch(() => undefined);
    return fail(`Could not hold the unsubscribe (${errorText(e)}); nothing was done.`);
  }
  ctx.session.pendingUnsubscribe = pending;
  ctx.emit({ type: 'pending_action', pending: pendingView(pending) });
  const full = !isBrief(ctx.attention);
  const offer = others.length ? ` Want me to archive the other ${numberWord(others.length)} from ${who} too?` : '';
  speakAck(ctx, thread.id, { text: full ? `Unsubscribing from ${who}.${offer}` : '', earcon: 'done' });
  ctx.log({ kind: 'unsubscribe', label: `Unsubscribing from ${who} (${UNSUBSCRIBE_DELAY_MS / 1000} s undo)`, threadId: thread.id });
  const advance = wasInInbox && ctx.session.focus.folder === 'inbox' ? await advanceAfterRemoval(ctx, [thread.id]) : NO_ADVANCE;
  if (others.length) makeOffer(ctx, { label: `Also archive ${others.length} from ${who}`, seed: pending.id, run: { tool: 'archive_threads', args: { thread_ids: others, who } } });
  const content = `Unsubscribing from ${who} in ${UNSUBSCRIBE_DELAY_MS / 1000} s (the user can say undo); the email is archived.${others.length ? ` The app offered to archive the other ${others.length} from ${who}.` : ''}${advance.hint}`;
  return { content, ...continueInVoice(ctx, advance, false), trace: `Unsubscribing from ${who}` };
}

export const unsubscribeEmailTool: AgentTool = {
  name: 'unsubscribe_email',
  description: 'One-click unsubscribe (internal; the model calls unsubscribe).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Unsubscribing…',
  internal: true,
  execute: unsubscribeEmail,
};

/**
 * "Undo" while an unsubscribe is pending (pending items first, §14.1): the request is
 * dropped (a transaction — the committer may have claimed it), the email comes back.
 * When it is not the newest action, the line names it and says what the next undo does.
 */
export async function cancelUnsubscribe(ctx: AgentContext, pending: PendingUnsubscribe, stack: UndoEntry[]): Promise<ToolResult> {
  const { cancelPendingUnsubscribeTx } = await import('../unsubscribe-commit');
  const outcome = await cancelPendingUnsubscribeTx(ctx.uid, ctx.session.id, pending.id);
  if (outcome === 'committing' || outcome === 'gone') {
    const line = outcome === 'gone' ? 'Too late — you are already unsubscribed.' : 'Too late — it is going through right now.';
    return { content: `Could not stop it: ${line}`, spoken: line, endTurn: true };
  }
  ctx.session.pendingUnsubscribe = undefined;
  if (pending.archived) await mailOf(ctx).moveToInbox(pending.threadId).catch((e) => console.warn('[unsubscribe] move back failed', errorText(e)));
  const thread = await ctx.getThread(pending.threadId).catch(() => null);
  if (thread && pending.archived) thread.labels = [...new Set([...(thread.labels || []), 'INBOX'])];
  const newest = !stack.some((e) => e.at > pending.createdAt);
  const focus = ctx.session.focus;
  const entry: UndoEntry = { id: pending.id, kind: 'archive', threadIds: [pending.threadId], label: pending.label, at: pending.createdAt, focusFrom: pending.threadId };
  const refocused = pending.archived && isJustLeft(entry, focus, newest);
  ctx.emit({ type: 'pending_cancelled', id: pending.id, kind: 'unsubscribe' });
  ctx.emit({ type: 'undone', label: pending.label, kind: 'unsubscribe', threadIds: [pending.threadId], refocused });
  const top = stack[stack.length - 1];
  let text: string;
  if (!newest && top) {
    const topThread = await ctx.getThread(top.threadIds[0]).catch(() => null);
    text = `Stopped the ${pending.who} unsubscribe — say undo again for ${spokenFirstName(topThread)}'s.`;
  } else text = undoAck({ kind: 'unsubscribe', who: pending.who }, ctx.attention, ctx.voiceStyle).text;
  speakAck(ctx, pending.threadId, { text, earcon: 'undo' });
  const back = unflag(focus, [pending.threadId]);
  if (refocused) {
    setFocus(ctx, { ...back, threadId: pending.threadId, index: back.queue.indexOf(pending.threadId) });
    ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: pending.threadId } });
  } else if (pending.archived && back.queue.includes(pending.threadId) && pending.threadId !== focus.threadId) setFocus(ctx, reinsertAfterCurrent(back, pending.threadId));
  else if (back !== focus) setFocus(ctx, back);
  await arriveAt(ctx, pending.threadId);
  ctx.log({ kind: 'undo', label: `Stopped the unsubscribe from ${pending.who}`, threadId: pending.threadId });
  return { content: `Stopped the unsubscribe from ${pending.who}; nothing was sent to them and the email is back.`, endTurn: true };
}

/** "Yes" to "archive the other 6 from Klarna" (an offer): one batch entry on the undo stack. */
async function archiveThreads(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const ids = Array.isArray(args.thread_ids) ? (args.thread_ids as unknown[]).filter((t): t is string => typeof t === 'string').slice(0, 50) : [];
  const who = typeof args.who === 'string' ? args.who : 'them';
  return archiveList(ctx, ids, { label: (n) => `Archived ${n} from ${who}`, full: (n) => `Archived the other ${n} from ${who}.`, failed: `the emails from ${who}` });
}

/** Archives `ids` as ONE batch (one receipt, one undo-stack entry); the ones in the queue being walked are flagged handled. */
export async function archiveList(ctx: AgentContext, ids: string[], words: { label: (n: number) => string; full: (count: string) => string; failed: string }): Promise<ToolResult> {
  if (!ids.length) return fail('Nothing to archive.');
  const done: string[] = [];
  for (const id of ids) {
    try {
      await mailOf(ctx).archive(id);
      done.push(id);
    } catch (e) {
      console.warn('[archive_threads]', id, errorText(e));
    }
  }
  if (!done.length) return { ...fail(`Could not archive ${words.failed}.`), retryable: true };
  const label = words.label(done.length);
  await recordAction(ctx, { kind: 'batch', threadIds: done, label, undoData: { action: 'archive', threadIds: done } });
  const full = !isBrief(ctx.attention);
  speakAck(ctx, done[0], { text: full ? words.full(numberWord(done.length)) : '', earcon: 'done' });
  const inQueue = done.some((id) => ctx.session.focus.queue.includes(id));
  const advance = inQueue ? await advanceAfterRemoval(ctx, done) : NO_ADVANCE;
  return { content: `${label}.${done.length < ids.length ? ` ${ids.length - done.length} could not be archived.` : ''}${advance.hint}`, ...continueInVoice(ctx, advance, false) };
}

export const archiveThreadsTool: AgentTool = {
  name: 'archive_threads',
  description: 'Archive a list of emails (internal; an accepted offer).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Archiving them…',
  internal: true,
  execute: archiveThreads,
};
