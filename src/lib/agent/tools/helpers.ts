/**
 * Small shared helpers for tool implementations.
 */
import type { EmailThread } from '@/types';
import type { AgentContext, ToolResult } from '../types';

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
  return last?.from?.name || last?.from?.email?.split('@')[0] || 'someone';
}

export function shortSubject(thread: EmailThread | null | undefined, max = 60): string {
  const s = (thread?.subject || '(no subject)').replace(/^(re|fwd?|fw):\s*/gi, '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** "'Re: budget' from Sarah" — used in labels and ledger lines. */
export function describeThread(thread: EmailThread | null | undefined): string {
  return `'${shortSubject(thread)}' from ${senderName(thread)}`;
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
