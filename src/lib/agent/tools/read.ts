/**
 * Reading tools for the model's own reasoning: get_email_content (verbatim,
 * quotes + signatures stripped), show_summary (summary card with sources) and
 * get_session_ledger. Reading OUT LOUD is tools/read-aloud.ts.
 */
import type { EmailMessage, EmailThread } from '@/types';
import { messageBodyText } from '../prompt';
import { stripQuotedAndSignature } from '../text';
import type { AgentContext, AgentTool, ToolResult } from '../types';
import { currentThreadId, fail, isToolResult, ok, requireTargetThread, stringArg, stringArrayArg } from './helpers';

const MAX_READ_CHARS = 6000;
/** One tool result never carries more than this, however many messages were asked for. */
const MAX_RESULT_CHARS = 12_000;

export function readableMessage(msg: EmailMessage): string {
  const body = stripQuotedAndSignature(messageBodyText(msg)).trim();
  const attachments = (msg.attachments || []).map((a) => `[attachment: ${a.filename}]`).join('\n');
  const text = [body, attachments].filter(Boolean).join('\n\n');
  return text.length > MAX_READ_CHARS ? `${text.slice(0, MAX_READ_CHARS)}\n[… message truncated]` : text;
}

function pickMessages(thread: EmailThread, which: string | undefined): EmailMessage[] {
  const msgs = thread.messages;
  if (!which || which === 'last' || which === 'latest') return msgs.slice(-1);
  if (which === 'all') return msgs;
  const n = Number.parseInt(which, 10);
  if (Number.isFinite(n) && n >= 1 && n <= msgs.length) return [msgs[n - 1]];
  const byId = msgs.find((m) => m.id === which);
  return byId ? [byId] : msgs.slice(-1);
}

async function getEmailContent(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const thread = await requireTargetThread(ctx, args);
  if (isToolResult(thread)) return thread;
  const picked = pickMessages(thread, stringArg(args, 'message_number'));
  if (!picked.length) return fail('This thread has no messages.');
  const parts = picked.map((m) => {
    const from = m.from.name || m.from.email;
    const date = new Date(m.date).toDateString();
    return `From ${from}, ${date}:\n${readableMessage(m)}`;
  });
  const all = parts.join('\n\n---\n\n');
  if (all.length <= MAX_RESULT_CHARS) return ok(all);
  return ok(`${all.slice(0, MAX_RESULT_CHARS)}\n[… cut at ${MAX_RESULT_CHARS} characters of ${all.length}. Ask for one message at a time: message_number "1" (oldest) to "${thread.messages.length}".]`);
}

async function showSummary(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const text = stringArg(args, 'summary');
  if (!text?.trim()) return fail('summary text is required.');
  const threadId = currentThreadId(ctx, args);
  if (!threadId) return fail('No thread is open to summarise.');
  const sourceMessageIds = stringArrayArg(args, 'source_message_ids') || [];
  ctx.emit({ type: 'summary', text: text.trim(), sourceMessageIds, threadId });
  ctx.log({ kind: 'summary', label: 'Showed a summary card', threadId });
  return ok('Summary card shown on screen. Speak or write the summary briefly now.');
}

function getSessionLedger(ctx: AgentContext): ToolResult {
  const entries = ctx.session.ledger || [];
  ctx.emit({ type: 'ledger', entries });
  if (!entries.length) return ok('Nothing has been done yet this session.');
  const lines = entries.slice(-20).map((e) => `- ${new Date(e.at).toISOString()} ${e.label}`);
  return ok(`Session actions (oldest first):\n${lines.join('\n')}`);
}

export const getEmailContentTool: AgentTool = {
  name: 'get_email_content',
  description:
    'Get the full text of a message in the open thread for your own reasoning (summaries, answering questions about it), with quoted replies and signatures removed and attachments listed as "[attachment: name]". Default: the latest message. To read an email out loud in voice mode use read_email_aloud instead.',
  input_schema: {
    type: 'object',
    properties: {
      message_number: { type: 'string', description: '"last" (default), "all", a 1-based index ("1" = oldest), or a message id.' },
    },
    required: [],
  },
  statusLabel: 'Reading email…',
  readOnly: true,
  execute: getEmailContent,
};

export const showSummaryTool: AgentTool = {
  name: 'show_summary',
  description: 'Show a summary card for the open thread on screen (2–4 sentences, with the message ids it draws on). Use when the user asks to summarise a long or multi-message thread.',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'The summary text, plain prose.' },
      source_message_ids: { type: 'array', items: { type: 'string' }, description: 'Message ids (from the thread context) the summary is based on.' },
    },
    required: ['summary'],
  },
  statusLabel: 'Summarising…',
  execute: showSummary,
};

export const getSessionLedgerTool: AgentTool = {
  name: 'get_session_ledger',
  description: 'List what you did this session (sends, archives, snoozes, drafts, navigation). Use for "what did you do?" / "what have we done?".',
  input_schema: { type: 'object', properties: {}, required: [] },
  statusLabel: 'Checking what I did…',
  readOnly: true,
  execute: async (ctx) => getSessionLedger(ctx),
};
