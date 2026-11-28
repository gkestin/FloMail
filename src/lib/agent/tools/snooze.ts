/**
 * snooze_email / unsnooze_email. Executes immediately and is undoable (ACTION_UNDO_WINDOW_MS),
 * replacing v1's confirmation card.
 *
 * Preset table = THE shared table in lib/snooze-options.ts (same as the picker;
 * docs/UX-INTENT.md "picker presets and agent presets must be the same table"),
 * resolved in the user's IANA timezone (ctx.tz).
 *
 * Persistence goes through lib/server/snooze.ts, which owns the invariant that
 * the Firestore snooze record is written BEFORE the Gmail label is applied and
 * rolled back on failure, so an email can never leave the inbox untracked.
 */
import { clearUnsnoozedLabel } from '@/lib/gmail';
import { deleteSnoozeRecord, getSnoozeRecord, snoozeThreadForUser, unsnoozeThreadForUser, unsnoozedRecordRef } from '@/lib/server/snooze';
import { SNOOZE_OPTION_IDS, formatSnoozeTime, isSnoozeOptionId, resolveAgentSnoozeDate } from '@/lib/snooze-options';
import type { EmailThread } from '@/types';
import { ACTION_UNDO_WINDOW_MS, type AgentContext, type AgentTool, type LastAction, type ToolResult } from '../types';
import { actionAck, spokenDuration, spokenWhen } from '../speech-policy';
import { MORE_PROPERTY, boolArg, describeThread, errorText, fail, isToolResult, ok, requireTargetThread, spokenFirstName, stringArg } from './helpers';
import { NO_ADVANCE, advanceAfterRemoval, continueInVoice } from './focus';
import { recordAction, speakAck } from './record';

function safeTz(tz?: string): string | undefined {
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return undefined;
  }
}

function recordInfo(thread: EmailThread): { subject: string; snippet: string; senderName: string } {
  const last = thread.messages[thread.messages.length - 1];
  return {
    subject: thread.subject || '(No subject)',
    snippet: thread.snippet || '',
    senderName: last?.from?.name || last?.from?.email || 'Unknown',
  };
}

/** Record first, then label; the record is rolled back if the label fails (lib/server/snooze.ts). */
export async function applySnooze(ctx: AgentContext, thread: EmailThread, snoozeUntil: Date): Promise<void> {
  await snoozeThreadForUser({ uid: ctx.uid, threadId: thread.id, snoozeUntil, info: recordInfo(thread), accessToken: ctx.accessToken });
}

/** Label change (back to inbox), then drop the record and mark "recently unsnoozed". */
export async function applyUnsnooze(ctx: AgentContext, threadId: string): Promise<void> {
  await unsnoozeThreadForUser({ uid: ctx.uid, threadId, accessToken: ctx.accessToken });
}

/**
 * Reverses a snooze (used by undo_last_action): back to the inbox, record gone,
 * and no "Unsnoozed" badge / label — the user never saw it leave.
 */
export async function undoSnooze(ctx: AgentContext, last: LastAction): Promise<void> {
  for (const id of last.threadIds) {
    await unsnoozeThreadForUser({ uid: ctx.uid, threadId: id, accessToken: ctx.accessToken });
    await clearUnsnoozedLabel(ctx.accessToken, id).catch(() => undefined);
    await unsnoozedRecordRef(ctx.uid, id).delete().catch(() => undefined);
    await deleteSnoozeRecord(ctx.uid, id).catch(() => undefined);
  }
}

/** Reverses an unsnooze by re-snoozing with the saved wake-up time (used by undo_last_action). */
export async function undoUnsnooze(ctx: AgentContext, last: LastAction): Promise<void> {
  const until = typeof last.undoData?.snoozeUntil === 'number' ? new Date(last.undoData.snoozeUntil) : null;
  if (!until || until.getTime() <= ctx.now.getTime()) throw new Error('the original snooze time has passed');
  for (const id of last.threadIds) {
    const thread = await ctx.getThread(id);
    if (!thread) throw new Error('thread not found');
    await applySnooze(ctx, thread, until);
    await unsnoozedRecordRef(ctx.uid, id).delete().catch(() => undefined);
  }
}

async function snoozeEmail(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const option = stringArg(args, 'snooze_until');
  if (!isSnoozeOptionId(option)) return fail(`snooze_until must be one of ${SNOOZE_OPTION_IDS.join(', ')}.`);
  const customDate = stringArg(args, 'custom_date');
  if (option === 'custom') {
    const parsed = customDate ? new Date(customDate) : new Date(NaN);
    if (Number.isNaN(parsed.getTime())) return fail('custom_date must be an ISO 8601 datetime with a timezone offset.');
    if (parsed.getTime() <= ctx.now.getTime() + 60_000) return fail('That time is in the past. Pick a future time.');
  }
  const thread = await requireTargetThread(ctx, args);
  if (isToolResult(thread)) return thread;
  const tz = safeTz(ctx.tz);
  const until = resolveAgentSnoozeDate(option, customDate, ctx.now, tz);
  if (until.getTime() <= ctx.now.getTime() + 60_000) return fail('That time is in the past. Pick a future time.');
  const when = formatSnoozeTime(until, ctx.now, tz);
  if (await isSnoozedUntil(ctx, thread, until)) {
    const text = `Already snoozed until ${when}.`;
    return ctx.mode === 'voice' ? { content: `${text} Nothing was changed.`, spoken: text } : { content: `${text} Nothing was changed.` };
  }
  try {
    await applySnooze(ctx, thread, until);
  } catch (e) {
    return { ...fail(`Could not snooze: ${errorText(e)}. The email is still in your inbox.`), retryable: true };
  }
  thread.labels = (thread.labels || []).filter((l) => l !== 'INBOX');
  await recordAction(ctx, {
    kind: 'snooze',
    threadIds: [thread.id],
    label: `Snoozed ${describeThread(thread)} until ${when}`,
    undoData: { snoozeUntil: until.getTime() },
  });
  const inFocus = thread.id === ctx.session.focus.threadId;
  speakAck(ctx, thread.id, actionAck({ kind: 'snooze', inFocus, who: spokenFirstName(thread), when: spokenWhen(until, ctx.now, tz) }, ctx.attention, ctx.voiceStyle));
  const advance = ctx.session.focus.folder === 'inbox' ? await advanceAfterRemoval(ctx, [thread.id]) : NO_ADVANCE;
  const content = `Snoozed until ${when}. It will return to the inbox then. Undoable for ${spokenDuration(ACTION_UNDO_WINDOW_MS)}.${advance.hint}`;
  if (ctx.mode !== 'voice') return ok(content, advance.moved);
  return { content, ...continueInVoice(ctx, advance, boolArg(args, 'more')) };
}

/** Idempotency: the thread is out of the inbox and its snooze record already points at (about) this time. */
async function isSnoozedUntil(ctx: AgentContext, thread: EmailThread, until: Date): Promise<boolean> {
  if ((thread.labels || []).includes('INBOX')) return false;
  const record = await getSnoozeRecord(ctx.uid, thread.id).catch(() => null);
  return !!record && Math.abs(record.snoozeUntil.toMillis() - until.getTime()) < 60_000;
}

async function unsnoozeEmail(ctx: AgentContext, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const thread = await requireTargetThread(ctx, args);
  if (isToolResult(thread)) return thread;
  const record = await getSnoozeRecord(ctx.uid, thread.id);
  const isSnoozed = !!record || (thread.labels || []).some((l) => /snoozed/i.test(l) && !/unsnoozed/i.test(l));
  if (!isSnoozed) {
    // Not an error: it is already where the user wants it.
    const text = 'Not snoozed — it is already back.';
    return ctx.mode === 'voice' ? { content: `${text} Nothing was changed.`, spoken: text } : { content: `${text} Nothing was changed.` };
  }
  try {
    await applyUnsnooze(ctx, thread.id);
  } catch (e) {
    return fail(`Could not unsnooze: ${errorText(e)}. It is still snoozed.`);
  }
  await recordAction(ctx, {
    kind: 'unsnooze',
    threadIds: [thread.id],
    label: `Unsnoozed ${describeThread(thread)}`,
    undoData: record ? { snoozeUntil: record.snoozeUntil.toMillis() } : undefined,
  });
  speakAck(ctx, thread.id, actionAck({ kind: 'unsnooze', inFocus: true, who: spokenFirstName(thread) }, ctx.attention, ctx.voiceStyle));
  const content = `${describeThread(thread)} is back in the inbox. Undoable for ${spokenDuration(ACTION_UNDO_WINDOW_MS)}.`;
  return ctx.mode === 'voice' ? { content, endTurn: true } : ok(content);
}

export const snoozeEmailTool: AgentTool = {
  name: 'snooze_email',
  description:
    `Snooze the open email: it leaves the inbox and returns at the chosen time. Executes immediately (undoable for ${spokenDuration(ACTION_UNDO_WINDOW_MS)}) — no confirmation step. Safe to repeat. ` +
    'Presets (user local time): later_today = 6 PM today if before 3 PM, else ~4 hours from now; tomorrow = tomorrow 8 AM; this_weekend = Saturday 8 AM; next_week = Monday 8 AM; in_30_minutes; in_1_hour; in_3_hours. ' +
    'For any other specific time ("tomorrow at noon", "Friday 3pm") use custom with custom_date computed from the current date/time.',
  input_schema: {
    type: 'object',
    properties: {
      snooze_until: { type: 'string', enum: [...SNOOZE_OPTION_IDS], description: 'Preset, or "custom" with custom_date.' },
      custom_date: { type: 'string', description: 'ISO 8601 datetime with timezone offset, e.g. "2026-11-10T12:00:00-05:00". Required when snooze_until is "custom".' },
      ...MORE_PROPERTY,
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
  execute: async (ctx, args) => unsnoozeEmail(ctx, args),
};
