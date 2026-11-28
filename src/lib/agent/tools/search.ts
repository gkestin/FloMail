/**
 * search_emails (Gmail), web_search (Tavily) and browse_url (the shared,
 * SSRF-guarded lib/server/browse.ts). Ported from app/api/ai/chat/stream/route.ts
 * and app/api/search.
 */
import type { EmailThread } from '@/types';
import { BrowseError, browseUrl as browsePublicUrl, type BrowseResult } from '@/lib/server/browse';
import { searchWeb } from '@/lib/server/web-search';
import { messageBodyText } from '../prompt';
import { isActionLink, isTrackingRedirect, stripTracking } from '../links';
import { plainLabel } from '../text';
import type { AgentContext, AgentTool, ToolResult } from '../types';
import { errorText, fail, ok, stringArg } from './helpers';

// ---------------------------------------------------------------------------
// search_emails
// ---------------------------------------------------------------------------

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_RESULTS_CAP = 10;
const MAX_BODY_PER_MESSAGE = 1200;
const MAX_TOTAL_CHARS = 40_000;

interface ThreadListResponse {
  threads?: { id: string }[];
  resultSizeEstimate?: number;
}

async function listThreadIds(accessToken: string, query: string, max: number): Promise<{ ids: string[]; total: number }> {
  const params = new URLSearchParams({ maxResults: String(max), q: query });
  const res = await fetch(`${GMAIL_API}/threads?${params}`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Gmail search failed (${res.status})`);
  const data = (await res.json()) as ThreadListResponse;
  const ids = (data.threads || []).map((t) => t.id);
  return { ids, total: data.resultSizeEstimate ?? ids.length };
}

function formatThread(thread: EmailThread, n: number): string {
  const header = `========== RESULT ${n} (thread id ${thread.id}) ==========\nSubject: ${thread.subject}\nMessages: ${thread.messages.length}\nParticipants: ${thread.participants.map((p) => p.email).join(', ')}`;
  const msgs = thread.messages.map((m) => {
    let body = messageBodyText(m);
    if (body.length > MAX_BODY_PER_MESSAGE) body = `${body.slice(0, MAX_BODY_PER_MESSAGE)}… [truncated]`;
    return `--- From: ${m.from.name || ''} <${m.from.email}> | ${m.date}\n${body}`;
  });
  return `${header}\n\n${msgs.join('\n\n')}`;
}

async function searchEmails(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = stringArg(args, 'query')?.trim();
  if (!query) return fail('query is required (Gmail search syntax).');
  const requested = Number.parseInt(stringArg(args, 'max_results') || '5', 10);
  const max = Math.min(Number.isFinite(requested) && requested > 0 ? requested : 5, MAX_RESULTS_CAP);
  let ids: string[];
  let total: number;
  try {
    ({ ids, total } = await listThreadIds(ctx.accessToken, query, max));
  } catch (e) {
    return fail(`Email search failed: ${errorText(e)}`);
  }
  if (!ids.length) return ok(`No emails found matching: "${query}"`);
  const blocks: string[] = [];
  let used = 0;
  for (let i = 0; i < ids.length; i++) {
    const thread = await ctx.getThread(ids[i]).catch(() => null);
    if (!thread) continue;
    const block = formatThread(thread, i + 1);
    if (used + block.length > MAX_TOTAL_CHARS && blocks.length) {
      blocks.push('[… more results omitted to stay within context limits]');
      break;
    }
    used += block.length;
    blocks.push(block);
  }
  ctx.log({ kind: 'search', label: `Searched emails for "${query}" (${total} found)` });
  return ok(`EMAIL SEARCH RESULTS for "${query}" — ${total} total, showing ${blocks.length}. Use open_thread with a thread id to show one.\n\n${blocks.join('\n\n')}`);
}

// ---------------------------------------------------------------------------
// web_search (Tavily)
// ---------------------------------------------------------------------------

/** The v1 tool, on the ONE provider layer (server/web-search.ts searchWeb: Tavily fast, cached; no provider answer). */
async function webSearch(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = stringArg(args, 'query')?.trim();
  if (!query) return fail('query is required.');
  let hits: Awaited<ReturnType<typeof searchWeb>>['hits'];
  try {
    hits = (await searchWeb(query, { scope: ctx.uid, signal: ctx.signal })).hits;
  } catch (e) {
    return fail(`Web search failed: ${errorText(e)}`);
  }
  const lines = hits.map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.content}`);
  // The sources are this session's web results (session.web): the only URLs the model may open unasked (gate.ts, §13.5).
  const at = ctx.now.getTime();
  ctx.patchSession({ web: { id: `web-v1-${at.toString(36)}`, query, aboutThreadId: null, refs: hits.map((h, i) => ({ ref: `w${i + 1}`, title: plainLabel(h.title), host: h.host, url: h.url, ...(h.date ? { date: h.date } : {}), content: h.content })), at } });
  ctx.log({ kind: 'search', label: `Searched the web for "${query}"` });
  return ok(`Web search results for "${query}":\n\n${lines.length ? `Sources:\n${lines.join('\n\n')}` : 'No results found.'}`);
}

// ---------------------------------------------------------------------------
// browse_url — delegates to lib/server/browse.ts (SSRF guard on every hop,
// redirect cap, byte cap, timeout; Tavily extract with a plain-fetch fallback).
// ---------------------------------------------------------------------------

async function browseUrl(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const said = stringArg(args, 'url')?.trim();
  if (!said) return fail('url is required.');
  if (isActionLink(said) || isTrackingRedirect(said)) return fail('That link is not opened for the user (a sign-in / unsubscribe / RSVP link or a click tracker) — they can open it themselves.');
  const raw = stripTracking(said);
  let page: BrowseResult;
  try {
    page = await browsePublicUrl(raw);
  } catch (e) {
    return fail(e instanceof BrowseError ? `That address can't be opened: ${e.message}` : `Could not read that page: ${errorText(e)}`);
  }
  if (!page.success || !page.content) return fail(`Could not read that page: ${page.error || 'no readable content'}`);
  let host = raw;
  try {
    host = new URL(page.url).hostname;
  } catch {
    /* keep raw */
  }
  ctx.log({ kind: 'browse', label: `Read ${host}` });
  return ok(`Content from ${page.title || page.url}:\n\n${page.content}`);
}

export const searchEmailsTool: AgentTool = {
  name: 'search_emails',
  description:
    "Search the user's mailbox with Gmail syntax (from:, to:, subject:, has:attachment, before:, after:, newer_than:7d …). Use for previous emails from someone, emails about a topic, or to find something to open.",
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Gmail search query, e.g. "from:alice@example.com newer_than:30d".' },
      max_results: { type: 'string', description: 'Number of threads to return (default 5, max 10).' },
    },
    required: ['query'],
  },
  statusLabel: (args: Record<string, unknown>) => `Searching emails for "${String(args.query || '').slice(0, 40)}"…`,
  startLabel: 'Searching mail…',
  spokenLabel: 'One sec — searching your mail.',
  readOnly: true,
  execute: searchEmails,
};

export const webSearchTool: AgentTool = {
  name: 'web_search',
  description: 'Search the web for current information (news, prices, weather, facts to verify, anything not in your training data).',
  input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Specific search query.' } }, required: ['query'] },
  statusLabel: 'Searching the web…',
  readOnly: true,
  spokenLabel: 'One sec — searching the web.',
  execute: webSearch,
};

export const browseUrlTool: AgentTool = {
  name: 'browse_url',
  description: 'Fetch and read the main text of a public web page (a link from an email, a URL the user gives you).',
  input_schema: { type: 'object', properties: { url: { type: 'string', description: 'Full http(s) URL.' } }, required: ['url'] },
  statusLabel: 'Reading webpage…',
  readOnly: true,
  spokenLabel: 'One sec — opening the page.',
  execute: browseUrl,
};
