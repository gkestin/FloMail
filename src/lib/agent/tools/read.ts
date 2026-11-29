/**
 * Reading tools for the model's own reasoning: get_email_content (verbatim,
 * quotes + signatures stripped), show_summary (summary card with sources),
 * show_passage ("where does it say that?") and get_session_ledger. Reading OUT
 * LOUD is tools/read-aloud.ts.
 */
import type { EmailMessage, EmailThread } from '@/types';
import { locateQuote, readerText } from '../intro-text';
import { cachedIntroEntry } from '../intros';
import { messageBodyText } from '../prompt';
import { isBrief } from '../speech-policy';
import { stripQuotedAndSignature } from '../text';
import type { AgentContext, AgentTool, Evidence, SummarySentence, ToolResult } from '../types';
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

// ---------------------------------------------------------------------------
// "Where does it say that?" (VOICE-UX-V2 §12.7.1)
// ---------------------------------------------------------------------------

export interface PassagePick {
  /** The passage as it stands in message `messageId`'s reader text. */
  quote: string;
  messageId?: string;
  /** The summary sentence (0-based) it is the pointer of. */
  sentence?: number;
}

export interface PassageAsk {
  /** Exact words of the email the model quotes ("where does it say the room changed?"). */
  quote?: string;
  /** The summary sentence the user means, 0-based. */
  sentence?: number;
  /** Words of the summary sentence the user means ("where does it say the 14th?"). */
  about?: string;
  /** The sentence the client says the user last heard or tapped (voice.summarySentence), 0-based. */
  heard?: number;
}

const ABOUT_STOP = new Set(['the', 'and', 'that', 'this', 'she', 'he', 'they', 'it', 'is', 'was', 'are', 'for', 'with', 'about', 'from', 'where', 'does', 'say', 'says', 'said', 'what', 'you', 'your', 'her', 'his', 'their', 'there', 'part']);

function wordsOf(text: string): string[] {
  return text.toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !ABOUT_STOP.has(w));
}

/** The passage `quote` names in the thread (newest message first), as it stands there. */
function locateInThread(thread: Pick<EmailThread, 'messages'>, quote: string, messageId?: string): { quote: string; messageId: string } | null {
  const messages = messageId ? thread.messages.filter((m) => m.id === messageId) : [...thread.messages].reverse();
  for (const m of messages) {
    const hit = locateQuote(readerText(m), quote);
    if (hit) return { quote: hit, messageId: m.id };
  }
  return null;
}

/** The sentence `about` names: the most shared words (≥ 1), the later sentence on a tie. */
function sentenceAbout(sentences: SummarySentence[], about: string): number | undefined {
  const asked = new Set(wordsOf(about));
  let best: number | undefined;
  let bestScore = 0;
  sentences.forEach((s, i) => {
    const score = wordsOf(`${s.text} ${s.quote ?? ''}`).filter((w) => asked.has(w)).length;
    if (score > 0 && score >= bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best;
}

/**
 * The passage "where does it say that?" means, in this order: the model's own `quote` (exact words of
 * the email, located in a message's reader text — a quote found nowhere points at nothing); the summary
 * sentence asked for (`sentence`, or the one `about` names); the one the client reports as last heard or
 * tapped; else the last sentence spoken. A sentence without a pointer, or whose quote is no longer in its
 * message, points at nothing. Null: say so — never a nearby passage instead. Pure.
 */
export function pickPassage(thread: Pick<EmailThread, 'messages'>, sentences: SummarySentence[] | null, ask: PassageAsk): PassagePick | null {
  const list = sentences ?? [];
  if (ask.quote) {
    const hit = locateInThread(thread, ask.quote);
    if (hit) {
      const sentence = list.findIndex((s) => !!s.quote && (s.messageId ?? hit.messageId) === hit.messageId && (locateQuote(s.quote, hit.quote) || locateQuote(hit.quote, s.quote)));
      return { ...hit, ...(sentence >= 0 ? { sentence } : {}) };
    }
    if (ask.sentence === undefined && !ask.about) return null;
  }
  const valid = (i: number | undefined): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < list.length;
  const index = valid(ask.sentence) ? ask.sentence : ask.about ? sentenceAbout(list, ask.about) : valid(ask.heard) ? ask.heard : list.length ? list.length - 1 : undefined;
  if (!valid(index)) return null;
  const chosen = list[index];
  if (!chosen.quote) return null;
  const hit = locateInThread(thread, chosen.quote, chosen.messageId);
  return hit ? { ...hit, sentence: index } : null;
}

const MAX_SPOKEN_QUOTE_WORDS = 40;
export const NO_PASSAGE_LINE = 'There’s nothing to point to for that.';

/** Brief: nothing (the marked passage is the answer). Full: the passage itself, as the email says it. */
export function passageLine(attention: AgentContext['attention'], quote: string): string | null {
  if (isBrief(attention)) return null;
  const words = quote.replace(/\s+/g, ' ').trim().split(' ');
  const said = words.length > MAX_SPOKEN_QUOTE_WORDS ? `${words.slice(0, MAX_SPOKEN_QUOTE_WORDS).join(' ')}…` : words.join(' ');
  return `It says: “${said}”`;
}

/** The thread a `thread` argument names: "current" / absent = the email on screen (or the one the user saw), "r2" = a result, else an id. */
function threadIdOf(ctx: AgentContext, args: Record<string, unknown>): string | undefined {
  const t = stringArg(args, 'thread') ?? stringArg(args, 'thread_id');
  if (!t || t === 'current' || t === 'this') return currentThreadId(ctx);
  if (/^r\d+$/i.test(t)) return ctx.session.results?.refs.find((r) => r.ref === t.toLowerCase())?.threadId;
  return t;
}

/**
 * An answer's evidence as the model cites it (cite: quote, thread?, message?), checked: the quote must be
 * in that email's reader text (forgiving case, whitespace, quotes and dashes) and comes back as the
 * email has it. Null: not in the email — nothing is attached.
 */
export async function citedEvidence(ctx: AgentContext, args: Record<string, unknown>): Promise<Evidence | null> {
  const quote = stringArg(args, 'quote');
  const threadId = threadIdOf(ctx, args);
  if (!quote || !threadId) return null;
  const thread = await ctx.getThread(threadId).catch(() => null);
  if (!thread) return null;
  const messageId = stringArg(args, 'message');
  const hit = locateInThread(thread, quote, messageId && thread.messages.some((m) => m.id === messageId) ? messageId : undefined);
  return hit ? { threadId: thread.id, messageId: hit.messageId, quote: hit.quote } : null;
}

/** The summary of `threadId` on its card (the cached intro), for a sentence asked for by number or words. */
async function cardSentencesOf(ctx: AgentContext, threadId: string): Promise<SummarySentence[] | null> {
  const last = ctx.session.lastHeard?.summary;
  if (last && last.threadId === threadId) return last.sentences;
  const entry = await cachedIntroEntry(ctx, threadId).catch(() => null);
  return entry?.summary?.sentences ?? null;
}

interface PassageFound extends PassagePick {
  threadId: string;
  from: 'summary' | 'answer';
}

/**
 * What "where does it say that?" points at (C0.2): the model's explicit ask (a quote of the email, or a
 * summary sentence by number / words) — else the LAST LINE HEARD: a summary sentence (the one the client
 * says was heard, else its last) or an answer's evidence. Nothing heard has evidence → null.
 */
async function findPassage(ctx: AgentContext, args: Record<string, unknown>): Promise<PassageFound | null> {
  const heard = ctx.session.lastHeard;
  const quote = stringArg(args, 'quote');
  const about = stringArg(args, 'about');
  const n = typeof args.sentence === 'number' ? args.sentence : Number.parseInt(String(args.sentence ?? ''), 10);
  const sentence = Number.isFinite(n) ? n - 1 : undefined; // the model counts from 1
  if (quote || about || sentence !== undefined) {
    const threadId = heard?.summary && !stringArg(args, 'thread') && !quote ? heard.summary.threadId : threadIdOf(ctx, args);
    const thread = threadId ? await ctx.getThread(threadId).catch(() => null) : null;
    if (!thread) return null;
    const pick = pickPassage(thread, await cardSentencesOf(ctx, thread.id), { quote, about, sentence });
    return pick ? { ...pick, threadId: thread.id, from: pick.sentence !== undefined ? 'summary' : 'answer' } : null;
  }
  // Before anything was heard in this session: the summary on the card of the email on screen.
  if (!heard) {
    const threadId = currentThreadId(ctx);
    const thread = threadId ? await ctx.getThread(threadId).catch(() => null) : null;
    const sentences = thread ? await cardSentencesOf(ctx, thread.id) : null;
    const pick = thread && sentences ? pickPassage(thread, sentences, {}) : null;
    return pick && thread ? { ...pick, threadId: thread.id, from: 'summary' } : null;
  }
  if (heard.summary) {
    const thread = await ctx.getThread(heard.summary.threadId).catch(() => null);
    if (!thread) return null;
    // The client's sentence counts only for the summary that is the last line heard.
    const client = ctx.summarySentence && ctx.summarySentence.threadId === thread.id ? ctx.summarySentence.sentence : undefined;
    const pick = pickPassage(thread, heard.summary.sentences, { heard: client });
    return pick ? { ...pick, threadId: thread.id, from: 'summary' } : null;
  }
  for (const e of heard.evidence ?? []) {
    const thread = await ctx.getThread(e.threadId).catch(() => null);
    const hit = thread ? locateInThread(thread, e.quote, e.messageId) : null;
    if (hit && thread) return { ...hit, threadId: thread.id, from: 'answer' };
  }
  return null;
}

async function showPassage(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const found = await findPassage(ctx, args);
  if (!found) return { content: 'There is nothing to point to: the last thing the user heard rests on no passage of an email (or the quote is not in it). Nothing was shown; the app told the user.', spoken: NO_PASSAGE_LINE, endTurn: true };
  ctx.emit({ type: 'passage', threadId: found.threadId, ...(found.messageId ? { messageId: found.messageId } : {}), quote: found.quote, ...(found.sentence !== undefined ? { sentence: found.sentence } : {}), from: found.from });
  const spoken = passageLine(ctx.attention, found.quote);
  const evidence: Evidence[] = [{ threadId: found.threadId, ...(found.messageId ? { messageId: found.messageId } : {}), quote: found.quote }];
  return {
    content: `The email is on screen scrolled to the passage, marked: "${found.quote}". The app ${spoken ? 'read it out' : 'said nothing'}.`,
    endTurn: true,
    ...(spoken ? { spoken, spokenEvidence: evidence } : {}),
    note: 'Showed where it says that',
  };
}

export const showPassageTool: AgentTool = {
  name: 'show_passage',
  description: 'Show where the email says something: the email scrolled to the passage, marked (code-only; v2: get_email show=source).',
  input_schema: {
    type: 'object',
    properties: {
      sentence: { type: 'integer', description: 'The summary sentence the user means, 1-based.' },
      about: { type: 'string' },
      quote: { type: 'string' },
      thread_id: { type: 'string' },
    },
    required: [],
  },
  statusLabel: 'Finding it…',
  readOnly: true,
  modes: ['voice'],
  execute: showPassage,
};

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
