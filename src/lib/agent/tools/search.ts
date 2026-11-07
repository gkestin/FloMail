/**
 * search_emails (Gmail), web_search (Tavily) and browse_url (Tavily extract
 * with a plain-fetch fallback behind an SSRF guard). Ported from
 * app/api/ai/chat/stream/route.ts, app/api/search and app/api/browse.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { EmailThread } from '@/types';
import { messageBodyText } from '../prompt';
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

interface TavilySearchResponse {
  answer?: string;
  results?: { title: string; url: string; content: string }[];
}

async function webSearch(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = stringArg(args, 'query')?.trim();
  if (!query) return fail('query is required.');
  const apiKey = process.env.TAVILY_API_KEY;
  if (!apiKey) return fail('Web search is not configured on this server (TAVILY_API_KEY missing).');
  let data: TavilySearchResponse;
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, query, search_depth: 'basic', include_answer: true, include_raw_content: false, max_results: 5 }),
      signal: ctx.signal,
    });
    if (!res.ok) return fail(`Web search failed (${res.status}).`);
    data = (await res.json()) as TavilySearchResponse;
  } catch (e) {
    return fail(`Web search failed: ${errorText(e)}`);
  }
  const lines = (data.results || []).map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${(r.content || '').slice(0, 500)}`);
  ctx.log({ kind: 'search', label: `Searched the web for "${query}"` });
  return ok(`Web search results for "${query}":\n\n${data.answer ? `Summary: ${data.answer}\n\n` : ''}${lines.length ? `Sources:\n${lines.join('\n\n')}` : 'No results found.'}`);
}

// ---------------------------------------------------------------------------
// browse_url (with SSRF guard)
// ---------------------------------------------------------------------------

function isPrivateIPv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
  const v4 = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return v4 ? isPrivateIPv4(v4[1]) : false;
}

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind === 6) return isPrivateIPv6(ip);
  return true;
}

/** Rejects non-http(s) schemes, localhost-style hosts and private/link-local addresses. */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http(s) URLs can be opened');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('That address is not reachable from here');
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('That address is not reachable from here');
    return url;
  }
  const addrs = await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('That address is not reachable from here');
  return url;
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
    .replace(/<\/?(p|div|br|h[1-6]|li|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

const MAX_PAGE_CHARS = 10_000;

async function fetchPagePlain(url: URL, signal?: AbortSignal): Promise<{ title: string; content: string }> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FloMail/2.0)', Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5' },
    redirect: 'manual',
    signal,
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    if (!loc) throw new Error('Redirect without location');
    const next = await assertPublicHttpUrl(new URL(loc, url).toString());
    return fetchPagePlain(next, signal);
  }
  if (!res.ok) throw new Error(`Failed to fetch: ${res.status}`);
  const type = res.headers.get('content-type') || '';
  if (!type.includes('text/html') && !type.includes('text/plain')) return { title: url.toString(), content: `This URL points to a ${type} file, not a webpage.` };
  const html = await res.text();
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || url.toString();
  return { title, content: htmlToText(html).slice(0, MAX_PAGE_CHARS) };
}

interface TavilyExtractResponse {
  results?: { raw_content?: string }[];
}

async function fetchPageTavily(url: URL, apiKey: string, signal?: AbortSignal): Promise<{ title: string; content: string } | null> {
  const res = await fetch('https://api.tavily.com/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, urls: [url.toString()] }),
    signal,
  });
  if (!res.ok) return null;
  const data = (await res.json()) as TavilyExtractResponse;
  const raw = data.results?.[0]?.raw_content;
  if (!raw) return null;
  const title = raw.split('\n').find((l) => l.trim())?.slice(0, 100) || url.toString();
  return { title, content: raw.length > MAX_PAGE_CHARS ? `${raw.slice(0, MAX_PAGE_CHARS)}\n\n[Content truncated...]` : raw };
}

async function browseUrl(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const raw = stringArg(args, 'url')?.trim();
  if (!raw) return fail('url is required.');
  let url: URL;
  try {
    url = await assertPublicHttpUrl(raw);
  } catch (e) {
    return fail(errorText(e));
  }
  try {
    const apiKey = process.env.TAVILY_API_KEY;
    const page = (apiKey && (await fetchPageTavily(url, apiKey, ctx.signal))) || (await fetchPagePlain(url, ctx.signal));
    ctx.log({ kind: 'browse', label: `Read ${url.hostname}` });
    return ok(`Content from ${page.title}:\n\n${page.content}`);
  } catch (e) {
    return fail(`Could not read that page: ${errorText(e)}`);
  }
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
  execute: searchEmails,
};

export const webSearchTool: AgentTool = {
  name: 'web_search',
  description: 'Search the web for current information (news, prices, weather, facts to verify, anything not in your training data).',
  input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Specific search query.' } }, required: ['query'] },
  statusLabel: 'Searching the web…',
  execute: webSearch,
};

export const browseUrlTool: AgentTool = {
  name: 'browse_url',
  description: 'Fetch and read the main text of a public web page (a link from an email, a URL the user gives you).',
  input_schema: { type: 'object', properties: { url: { type: 'string', description: 'Full http(s) URL.' } }, required: ['url'] },
  statusLabel: 'Reading webpage…',
  execute: browseUrl,
};
