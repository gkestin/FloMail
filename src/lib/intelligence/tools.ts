/**
 * AgentTool implementations for inbox-level intelligence. The brain registers
 * `INTELLIGENCE_TOOLS`; every tool talks to the screen through ctx.emit, to the
 * ledger through ctx.log and to the session through ctx.patchSession, exactly
 * as src/lib/agent/types.ts specifies.
 */
import 'server-only';
import { ACTION_UNDO_WINDOW_MS, type AgentContext, type AgentTool, type SessionFocus, type ToolResult } from '@/lib/agent/types';
import { advanceAfterRemoval, arriveAt } from '@/lib/agent/tools/focus';
import { spokenDuration } from '@/lib/agent/speech-policy';
import { recordAction } from '@/lib/agent/tools/record';
import { SNOOZE_OPTION_IDS, type SnoozeOptionId as SnoozeOption } from '@/lib/snooze-options';
import { BatchError, cancelBatch, executeBatch, getLatestPendingBatch, planBatch, type BatchAction, type BatchFilter } from './batch';
import { briefToSpoken, briefToText, buildInboxBrief, waitingOnToSpoken } from './brief';
import { getContactHistory, recallContact, rememberContact } from './contacts';
import { sortByPriority } from './heuristics';
import { learnStyleProfile } from './style-profile';
import { computeWaitingOn } from './waiting-on';

const SNOOZE_OPTIONS: readonly SnoozeOption[] = SNOOZE_OPTION_IDS;

/** Failure results use the `ERROR:` prefix the loop checks (tool_finished.ok, retries). */
function fail(ctx: AgentContext, text: string): ToolResult {
  ctx.emit({ type: 'error', text });
  return { content: `ERROR: ${text}` };
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function spokenSender(from: string): string {
  const name = from.replace(/<[^>]*>/g, '').replace(/"/g, '').trim() || from;
  return name.includes('@') ? name.split('@')[0] : name;
}

// ---------------------------------------------------------------------------

interface BriefArgs {
  refresh?: boolean;
}

const getInboxBrief: AgentTool<BriefArgs> = {
  name: 'get_inbox_brief',
  description:
    'Inbox-level overview: what needs the user, what is FYI, what is noise, plus who they are waiting on. Call this when the user opens the app with no thread, asks "what\'s new", "what needs me", "anything important", or before triage. Cached for 10 minutes; pass refresh=true only if the user asks to re-check.',
  input_schema: {
    type: 'object',
    properties: { refresh: { type: 'boolean', description: 'Force a fresh classification (default false).' } },
    additionalProperties: false,
  },
  statusLabel: 'Reading your inbox…',
  readOnly: true,
  spokenLabel: 'One sec — reading your inbox.',
  async execute(ctx, args) {
    try {
      const brief = await buildInboxBrief({
        uid: ctx.uid,
        accessToken: ctx.accessToken,
        userEmail: ctx.userEmail,
        now: ctx.now,
        force: !!args.refresh,
        signal: ctx.signal,
      });
      ctx.emit({ type: 'brief', brief });
      const spoken = briefToSpoken(brief);
      return { content: `${briefToText(brief, ctx.now.getTime())}\n\nSuggested spoken headline: "${spoken}"` };
    } catch (e) {
      return fail(ctx, `Couldn't build the inbox brief: ${errMessage(e)}`);
    }
  },
};

// ---------------------------------------------------------------------------

interface TriageArgs {
  include_fyi?: boolean;
}

const startTriage: AgentTool<TriageArgs> = {
  name: 'start_triage',
  description:
    'Start working through the inbox in priority order: builds the queue (needs-you first, then FYI), focuses the first thread on screen and returns the spoken intro. Use when the user says "start triage", "let\'s go through it", "start with X", or accepts the brief\'s offer.',
  input_schema: {
    type: 'object',
    properties: { include_fyi: { type: 'boolean', description: 'Also queue FYI threads after the needs-you ones (default true).' } },
    additionalProperties: false,
  },
  statusLabel: 'Lining up your inbox…',
  async execute(ctx, args) {
    try {
      const brief = await buildInboxBrief({ uid: ctx.uid, accessToken: ctx.accessToken, userEmail: ctx.userEmail, now: ctx.now, includeWaitingOn: false, signal: ctx.signal });
      const includeFyi = args.include_fyi ?? true;
      const queueItems = sortByPriority(brief.items.filter((i) => i.category === 'needs_you' || (includeFyi && i.category === 'fyi')));
      const queue = queueItems.map((i) => i.threadId);
      if (queue.length === 0) {
        ctx.emit({ type: 'brief', brief });
        return { content: 'Nothing needs the user right now; the queue is empty. Offer to clean up noise or just ask how you can help.' };
      }
      const first = queueItems[0];
      // Voice: the triage order becomes the voice queue (server-owned, handled emails flagged); text: a priority queue.
      const focus: SessionFocus = ctx.mode === 'voice'
        ? { ...ctx.session.focus, folder: 'inbox', threadId: first.threadId, queue, index: 0, queueSource: 'voice', handled: [] }
        : { ...ctx.session.focus, folder: 'inbox', threadId: first.threadId, queue, index: 0, queueSource: 'priority' };
      ctx.patchSession({ focus });
      ctx.emit({ type: 'brief', brief });
      ctx.emit({ type: 'focus', focus });
      ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: first.threadId } });
      await arriveAt(ctx, first.threadId); // voice: the first card (item) before the model introduces it
      ctx.log({ kind: 'navigate', label: `Started triage (${queue.length} in queue), opened "${first.subject}" from ${spokenSender(first.from)}`, threadId: first.threadId });
      const intro = `${queue.length} in the queue. First up: ${spokenSender(first.from)} about ${first.subject} — ${first.reason}`;
      return {
        content: `Triage queue set (${queue.length} threads, priority order). Now showing thread ${first.threadId}: from ${first.from}, subject "${first.subject}", reason: ${first.reason}. Suggested intro: "${intro}". Its content follows this result; "next" moves through the queue.`,
      };
    } catch (e) {
      return fail(ctx, `Couldn't start triage: ${errMessage(e)}`);
    }
  },
};

// ---------------------------------------------------------------------------

interface WaitingArgs {
  days?: number;
}

const listWaitingOn: AgentTool<WaitingArgs> = {
  name: 'list_waiting_on',
  description: 'List people the user is waiting to hear back from: threads where their message is the latest and nobody replied for two or more days. Use for "what am I waiting on", "who hasn\'t replied", "any follow-ups".',
  input_schema: {
    type: 'object',
    properties: { days: { type: 'integer', minimum: 3, maximum: 60, description: 'Look-back window in days over sent mail (default 14).' } },
    additionalProperties: false,
  },
  statusLabel: 'Checking who owes you a reply…',
  readOnly: true,
  async execute(ctx, args) {
    try {
      const items = await computeWaitingOn({ accessToken: ctx.accessToken, userEmail: ctx.userEmail, days: args.days, now: ctx.now, signal: ctx.signal });
      ctx.emit({ type: 'waiting_on', items });
      const lines = items.map((w, i) => `${i + 1}. ${w.to} — "${w.subject}" — ${w.daysWaiting} day${w.daysWaiting === 1 ? '' : 's'} [thread ${w.threadId}]`);
      return { content: `${lines.length ? lines.join('\n') : 'No one is overdue.'}\n\nSpoken: "${waitingOnToSpoken(items)}"` };
    } catch (e) {
      return fail(ctx, `Couldn't compute waiting-on: ${errMessage(e)}`);
    }
  },
};

// ---------------------------------------------------------------------------

interface BatchArgs {
  action: BatchAction;
  category?: 'noise' | 'fyi';
  from?: string;
  older_than_days?: number;
  query?: string;
  snooze_option?: SnoozeOption;
  custom_date?: string;
}

function batchFilter(args: BatchArgs): BatchFilter {
  if (args.category) return { category: args.category };
  if (args.from) return { from: args.from };
  if (typeof args.older_than_days === 'number') return { olderThanDays: args.older_than_days };
  if (args.query) return { query: args.query };
  return {};
}

function batchStatus(args: BatchArgs): string {
  if (args.category === 'noise') return 'Finding newsletters and noise…';
  if (args.category === 'fyi') return 'Finding FYI threads…';
  if (args.from) return `Finding mail from ${args.from}…`;
  return 'Finding matching threads…';
}

const batchAction: AgentTool<BatchArgs> = {
  name: 'batch_action',
  description:
    'Prepare a bulk action with a preview the user must confirm: archive / star / unstar / snooze / unsubscribe over a set of inbox threads. Pick exactly one filter: category ("noise" = newsletters, promotions, notifications; "fyi"), from (sender name or address), older_than_days, or query (Gmail search syntax). Nothing is changed until confirm_batch. Use for "clean up the noise", "archive all newsletters", "star everything from Sarah", "unsubscribe from these".',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['archive', 'star', 'unstar', 'snooze', 'unsubscribe'] },
      category: { type: 'string', enum: ['noise', 'fyi'], description: 'Use the current brief\'s classification.' },
      from: { type: 'string', description: 'Sender name or email (Gmail from: match).' },
      older_than_days: { type: 'integer', minimum: 1 },
      query: { type: 'string', description: 'Raw Gmail search, e.g. "in:inbox label:receipts older_than:30d".' },
      snooze_option: { type: 'string', enum: SNOOZE_OPTIONS, description: 'Required when action is snooze.' },
      custom_date: { type: 'string', description: 'ISO date-time, only with snooze_option "custom".' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  statusLabel: (args) => batchStatus(args),
  startLabel: 'Finding them…',
  async execute(ctx, args) {
    try {
      const preview = await planBatch({
        uid: ctx.uid,
        accessToken: ctx.accessToken,
        userEmail: ctx.userEmail,
        filter: batchFilter(args),
        action: args.action,
        snoozeOption: args.snooze_option,
        customDate: args.custom_date,
        timeZone: (ctx as { tz?: string }).tz,
      });
      // The concrete verb (archive / star / snooze / unsubscribe) so the preview card can say "Archive 14 threads?".
      ctx.emit({ type: 'batch_preview', batchId: preview.batchId, action: args.action, items: preview.items });
      // While a preview is open "yes" / "archive" must reach the model, never the reflex layer.
      ctx.patchSession({ pendingBatch: preview.items.length ? { id: preview.batchId, at: ctx.now.getTime() } : undefined });
      const selected = preview.items.filter((i) => i.selected);
      if (selected.length === 0) {
        const why = preview.skipped.length ? ` (${preview.skipped.length} found but none has a one-click unsubscribe)` : '';
        return { content: `No ${preview.filterLabel} to ${args.action}${why}. batchId: ${preview.batchId}. Tell the user plainly; nothing was changed.` };
      }
      const senders = Array.from(new Set(selected.map((i) => spokenSender(i.from))));
      const named = senders.slice(0, 3).join(', ');
      const more = selected.length > 3 ? ` and ${selected.length - 3} more` : '';
      const verb = args.action === 'unsubscribe' ? 'Unsubscribe from them all' : `${args.action.charAt(0).toUpperCase()}${args.action.slice(1)} them all`;
      const skippedNote = preview.skipped.length
        ? ` ${preview.skipped.length} ${preview.skipped.length === 1 ? 'has' : 'have'} no one-click unsubscribe and will be skipped.`
        : '';
      const spoken = `I found ${selected.length} ${preview.filterLabel}: ${named}${more}.${skippedNote} ${verb}?`;
      return {
        content: `Preview ready (batchId: ${preview.batchId}, expires in 10 minutes). ${selected.length} selected:\n` +
          selected.slice(0, 20).map((i) => `- ${i.from} — "${i.subject}" [${i.threadId}]`).join('\n') +
          (selected.length > 20 ? `\n…and ${selected.length - 20} more` : '') +
          (preview.skipped.length ? `\nSkipped: ${preview.skipped.map((s) => `${s.from} (${s.reason})`).join('; ')}` : '') +
          `\n\nThe list is on screen with checkboxes. Ask for confirmation, then call confirm_batch with batch_id "${preview.batchId}". Spoken: "${spoken}"`,
      };
    } catch (e) {
      if (e instanceof BatchError) return fail(ctx, e.message);
      return fail(ctx, `Couldn't prepare that batch: ${errMessage(e)}`);
    }
  },
};

// ---------------------------------------------------------------------------

interface ConfirmArgs {
  batch_id?: string;
  thread_ids?: string[];
}

const confirmBatch: AgentTool<ConfirmArgs> = {
  name: 'confirm_batch',
  description: 'Execute a previewed batch after the user explicitly confirms. Pass the batch_id from batch_action (omit to use the most recent pending preview). thread_ids narrows to a subset the user kept.',
  input_schema: {
    type: 'object',
    properties: {
      batch_id: { type: 'string' },
      thread_ids: { type: 'array', items: { type: 'string' }, description: 'Subset to act on; default = all selected items.' },
    },
    additionalProperties: false,
  },
  statusLabel: 'Doing the batch…',
  async execute(ctx, args) {
    try {
      const batchId = args.batch_id || (await getLatestPendingBatch(ctx.uid))?.id;
      if (!batchId) return fail(ctx, 'There is no pending batch to confirm — ask for the preview again.');
      const result = await executeBatch({ uid: ctx.uid, accessToken: ctx.accessToken, batchId, selectedThreadIds: args.thread_ids });
      const at = Date.now(); // the undo window starts when the batch finished, not when the turn started
      const undoUntil = result.undoData ? at + ACTION_UNDO_WINDOW_MS : undefined;
      ctx.patchSession({ pendingBatch: undefined });
      ctx.emit({ type: 'batch_done', batchId, count: result.count, undoUntil });
      if (result.undoData) {
        // lastAction (and, in voice, the undo stack) written through, the `action` event and the ledger line (tools/record.ts).
        await recordAction(ctx, { kind: 'batch', threadIds: result.threadIds, label: result.label, undoData: result.undoData });
      } else {
        ctx.emit({ type: 'action', action: result.action === 'unsubscribe' ? 'unsubscribe' : 'batch', threadIds: result.threadIds, label: result.label });
        ctx.log({ kind: 'batch', label: result.label });
      }
      // Threads that left the inbox leave the queue too; if the open one went, the focus advances.
      const removesFromList = (result.action === 'archive' || result.action === 'snooze') && ctx.session.focus.folder === 'inbox';
      const advance = removesFromList ? await advanceAfterRemoval(ctx, result.threadIds) : { hint: '', moved: false };
      const problems = [
        result.skipped.length ? `${result.skipped.length} skipped (no one-click unsubscribe)` : '',
        result.failed.length ? `${result.failed.length} failed (${result.failed.map((f) => f.reason).slice(0, 2).join('; ')})` : '',
      ].filter(Boolean);
      const spoken = `${result.label}.${result.undoData ? ` Say undo in the next ${spokenDuration(ACTION_UNDO_WINDOW_MS)} if you change your mind.` : ''}${problems.length ? ` ${problems.join(', ')}.` : ''}`;
      return {
        content: `${result.label}. ${problems.join('. ')}${result.undoData ? ` Undo is available for ${spokenDuration(ACTION_UNDO_WINDOW_MS)} via undo_last_action.` : ''}${advance.hint} Spoken: "${spoken}"`,
        endTurn: advance.moved && ctx.mode === 'text',
      };
    } catch (e) {
      if (e instanceof BatchError) return fail(ctx, e.message);
      return fail(ctx, `The batch failed: ${errMessage(e)}. Nothing else was changed.`);
    }
  },
};

const cancelBatchTool: AgentTool<{ batch_id?: string }> = {
  name: 'cancel_batch',
  description: 'Discard a previewed batch without doing anything. Use when the user says no, cancel, or changes their mind before confirming.',
  input_schema: { type: 'object', properties: { batch_id: { type: 'string' } }, additionalProperties: false },
  statusLabel: 'Cancelling…',
  async execute(ctx, args) {
    try {
      const batchId = args.batch_id || (await getLatestPendingBatch(ctx.uid))?.id;
      if (batchId) await cancelBatch(ctx.uid, batchId);
      ctx.patchSession({ pendingBatch: undefined });
      ctx.emit({ type: 'batch_cancelled', batchId });
      ctx.emit({ type: 'notice', text: 'Batch cancelled — nothing was changed.' });
      return { content: 'Cancelled. Nothing was changed.' };
    } catch (e) {
      return fail(ctx, `Couldn't cancel: ${errMessage(e)}`);
    }
  },
};

// ---------------------------------------------------------------------------

interface RememberArgs {
  email: string;
  note: string;
  name?: string;
  relationship?: string;
}

const rememberContactTool: AgentTool<RememberArgs> = {
  name: 'remember_contact',
  description: 'Save a note about a person for future conversations ("remember that Sarah is my accountant", "always cc Tom when writing to Lisa"). Keyed by email address.',
  input_schema: {
    type: 'object',
    properties: {
      email: { type: 'string' },
      note: { type: 'string', description: 'What to remember, in one or two sentences.' },
      name: { type: 'string' },
      relationship: { type: 'string', description: 'e.g. "accountant", "manager", "landlord".' },
    },
    required: ['email', 'note'],
    additionalProperties: false,
  },
  statusLabel: 'Remembering…',
  async execute(ctx, args) {
    try {
      if (!args.email.includes('@')) return fail(ctx, 'I need an email address to remember a contact.');
      const c = await rememberContact(ctx.uid, args.email, args.note, { name: args.name, relationship: args.relationship });
      ctx.log({ kind: 'memory', label: `Remembered about ${c.name || c.email}: ${args.note}` });
      ctx.emit({ type: 'notice', text: `Noted about ${c.name || c.email}.` });
      return { content: `Saved. ${c.name || c.email}: ${c.notes.join('; ')}${c.relationship ? ` (${c.relationship})` : ''}` };
    } catch (e) {
      return fail(ctx, `Couldn't save that: ${errMessage(e)}`);
    }
  },
};

const recallContactTool: AgentTool<{ email: string }> = {
  name: 'recall_contact',
  description: 'What do we know about this person: saved notes, relationship, how often and how recently they have been in touch. Use for "who is this", "what did I say about X".',
  input_schema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'], additionalProperties: false },
  statusLabel: (args) => `Looking up ${args.email}…`,
  readOnly: true,
  startLabel: 'Looking them up…',
  async execute(ctx, args) {
    try {
      const c = await recallContact(ctx.uid, args.email);
      if (!c) return { content: `Nothing saved about ${args.email}. Offer get_contact_history for past exchanges.` };
      const when = c.lastInteractionAt ? new Date(c.lastInteractionAt).toDateString() : 'unknown';
      return {
        content: [
          `${c.name || c.email}${c.relationship ? ` — ${c.relationship}` : ''}`,
          c.notes.length ? `Notes: ${c.notes.join('; ')}` : 'No notes.',
          `Interactions: ${c.interactionCount ?? 0}, last ${when}${c.lastSubject ? ` ("${c.lastSubject}")` : ''}.`,
        ].join('\n'),
      };
    } catch (e) {
      return fail(ctx, `Couldn't look that up: ${errMessage(e)}`);
    }
  },
};

const contactHistoryTool: AgentTool<{ email: string; max?: number }> = {
  name: 'get_contact_history',
  description: 'Recent emails exchanged with an address (subject, date, snippet) from Gmail search. Use for "when did I last write to X", "what were we discussing".',
  input_schema: {
    type: 'object',
    properties: { email: { type: 'string' }, max: { type: 'integer', minimum: 1, maximum: 10 } },
    required: ['email'],
    additionalProperties: false,
  },
  statusLabel: (args) => `Searching mail with ${args.email}…`,
  readOnly: true,
  startLabel: 'Looking them up…',
  async execute(ctx, args) {
    try {
      const items = await getContactHistory({ accessToken: ctx.accessToken, email: args.email, max: args.max, signal: ctx.signal });
      if (items.length === 0) return { content: `No mail found with ${args.email}.` };
      return {
        content: items.map((h) => `- ${new Date(h.date).toDateString()} — ${h.from}: "${h.subject}" — ${h.snippet} [thread ${h.threadId}]`).join('\n'),
      };
    } catch (e) {
      return fail(ctx, `Couldn't search: ${errMessage(e)}`);
    }
  },
};

// ---------------------------------------------------------------------------

const learnMyStyle: AgentTool<{ sample_size?: number }> = {
  name: 'learn_my_style',
  description: 'Learn the user\'s writing voice from their recent sent mail and save it so future drafts sound like them. Use when they ask you to learn / match / copy their style.',
  input_schema: { type: 'object', properties: { sample_size: { type: 'integer', minimum: 10, maximum: 80 } }, additionalProperties: false },
  statusLabel: 'Learning your style from sent mail…',
  async execute(ctx, args) {
    try {
      const p = await learnStyleProfile({ uid: ctx.uid, accessToken: ctx.accessToken, userEmail: ctx.userEmail, sampleSize: args.sample_size, signal: ctx.signal });
      ctx.log({ kind: 'memory', label: `Learned writing style from ${p.sampleCount} sent emails` });
      ctx.emit({ type: 'notice', text: `Learned your style from ${p.sampleCount} sent emails.` });
      return { content: `Done — learned from ${p.sampleCount} sent emails. ${p.formality} Sign-off: ${p.signOff}. Future drafts will use this; the user can edit the summary in Settings → Drafting Preferences.` };
    } catch (e) {
      return fail(ctx, `Couldn't learn your style: ${errMessage(e)}`);
    }
  },
};

// ---------------------------------------------------------------------------

/** Typed tools collapse to the registry's `Record<string, unknown>` arg shape; the loop validates args against input_schema. */
function register<Args>(tool: AgentTool<Args>): AgentTool {
  return tool as unknown as AgentTool;
}

export const INTELLIGENCE_TOOLS: AgentTool[] = [
  register(getInboxBrief),
  register(startTriage),
  register(listWaitingOn),
  register(batchAction),
  register(confirmBatch),
  register(cancelBatchTool),
  register(rememberContactTool),
  register(recallContactTool),
  register(contactHistoryTool),
  register(learnMyStyle),
];
