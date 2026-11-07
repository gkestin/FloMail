/**
 * snooze_email / unsnooze_email. Executes immediately and is undoable (5 s),
 * replacing v1's confirmation card.
 *
 * Invariant (from v1 FloMailApp.handleSnooze): the Firestore snooze record is
 * written BEFORE the Gmail label is applied and rolled back on failure, so an
 * email can never leave the inbox without a tracking record.
 *
 * Preset table = the picker's table (lib/snooze-persistence.ts), computed in
 * the user's timezone.
 */
import { Timestamp } from 'firebase-admin/firestore';
import { clearUnsnoozedLabel, snoozeThread, unsnoozeThread } from '@/lib/gmail';
import { adminDb } from '@/lib/server/firebase-admin';
import type { EmailThread } from '@/types';
import type { AgentContext, AgentTool, LastAction, ToolResult } from '../types';
import { describeThread, errorText, fail, formatWhen, isToolResult, ok, requireFocusThread, stringArg } from './helpers';
import { SNOOZE_OPTIONS, calculateSnoozeUntil, safeTz, type SnoozeOption } from '../snooze-time';
import { recordAction } from './record';

interface SnoozeRecordInput {
  threadId: string;
  snoozeUntil: Date;
  subject: string;
  snippet: string;
  senderName: string;
}

function snoozeDoc(uid: string, threadId: string) {
  return adminDb().doc(`users/${uid}/snoozedEmails/${threadId}`);
}

async function writeSnoozeRecord(uid: string, rec: SnoozeRecordInput): Promise<void> {
  await snoozeDoc(uid, rec.threadId).set({
    threadId: rec.threadId,
    userId: uid,
    snoozeUntil: Timestamp.fromDate(rec.snoozeUntil),
    snoozedAt: Timestamp.now(),
    subject: rec.subject,
    snippet: rec.snippet,
    senderName: rec.senderName,
  });
}

async function deleteSnoozeRecord(uid: string, threadId: string): Promise<void> {
  await snoozeDoc(uid, threadId).delete();
}

function recordInput(thread: EmailThread, snoozeUntil: Date): SnoozeRecordInput {
  const last = thread.messages[thread.messages.length - 1];
  return {
    threadId: thread.id,
    snoozeUntil,
    subject: thread.subject || '(No subject)',
    snippet: thread.snippet || '',
    senderName: last?.from?.name || last?.from?.email || 'Unknown',
  };
}

/** Record first, then label; roll back the record if the label fails. */
export async function applySnooze(ctx: AgentContext, thread: EmailThread, snoozeUntil: Date): Promise<void> {
  await writeSnoozeRecord(ctx.uid, recordInput(thread, snoozeUntil));
  try {
    await snoozeThread(ctx.accessToken, thread.id);
  } catch (e) {
    await deleteSnoozeRecord(ctx.uid, thread.id).catch(() => undefined);
    throw e;
  }
}

export async function applyUnsnooze(ctx: AgentContext, threadId: string): Promise<void> {
  await unsnoozeThread(ctx.accessToken, threadId);
  await clearUnsnoozedLabel(ctx.accessToken, threadId).catch(() => undefined);
  await deleteSnoozeRecord(ctx.uid, threadId).catch(() => undefined);
}

/** Reverses a snooze (used by undo_last_action). */
export async function undoSnooze(ctx: AgentContext, last: LastAction): Promise<void> {
  for (const id of last.threadIds) await applyUnsnooze(ctx, id);
}

/** Reverses an unsnooze by re-snoozing with the saved record (used by undo_last_action). */
export async function undoUnsnooze(ctx: AgentContext, last: LastAction): Promise<void> {
  const until = typeof last.undoData?.snoozeUntil === 'number' ? new Date(last.undoData.snoozeUntil) : null;
  if (!until || until.getTime() <= ctx.now.getTime()) throw new Error('the original snooze time has passed');
  for (const id of last.threadIds) {
    const thread = await ctx.getThread(id);
    if (!thread) throw new Error('thread not found');
    await applySnooze(ctx, thread, until);
  }
}

async function snoozeEmail(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const option = stringArg(args, 'snooze_until') as SnoozeOption | undefined;
  if (!option || !SNOOZE_OPTIONS.includes(option)) return fail(`snooze_until must be one of ${SNOOZE_OPTIONS.join(', ')}.`);
  const thread = await requireFocusThread(ctx);
  if (isToolResult(thread)) return thread;
  const tz = safeTz(ctx.tz);
  let until: Date;
  try {
    until = calculateSnoozeUntil(option, ctx.now, tz, stringArg(args, 'custom_date'));
  } catch (e) {
    return fail(errorText(e));
  }
  if (until.getTime() <= ctx.now.getTime() + 60_000) return fail('That time is in the past. Pick a future time.');
  try {
    await applySnooze(ctx, thread, until);
  } catch (e) {
    return fail(`Could not snooze: ${errorText(e)}. The email is still in your inbox.`);
  }
  const when = formatWhen(until, tz);
  recordAction(ctx, {
    kind: 'snooze',
    threadIds: [thread.id],
    label: `Snoozed ${describeThread(thread)} until ${when}`,
    undoData: { snoozeUntil: until.getTime() },
  });
  return ok(`Snoozed until ${when}. It will return to the inbox then. Undoable for five seconds.`);
}

async function unsnoozeEmail(ctx: AgentContext): Promise<ToolResult> {
  const thread = await requireFocusThread(ctx);
  if (isToolResult(thread)) return thread;
  const snap = await snoozeDoc(ctx.uid, thread.id).get();
  const isSnoozed = snap.exists || (thread.labels || []).some((l) => /snoozed/i.test(l) && !/unsnoozed/i.test(l));
  if (!isSnoozed) return fail('This email is not snoozed.');
  const untilTs = snap.get('snoozeUntil') as Timestamp | undefined;
  try {
    await applyUnsnooze(ctx, thread.id);
  } catch (e) {
    return fail(`Could not unsnooze: ${errorText(e)}. It is still snoozed.`);
  }
  recordAction(ctx, {
    kind: 'unsnooze',
    threadIds: [thread.id],
    label: `Unsnoozed ${describeThread(thread)}`,
    undoData: untilTs ? { snoozeUntil: untilTs.toMillis() } : undefined,
  });
  return ok(`${describeThread(thread)} is back in the inbox. Undoable for five seconds.`);
}

export const snoozeEmailTool: AgentTool = {
  name: 'snooze_email',
  description:
    'Snooze the open email: it leaves the inbox and returns at the chosen time. Executes immediately (undoable for five seconds) — no confirmation step. Presets: later_today = in 4 hours; tomorrow = tomorrow 1 PM; this_weekend = Sunday 1 PM; in_30_minutes; in_1_hour; in_3_hours. For any specific time ("tomorrow at noon", "Friday 3pm", "next week") use custom with custom_date computed from the current date/time.',
  input_schema: {
    type: 'object',
    properties: {
      snooze_until: { type: 'string', enum: [...SNOOZE_OPTIONS], description: 'Preset, or "custom" with custom_date.' },
      custom_date: { type: 'string', description: 'ISO 8601 datetime with timezone offset, e.g. "2026-11-10T12:00:00-05:00". Required when snooze_until is "custom".' },
    },
    required: ['snooze_until'],
  },
  statusLabel: 'Snoozing…',
  execute: snoozeEmail,
};

export const unsnoozeEmailTool: AgentTool = {
  name: 'unsnooze_email',
  description: 'Bring a snoozed email back to the inbox now.',
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Unsnoozing…',
  execute: async (ctx) => unsnoozeEmail(ctx),
};
