/**
 * Small shared helpers for tool implementations.
 */
import type { EmailThread } from '@/types';
import { displayName, firstName } from '@/lib/intelligence/heuristics';
import { formatClock } from '../memory';
import { spokenDuration } from '../speech-policy';
import { plainLabel, sentMessages } from '../text';
import { ACTION_UNDO_WINDOW_MS, UNDO_STACK_MAX_AGE_MS, type AgentContext, type ToolResult } from '../types';

export function ok(content: string, endTurn?: boolean): ToolResult {
  return endTurn ? { content, endTurn } : { content };
}

export function fail(message: string): ToolResult {
  return { content: `ERROR: ${message}` };
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function senderName(thread: EmailThread | null | undefined): string {
  const last = thread?.messages[thread.messages.length - 1];
  // Mail-derived: a plain label only (it goes into ledger lines, receipts and spoken confirmations).
  return plainLabel(last?.from?.name || last?.from?.email?.split('@')[0] || '') || 'someone';
}

export function shortSubject(thread: EmailThread | null | undefined, max = 60): string {
  const s = plainLabel((thread?.subject || '(no subject)').replace(/^(re|fwd?|fw):\s*/gi, '')) || '(no subject)';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** "'Re: budget' from Sarah" — used in labels and ledger lines. */
export function describeThread(thread: EmailThread | null | undefined): string {
  return `'${shortSubject(thread)}' from ${senderName(thread)}`;
}

function latestSender(thread: EmailThread | null | undefined): { name?: string; email: string } | undefined {
  if (!thread) return undefined;
  const sent = sentMessages(thread);
  return (sent[sent.length - 1] || thread.messages[thread.messages.length - 1])?.from;
}

/** How a spoken line names the sender of an email: a first name or a brand ("Parth", "Klarna"). */
export function spokenFirstName(thread: EmailThread | null | undefined): string {
  const from = latestSender(thread);
  return (from && plainLabel(firstName(from))) || 'someone';
}

/** The other side of a thread (for "Parth's email" when the latest message is the user's own): first name. */
export function spokenOtherName(thread: EmailThread | null | undefined, userEmail: string): string {
  if (!thread) return 'someone';
  const me = userEmail.toLowerCase();
  const other = [...sentMessages(thread)].reverse().find((m) => m.from.email.toLowerCase() !== me)?.from ?? sentMessages(thread).flatMap((m) => m.to || []).find((a) => a.email.toLowerCase() !== me);
  return (other && plainLabel(firstName(other))) || 'someone';
}

/** How an intro names the sender: the full display name ("Maya Chen"). */
export function spokenFullName(thread: EmailThread | null | undefined): string {
  const from = latestSender(thread);
  return (from && plainLabel(displayName(from))) || 'someone';
}

/**
 * The email a thread action acts on: an explicit `thread_id` (a card action's
 * own thread), else the email the user was looking at when they spoke ("it" =
 * what they saw, ctx.pronounThreadId), else the focus.
 */
export async function requireTargetThread(ctx: AgentContext, args: Record<string, unknown> = {}): Promise<EmailThread | ToolResult> {
  // A result ref that did not resolve is never "the current email" (B2).
  const ref = stringArg(args, 'thread_ref');
  if (ref) return fail(`There's no ${ref} in these results. Nothing was done.`);
  const id = currentThreadId(ctx, args);
  if (!id) return fail('No email is open. Ask the user to open one, or use open_thread / search_emails.');
  const thread = id === ctx.session.focus.threadId ? await ctx.getFocusThread() : await ctx.getThread(id).catch(() => null);
  if (!thread) return fail('Could not load that email. It may have been moved or deleted.');
  return thread;
}

/** The id of "the current email" for a thread-scoped tool: an explicit thread_id, else what the user saw (pronoun), else the focus. */
export function currentThreadId(ctx: Pick<AgentContext, 'pronounThreadId' | 'session'>, args: Record<string, unknown> = {}): string | undefined {
  return stringArg(args, 'thread_id') || ctx.pronounThreadId || ctx.session.focus.threadId;
}

/** "The current email" (see currentThreadId), or null when none is open or it cannot be loaded. */
export async function currentThread(ctx: AgentContext, args: Record<string, unknown> = {}): Promise<EmailThread | null> {
  const id = currentThreadId(ctx, args);
  if (!id) return null;
  return id === ctx.session.focus.threadId ? ctx.getFocusThread() : ctx.getThread(id).catch(() => null);
}

/** The thread a draft replies in (for how its recipients are named), when it is loaded or loadable. */
export async function draftThread(ctx: AgentContext, draft: { threadId?: string }): Promise<EmailThread | null> {
  if (!draft.threadId) return null;
  return draft.threadId === ctx.session.focus.threadId ? ctx.getFocusThread() : ctx.getThread(draft.threadId).catch(() => null);
}

export async function requireFocusThread(ctx: AgentContext): Promise<EmailThread | ToolResult> {
  if (!ctx.session.focus.threadId) return fail('No email is open. Ask the user to open one, or use open_thread / search_emails.');
  const thread = await ctx.getFocusThread();
  if (!thread) return fail('Could not load the open email. It may have been moved or deleted.');
  return thread;
}

export function isToolResult(value: unknown): value is ToolResult {
  return !!value && typeof value === 'object' && 'content' in value && typeof (value as ToolResult).content === 'string';
}

export function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' ? v : undefined;
}

export function stringArrayArg(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  return undefined;
}

export function formatWhen(date: Date, tz?: string): string {
  try {
    return date.toLocaleString('en-US', {
      timeZone: tz || 'UTC',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return date.toISOString();
  }
}

/** "10:42 AM" in the user's timezone. */
export function clockOf(ctx: AgentContext, at: number): string {
  return formatClock(at, ctx.tz);
}

/** When this session last did `kind` to the thread (for "Already archived (10:42 AM)."). */
export function lastDoneAt(ctx: AgentContext, kind: string, threadId: string): number | undefined {
  const entries = ctx.session.ledger;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind === kind && entries[i].threadId === threadId) return entries[i].at;
  }
  return undefined;
}

/**
 * A no-op that is NOT an error: the email is already in the requested state.
 * Mutating tools are idempotent, so a repeated or retried command is harmless.
 */
export function alreadyDone(ctx: AgentContext, statement: string, kind: string, threadId: string): ToolResult {
  const at = lastDoneAt(ctx, kind, threadId);
  const text = `${statement}${at ? ` (${clockOf(ctx, at)})` : ''}.`;
  return ctx.mode === 'voice' ? { content: `${text} Nothing was changed.`, spoken: text } : { content: `${text} Nothing was changed.` };
}

/** How long an action can be undone, for the model: voice walks the undo stack, text has the banner's window. */
export function undoableText(ctx: Pick<AgentContext, 'mode'>): string {
  return ctx.mode === 'voice' ? `Undoable: "undo" reverses it (for ${spokenDuration(UNDO_STACK_MAX_AGE_MS)}).` : `Undoable for ${spokenDuration(ACTION_UNDO_WINDOW_MS)}.`;
}

export function lowerFirst(text: string): string {
  return text ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
}

/** Voice-only fields of a result (text mode never ends a turn with a canned line). */
export function voiceResult(ctx: AgentContext, content: string, spoken: string, endTurn: boolean): ToolResult {
  if (ctx.mode !== 'voice') return { content };
  return endTurn ? { content, spoken, endTurn } : { content, spoken };
}

export function boolArg(args: Record<string, unknown>, key: string): boolean {
  return args[key] === true || args[key] === 'true';
}

/** Schema fragment shared by the voice tools that can finish a turn on their own. */
export const MORE_PROPERTY = {
  more: {
    type: 'boolean',
    description:
      'Voice only. Set true ONLY when the user asked for another step after this one in the same request ("archive it and read the next one"); you then keep the turn. Default false: the app confirms and introduces the next email itself.',
  },
} as const;
