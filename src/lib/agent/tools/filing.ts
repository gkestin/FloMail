/**
 * Labels, follow-ups and VIPs (docs/VOICE-TOOLS.md §5, §13.18–13.20, §14.10).
 *
 *  - label_email / unlabel_email: EXISTING labels only (no creation in v1), matched
 *    fuzzily against what the user said; two that fit equally → one question, nothing
 *    changed. "File it under X" also archives (the card leaves). Undoable. Full names
 *    the label ("Filed under Physics 101."); Brief is the earcon.
 *  - follow_up_email: "remind me if no reply in 3 days" → users/{uid}/followUps/{threadId}
 *    (a newer one replaces the older); while a send is pending the reminder rides on it
 *    (pendingSend.followUp) and the committer writes it after the send. Undoable; the
 *    check time is said. Earcon snooze.
 *  - set_vip / list_vips: ContactRecord.vip — VIPs come first in briefs and triage.
 */
import { contactDocId, listContacts, normalizeEmail } from '@/lib/intelligence/contacts';
import { computeSnoozeUntil, isSnoozeOptionId } from '@/lib/snooze-options';
import { adminDb } from '@/lib/server/firebase-admin';
import { deleteFollowUp, dueWords, followUpDue, readFollowUp, writeFollowUp, type FollowUp } from '../follow-ups';
import { mailOf, type MailLabel } from '../mail-backend';
import { forgetPeople, loadPeople, resolvePerson } from '../people';
import { editDistance } from '../people';
import { getSession } from '../session';
import { setPendingSendFollowUp } from '../send-commit';
import { isBrief, numberWord } from '../speech-policy';
import { plainLabel } from '../text';
import { sendIsPending, type AgentContext, type AgentTool, type LastAction } from '../types';
import { NO_ADVANCE, advanceAfterRemoval, continueInVoice } from './focus';
import { errorText, fail, isToolResult, requireTargetThread, shortSubject, spokenFirstName, spokenOtherName, stringArg } from './helpers';
import { recordAction, speakAck } from './record';

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The user's own labels (system and FloMail/* labels are not theirs to file under). */
export function userLabels(labels: MailLabel[]): MailLabel[] {
  return labels.filter((l) => l.type !== 'system' && !/^(INBOX|SENT|DRAFT|SPAM|TRASH|STARRED|UNREAD|IMPORTANT|CHAT|CATEGORY_)/.test(l.id) && !/^FloMail\//.test(l.name));
}

/** Pure (§13.19): the label meant by `said` — one, several equally good (ask), or none. */
export function matchLabel(said: string, labels: MailLabel[]): { label?: MailLabel; ambiguous?: MailLabel[] } {
  const want = norm(said);
  if (!want) return {};
  const scored = labels.map((l) => {
    const name = norm(l.name);
    const leaf = norm(l.name.split('/').pop() || l.name);
    let score = 0;
    if (name === want || leaf === want) score = 1;
    else if (name.startsWith(want) || leaf.startsWith(want)) score = 0.8;
    else if (want.split(' ').every((w) => name.split(' ').includes(w))) score = 0.7;
    else if (name.includes(want)) score = 0.6;
    else if (want.length >= 4 && editDistance(want, leaf, 2) <= (want.length >= 8 ? 2 : 1)) score = 0.55;
    return { l, score };
  });
  const best = Math.max(0, ...scored.map((s) => s.score));
  if (!best) return {};
  const top = scored.filter((s) => s.score === best).map((s) => s.l);
  return top.length === 1 ? { label: top[0] } : { ambiguous: top.slice(0, 3) };
}

function orList(names: string[]): string {
  return names.length <= 2 ? names.join(' or ') : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/** The label list, once per session for a few minutes (minor 6: "file it", "and that one too" — one labels.list). */
const LABELS_FRESH_MS = 5 * 60_000;
const labelCache = new Map<string, { at: number; labels: MailLabel[] }>();

async function sessionLabels(ctx: AgentContext): Promise<MailLabel[]> {
  const key = `${ctx.uid}|${ctx.session.id}`;
  const now = Date.now();
  const hit = labelCache.get(key);
  if (hit && now - hit.at < LABELS_FRESH_MS) return hit.labels;
  const labels = await mailOf(ctx).labels(ctx.signal);
  if (labelCache.size > 200) labelCache.delete(labelCache.keys().next().value as string);
  labelCache.set(key, { at: now, labels });
  return labels;
}

async function labelEmail(ctx: AgentContext, args: Record<string, unknown>, remove: boolean): Promise<import('../types').ToolResult> {
  // The thread and the label list are independent: fetched together.
  const [thread, listed] = await Promise.all([requireTargetThread(ctx, args), sessionLabels(ctx).then((l) => ({ l }), (e: unknown) => ({ e }))]);
  if (isToolResult(thread)) return thread;
  const said = stringArg(args, 'label')?.trim();
  if (!said) return fail('Which label?');
  let labels: MailLabel[];
  try {
    if ('e' in listed) throw listed.e;
    labels = userLabels(listed.l);
  } catch (e) {
    return { ...fail(`Could not read your labels: ${errorText(e)}.`), retryable: true };
  }
  const pool = remove ? labels.filter((l) => (thread.labels || []).includes(l.id)) : labels;
  const match = matchLabel(said, pool);
  if (match.ambiguous) {
    const ask = `${orList(match.ambiguous.map((l) => plainLabel(l.name)))}?`;
    return { content: `Several labels fit "${plainLabel(said)}": ${match.ambiguous.map((l) => plainLabel(l.name)).join(', ')}. The app asked which one; nothing changed.`, spoken: ask, endTurn: true };
  }
  if (!match.label) {
    const line = remove ? `It isn't labelled ${plainLabel(said)}.` : `There's no “${plainLabel(said)}” label.`;
    return { content: `${line} Labels are not created by voice (v1); nothing changed.`, spoken: line, endTurn: true };
  }
  const name = plainLabel(match.label.name);
  const has = (thread.labels || []).includes(match.label.id);
  if (!remove && has && !args.also_archive) return { content: `Already labelled ${name}. Nothing changed.`, spoken: `Already filed under ${name}.`, endTurn: true };
  const archive = !remove && args.also_archive === true && (thread.labels || []).includes('INBOX');
  try {
    await mailOf(ctx).modify(thread.id, remove ? { remove: [match.label.id] } : { add: [match.label.id], ...(archive ? { remove: ['INBOX'] } : {}) });
  } catch (e) {
    return { ...fail(`Could not ${remove ? 'remove the label' : 'label it'}: ${errorText(e)}.`), retryable: true, what: `${remove ? 'unlabel' : 'label'} ${spokenFirstName(thread)}'s email` };
  }
  const set = new Set(thread.labels || []);
  if (remove) set.delete(match.label.id);
  else set.add(match.label.id);
  if (archive) set.delete('INBOX');
  thread.labels = [...set];
  const kind = remove ? 'unlabel' : 'label';
  const label = remove ? `Took '${shortSubject(thread)}' out of ${name}` : `Filed '${shortSubject(thread)}' under ${name}`;
  await recordAction(ctx, { kind, threadIds: [thread.id], label, undoData: { labelId: match.label.id, labelName: match.label.name, ...(archive ? { archived: true } : {}) } });
  const full = !isBrief(ctx.attention);
  speakAck(ctx, thread.id, { text: full ? (remove ? `Took the ${name} label off.` : `Filed under ${name}.`) : '', earcon: 'done' });
  const advance = archive && ctx.session.focus.folder === 'inbox' ? await advanceAfterRemoval(ctx, [thread.id]) : NO_ADVANCE;
  const trace = `${remove ? 'Unlabelled' : 'Labelled'} ${spokenFirstName(thread)}’s email ${name}`;
  return { content: `${label}.${advance.hint}`, ...continueInVoice(ctx, advance, false), trace };
}

export const labelEmailTool: AgentTool = {
  name: 'label_email',
  description: 'Apply an existing label (internal; mail_act label).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: (args) => (typeof args.label === 'string' ? `Filing under ${plainLabel(args.label)}…` : 'Filing…'),
  startLabel: 'Filing…',
  internal: true,
  execute: (ctx, args) => labelEmail(ctx, args, false),
};

export const unlabelEmailTool: AgentTool = {
  name: 'unlabel_email',
  description: 'Remove a label (internal; mail_act unlabel).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Removing the label…',
  internal: true,
  execute: (ctx, args) => labelEmail(ctx, args, true),
};

// ---------------------------------------------------------------------------
// Follow-up
// ---------------------------------------------------------------------------

function reminderLabel(dueAt: number, tz?: string): string {
  const { day, time } = dueWords(dueAt, tz);
  return `Reminder ${day} ${time} if no reply`;
}

async function followUpEmail(ctx: AgentContext, args: Record<string, unknown>): Promise<import('../types').ToolResult> {
  const now = Date.now();
  const days = typeof args.days === 'number' ? args.days : typeof args.days === 'string' ? Number.parseInt(args.days, 10) : undefined;
  const option = isSnoozeOptionId(args.option) && args.option !== 'custom' ? args.option : undefined;
  const dueAt = option ? computeSnoozeUntil(option, new Date(now), { timeZone: ctx.tz }).getTime() : followUpDue(now, Number.isFinite(days) ? days : undefined, stringArg(args, 'custom_date'));
  const { day, time } = dueWords(dueAt, ctx.tz);
  const label = reminderLabel(dueAt, ctx.tz);
  // A send is pending: the reminder rides on it, the committer writes it once the email is out (§14.10).
  // Read live (never this turn's copy) and written by transaction: only `pendingSend.followUp`, never over a committer's claim.
  const live = await getSession(ctx.uid, ctx.session.id).catch(() => null);
  const pending = live?.pendingSend;
  let target = args;
  if (pending && !stringArg(args, 'thread_id')) {
    let set: Awaited<ReturnType<typeof setPendingSendFollowUp>> = { outcome: 'committing' };
    if (sendIsPending(pending))
      try {
        set = await setPendingSendFollowUp(ctx.uid, ctx.session.id, pending.draftId, { dueAt, label, ...(ctx.tz ? { tz: ctx.tz } : {}) }, Date.now(), pending.createdAt);
      } catch (e) {
        return fail(`Could not add the reminder: ${errorText(e)}.`);
      }
    if (set.outcome === 'set' && set.pending) {
      const next = set.pending;
      ctx.session.pendingSend = next;
      ctx.emit({ type: 'send_pending', pending: next });
      const thread = next.threadId ? await ctx.getThread(next.threadId).catch(() => null) : null;
      const who = thread ? spokenFirstName(thread) : next.to[0]?.split('@')[0] || 'they';
      const line = isBrief(ctx.attention) ? `${day}, if no reply.` : `I'll check ${day} at ${time} if ${who} hasn't replied.`;
      speakAck(ctx, next.threadId || ctx.session.focus.threadId || '', { text: line, earcon: 'snooze' });
      ctx.log({ kind: 'follow_up', label: `${label} (on the send to ${next.to.join(', ')})`, threadId: next.threadId });
      return { content: `Added to the pending send: ${label}. "Undo" removes the reminder first, then stops the send.`, endTurn: true, trace: `${label} (with the send)` };
    }
    // Gone meanwhile and not provably sent (the user stopped it, or it was given up): nothing went out — no reminder.
    if (set.outcome === 'gone' && set.fate !== 'sent') {
      const line = set.fate === 'stopped' ? "The send was stopped, so there's nothing to follow up." : "That email didn't go out, so there's nothing to follow up.";
      return { content: `No reminder set: ${line}`, spoken: line, endTurn: true };
    }
    // The email is going out right now (claimed by a committer) or just went: the reminder goes on its thread directly.
    if (!pending.threadId) return { content: 'ERROR: The email is being sent right now, so the reminder could not ride on it. Nothing was set.', spoken: "It's going out right now — ask me again in a moment and I'll set the reminder.", endTurn: true };
    target = { ...args, thread_id: pending.threadId };
  }
  const thread = await requireTargetThread(ctx, target);
  if (isToolResult(thread)) return thread;
  const mine = [...thread.messages].reverse().find((m) => m.from.email.toLowerCase() === ctx.userEmail.toLowerCase());
  const lastMsg = thread.messages[thread.messages.length - 1];
  // Replies are messages after the user's own latest one (or after now, when the latest is theirs to answer).
  const since = lastMsg && mine && mine.id === lastMsg.id ? Date.parse(mine.date) || now : now;
  const previous = await readFollowUp(ctx.uid, thread.id).catch(() => null);
  const record: FollowUp = { threadId: thread.id, dueAt, ...(ctx.tz ? { tz: ctx.tz } : {}), since, label, who: spokenOtherName(thread, ctx.userEmail), subject: shortSubject(thread), createdAt: now };
  try {
    await writeFollowUp(ctx.uid, record);
  } catch (e) {
    return { ...fail(`Could not set the reminder: ${errorText(e)}.`), retryable: true };
  }
  await recordAction(ctx, { kind: 'follow_up', threadIds: [thread.id], label, undoData: { previous: previous ?? null } });
  const moved = previous && previous.dueAt !== dueAt;
  const line = isBrief(ctx.attention) ? (moved ? `Moved the reminder to ${day}.` : `${day}, if no reply.`) : moved ? `Moved the reminder to ${day} at ${time}.` : `I'll check ${day} at ${time}.`;
  speakAck(ctx, thread.id, { text: line, earcon: 'snooze' });
  return { content: `${label} on ${shortSubject(thread)} — if nobody but the user writes by then, it comes back to the inbox marked "No reply yet".`, endTurn: true, trace: label };
}

export const followUpEmailTool: AgentTool = {
  name: 'follow_up_email',
  description: 'Remind me if no reply (internal; mail_act follow_up).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Setting a reminder…',
  internal: true,
  execute: followUpEmail,
};

/** Undo of label / unlabel / follow_up (actions.ts reverse). */
export async function reverseFiling(ctx: AgentContext, last: Pick<LastAction, 'kind' | 'threadIds' | 'undoData'>): Promise<void> {
  const id = last.threadIds[0];
  const data = last.undoData || {};
  if (last.kind === 'follow_up') {
    const previous = data.previous as FollowUp | null | undefined;
    if (previous) await writeFollowUp(ctx.uid, previous);
    else await deleteFollowUp(ctx.uid, id);
    return;
  }
  const labelId = String(data.labelId || '');
  if (!labelId) throw new Error('nothing to reverse');
  if (last.kind === 'label') await mailOf(ctx).modify(id, { remove: [labelId], ...(data.archived ? { add: ['INBOX'] } : {}) });
  else await mailOf(ctx).modify(id, { add: [labelId] });
}

/**
 * "Undo" while the pending send carries a reminder: the reminder goes first (§14.1). A transaction
 * removes only `pendingSend.followUp` — never over a committer's claim (then it is too late: the
 * email is going out with its reminder).
 */
export async function removeSendReminder(ctx: AgentContext): Promise<import('../types').ToolResult> {
  const live = await getSession(ctx.uid, ctx.session.id).catch(() => null);
  const pending = live?.pendingSend;
  if (!sendIsPending(pending) || !pending.followUp) return { content: 'No reminder to remove.' };
  let removed: Awaited<ReturnType<typeof setPendingSendFollowUp>>;
  try {
    removed = await setPendingSendFollowUp(ctx.uid, ctx.session.id, pending.draftId, null);
  } catch (e) {
    return fail(`Could not remove the reminder: ${errorText(e)}.`);
  }
  if (removed.outcome === 'committing') return { content: 'ERROR: Too late — the email is being sent right now, with its reminder.', spoken: "Too late — it's going out now, reminder and all.", endTurn: true };
  if (removed.outcome === 'gone' || !removed.pending) return { content: 'Nothing is waiting to send any more (it went out or was stopped).', spoken: 'Nothing is waiting to send any more.', endTurn: true };
  const rest = removed.pending;
  ctx.session.pendingSend = rest;
  ctx.emit({ type: 'send_pending', pending: rest });
  speakAck(ctx, rest.threadId || ctx.session.focus.threadId || '', { text: 'Removed the reminder — say undo again to stop the send.', earcon: 'undo' });
  ctx.log({ kind: 'undo', label: 'Removed the reminder from the pending send', threadId: rest.threadId });
  return { content: 'Removed the reminder from the pending send; the send is still pending (another "undo" stops it).', endTurn: true };
}

// ---------------------------------------------------------------------------
// VIP
// ---------------------------------------------------------------------------

async function setVip(ctx: AgentContext, args: Record<string, unknown>): Promise<import('../types').ToolResult> {
  const said = stringArg(args, 'person')?.trim() || '';
  const vip = args.vip !== false;
  let email = said.includes('@') ? normalizeEmail(said) : '';
  let name: string | undefined;
  if (!email) {
    const resolution = resolvePerson(said, await loadPeople(ctx.uid).catch(() => []));
    if (resolution.ambiguous) {
      const [a, b] = resolution.matches;
      return { content: `Two people match "${plainLabel(said)}". Ask which.`, spoken: `${plainLabel(a.name || a.email)} or ${plainLabel(b.name || b.email)}?`, endTurn: true };
    }
    const top = resolution.matches[0];
    if (!top) return fail(`I don't know who "${plainLabel(said)}" is — say their email address.`);
    email = top.email.toLowerCase();
    name = top.name;
  }
  try {
    await adminDb().doc(`users/${ctx.uid}/contacts/${contactDocId(email)}`).set({ email, ...(name ? { name } : {}), vip, updatedAt: Date.now() }, { merge: true });
  } catch (e) {
    return fail(`Could not save it: ${errorText(e)}.`);
  }
  forgetPeople(ctx.uid);
  const first = plainLabel((name || email.split('@')[0]).split(/\s+/)[0]);
  const saved = vip ? `Saved: ${first} is a VIP` : `Saved: ${first} is not a VIP`;
  ctx.emit({ type: 'notice', text: saved });
  if (ctx.say) ctx.say({ text: isBrief(ctx.attention) ? '' : vip ? `${first}'s a VIP now.` : `${first}'s off the VIP list.`, kind: 'ack', earcon: 'done' });
  ctx.log({ kind: 'contact', label: `${vip ? 'Made' : 'Removed'} ${plainLabel(name || email)} ${vip ? 'a VIP' : 'from the VIPs'}` });
  return { content: `${saved}. VIPs come first in briefs and triage.`, endTurn: true, trace: saved.replace(/^Saved: /, '') };
}

export const setVipTool: AgentTool = {
  name: 'set_vip',
  description: 'VIP on / off (internal; contact set_vip).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Saving…',
  internal: true,
  execute: setVip,
};

async function listVips(ctx: AgentContext): Promise<import('../types').ToolResult> {
  const vips = (await listContacts(ctx.uid, 200).catch(() => [])).filter((c) => (c as { vip?: boolean }).vip);
  if (!vips.length) return { content: 'No VIPs yet.', spoken: 'You have no VIPs yet.', endTurn: true };
  const names = vips.map((c) => plainLabel(c.name || c.email));
  const said = names.length <= 3 ? names.join(names.length === 2 ? ' and ' : ', ') : `${names.slice(0, 3).join(', ')} and ${numberWord(names.length - 3)} more`;
  return { content: `VIPs: ${names.join(', ')}.`, spoken: `Your VIPs: ${said}.`, endTurn: true };
}

export const listVipsTool: AgentTool = {
  name: 'list_vips',
  description: 'The VIP list (internal; inbox_overview vip).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Checking your VIPs…',
  readOnly: true,
  internal: true,
  execute: listVips,
};
