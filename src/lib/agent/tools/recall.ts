/**
 * recall_session — search what happened earlier in this session beyond what
 * the model can see: the receipts of closed threads plus the immutable
 * transcript log (session-log.ts). Keyword scoring in memory over at most 200
 * recent chunks; no embeddings. Returns the three best snippets with times.
 */
import { formatClock } from '../memory';
import { loadRecentLog } from '../session-log';
import { clipText } from '../text';
import type { AgentContext, AgentTool, ToolResult } from '../types';
import { fail, ok, stringArg } from './helpers';

export interface RecallDoc {
  at: number;
  threadId?: string;
  text: string;
  source: 'receipt' | 'transcript';
}

export interface RecallHit extends RecallDoc {
  score: number;
  snippet: string;
}

const STOPWORDS = new Set(
  'a an and are as at be but by did do does for from had has have he her him his how i if in is it its me my of on or our she so that the their them then there they this to us was we were what when where which who why will with you your about earlier email emails said say told tell'.split(' '),
);
const SNIPPET_CHARS = 420;
const MAX_HITS = 3;

/** Lower-cased content words of a query (names, subjects, verbs), stopwords removed. */
export function queryTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'.@-]*/gu) || [];
  const terms = words.map((w) => w.replace(/[.'-]+$/, '')).filter((w) => w.length > 1 && !STOPWORDS.has(w));
  return [...new Set(terms)];
}

function countOf(haystack: string, term: string): number {
  let count = 0;
  for (let i = haystack.indexOf(term); i !== -1; i = haystack.indexOf(term, i + term.length)) count += 1;
  return count;
}

/** Term coverage first (each distinct term found counts 10), then frequency (capped), receipts slightly ahead. */
function scoreDoc(doc: RecallDoc, terms: string[]): number {
  const text = doc.text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const n = countOf(text, term);
    if (n) score += 10 + Math.min(n, 5);
  }
  return score ? score + (doc.source === 'receipt' ? 2 : 0) : 0;
}

/** The window of the text richest in query terms. */
function bestSnippet(text: string, terms: string[]): string {
  if (text.length <= SNIPPET_CHARS) return text;
  const lower = text.toLowerCase();
  const first = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0);
  const anchor = first.length ? Math.min(...first) : 0;
  const start = Math.max(0, Math.min(anchor - 80, text.length - SNIPPET_CHARS));
  return `${start > 0 ? '…' : ''}${clipText(text.slice(start), SNIPPET_CHARS)}`;
}

/** Pure ranking: best `limit` docs for the query; ties go to the more recent one. */
export function rankRecall(query: string, docs: RecallDoc[], threadId?: string, limit: number = MAX_HITS): RecallHit[] {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  return docs
    .filter((d) => !threadId || d.threadId === threadId)
    .map((d) => ({ ...d, score: scoreDoc(d, terms), snippet: bestSnippet(d.text, terms) }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .slice(0, limit);
}

function hitLine(hit: RecallHit, tz?: string): string {
  const where = hit.threadId ? ` · thread ${hit.threadId}` : '';
  return `[${formatClock(hit.at, tz)}${where} · ${hit.source}]\n${hit.snippet}`;
}

async function recallSession(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = stringArg(args, 'query')?.trim();
  if (!query) return fail('recall_session needs a query (a name, a subject, a few key words).');
  const threadId = stringArg(args, 'thread_id');
  const receipts: RecallDoc[] = ctx.session.receipts.map((r) => ({ ...r, source: 'receipt' as const }));
  const chunks = await loadRecentLog(ctx.uid, ctx.session.id).catch((e: unknown) => {
    console.warn('[recall_session] log unavailable', e instanceof Error ? e.message : e);
    return [];
  });
  const transcript: RecallDoc[] = chunks.map((c) => ({ at: c.at, threadId: c.threadId, text: c.text, source: 'transcript' as const }));
  const hits = rankRecall(query, [...receipts, ...transcript], threadId);
  if (!hits.length) return ok(`Nothing in this session matches "${query}". Emails themselves can be found with search_emails.`);
  return ok(`Best matches from earlier in this session (times are local):\n\n${hits.map((h) => hitLine(h, ctx.tz)).join('\n\n')}`);
}

export const recallSessionTool: AgentTool = {
  name: 'recall_session',
  description:
    'Search what happened EARLIER IN THIS SESSION beyond what you can see: receipts of emails already handled and the word-for-word transcript of those conversations. Use for "what did I say to Sam earlier?", "what did we do with the invoice email?", "which one did I snooze?". Returns up to three snippets with times. For mail itself use search_emails.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Key words: a person, a subject, an action ("Sam lunch reply", "invoice archived").' },
      thread_id: { type: 'string', description: 'Optional: only look at this thread.' },
    },
    required: ['query'],
  },
  statusLabel: 'Looking back…',
  readOnly: true,
  execute: recallSession,
};
