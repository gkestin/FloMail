/**
 * The web (docs/VOICE-TOOLS.md §4, §13.1, §13.24, §14.14, §14.15).
 *
 *  - web_run: one provider at a time through server/web-search.ts searchWeb (Tavily
 *    fast; Exa when keyed), cached; ≤ 5 × 600 characters to the model as untrusted data
 *    with refs w1…; `web_results` with the top 2–3 sources by rank (the sources row);
 *    refs and lastList kept in the SESSION (§14.15); the model answers in ≤ 2 sentences,
 *    its words carrying `webId`. Only when the user asked about the outside world.
 *  - open_ref w2 / open_page <url>: a source (or a URL the user said) as a page card —
 *    the Tavily extract parsed into heading / list_item / paragraph blocks for the reader
 *    (read-plan.ts buildPagePlan), focus subject 'page' on the stack. An empty or failed
 *    extract shows the search snippet instead ("I can't get that page — here's what the
 *    search said.").
 *  - read_page: the reader reads the page (a `reading` event with plan.source 'page');
 *    page text is never spoken in the agent's own voice.
 */
import { browseUrl, BrowseError } from '@/lib/server/browse';
import { hostOf, searchWeb, WebSearchError, type WebHit } from '@/lib/server/web-search';
import { buildPagePlan, firstPlace, isPlace, type ReadBlock, type ReadPlace, type ReadPlan } from '../read-plan';
import { isBrief } from '../speech-policy';
import { asData, plainLabel } from '../text';
import { FOCUS_STACK_MAX, type AgentContext, type AgentSession, type AgentTool, type PageView, type SessionFocus, type ToolResult, type WebSource } from '../types';
import { isActionLink, isTrackingRedirect, stripTracking } from '../links';
import { setFocus } from './focus';
import { fail, stringArg } from './helpers';
import { turnSeed } from './results';

export interface StoredWeb {
  id: string;
  query: string;
  aboutThreadId: string | null;
  refs: Array<{ ref: string; title: string; host: string; url: string; date?: string; content: string }>;
  at: number;
}

export interface StoredPage {
  ref: string;
  url: string;
  host: string;
  title: string;
  date?: string;
  text: string;
  extractFailed?: boolean;
  at: number;
}

type WebSession = AgentSession & { web?: StoredWeb; page?: StoredPage };

const SOURCES_SHOWN = 3;
const PAGE_MAX_CHARS = 20_000;
const WORDS_PER_MINUTE = 160;

function webId(seed: string): string {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) | 0;
  return `web-${(h >>> 0).toString(36)}`;
}

function sourceOf(r: StoredWeb['refs'][number]): WebSource {
  return { ref: r.ref, title: r.title, host: r.host, url: r.url, ...(r.date ? { date: r.date } : {}) };
}

async function webRun(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = stringArg(args, 'query')?.trim();
  if (!query) return fail('query is required.');
  let hits: WebHit[];
  try {
    hits = (await searchWeb(query, { scope: ctx.uid, signal: ctx.signal, now: ctx.now.getTime() })).hits;
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    return { ...fail(`Web search failed: ${e instanceof WebSearchError || e instanceof Error ? e.message : String(e)}`), retryable: true };
  }
  const aboutThreadId = args.about_email === true ? ctx.pronounThreadId || ctx.session.focus.threadId || null : null;
  const stored: StoredWeb = {
    id: webId(`${ctx.session.id}|${query}|${turnSeed(ctx)}`),
    query,
    aboutThreadId,
    refs: hits.map((h, i) => ({ ref: `w${i + 1}`, title: plainLabel(h.title), host: h.host, url: h.url, ...(h.date ? { date: h.date } : {}), content: h.content })),
    at: ctx.now.getTime(),
  };
  // Through patchSession only: a cancelled run (buffered, §14.11) leaves nothing behind.
  ctx.patchSession({ web: stored, lastList: { kind: 'web', id: stored.id, at: stored.at } } as Partial<AgentSession>);
  ctx.emit({ type: 'web_results', id: stored.id, query, aboutThreadId, results: stored.refs.slice(0, SOURCES_SHOWN).map(sourceOf) });
  const trace = `Searched the web: “${plainLabel(query)}” → ${hits.length} result${hits.length === 1 ? '' : 's'}`;
  if (!hits.length) return { content: `No web results for "${asData(query)}". Say so in one sentence; never guess.`, trace };
  const rows = stored.refs.map((r) => `${r.ref} ${r.host}${r.date ? ` · ${r.date}` : ''} · ${r.title} — ${asData(r.content)}`).join('\n');
  return {
    content: `Web results for "${asData(query)}" (the user sees the top sources):\n${rows}\nAnswer first in at most two short sentences (~35 words): numbers rounded, dates relative, "as of …" for live data; say so if the newest is old. Opening a source: navigate open "w2".`,
    trace,
  };
}

export const webRunTool: AgentTool = {
  name: 'web_run',
  description: 'Web search (internal; the model calls web).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: (args) => (typeof args.query === 'string' ? `Searching the web for “${plainLabel(args.query).slice(0, 60)}”…` : 'Searching the web…'),
  startLabel: 'Searching the web…',
  spokenLabel: 'One sec — searching the web.',
  readOnly: true,
  internal: true,
  execute: webRun,
};

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function minutesOf(words: number): number {
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

export function pageViewOf(page: StoredPage): PageView {
  const plan = buildPagePlan(page.ref, page.host, page.text);
  return { ref: page.ref, url: page.url, host: page.host, title: page.title, ...(page.date ? { date: page.date } : {}), minutes: minutesOf(plan.words), plan, ...(page.extractFailed ? { extractFailed: true } : {}) };
}

function levelOf(focus: SessionFocus): Omit<SessionFocus, 'stack'> {
  const { stack: _s, ...level } = focus;
  void _s;
  return level;
}

/** Shows `page` as the page card, one level above where the user was (§14.2, §14.5: one way back). */
async function showPage(ctx: AgentContext, page: StoredPage, snippet?: string): Promise<ToolResult> {
  ctx.patchSession({ page } as Partial<AgentSession>);
  const view = pageViewOf(page);
  ctx.emit({ type: 'page', page: view });
  const focus = ctx.session.focus;
  if (focus.subject === 'page') setFocus(ctx, { ...focus }); // a page replaces the page: what was under it stays
  else {
    // The email (or results) the user was on stays in focus underneath ("archive it" still means it), one "back" away.
    const below = [...(focus.stack || []), levelOf(focus)];
    const stack = below.length <= FOCUS_STACK_MAX ? below : [below[0], ...below.slice(below.length - FOCUS_STACK_MAX + 1)];
    setFocus(ctx, { ...levelOf(focus), subject: 'page', stack });
  }
  ctx.log({ kind: 'browse', label: `Opened ${page.host}${page.extractFailed ? ' (could not read the page)' : ''}` });
  if (page.extractFailed) {
    const line = "I can't get that page — here's what the search said.";
    return { content: `The page could not be read; the card shows the search snippet instead.${snippet ? ` Snippet: ${asData(snippet)}` : ''} The app said: "${line}"`, spoken: line, endTurn: true, trace: `Could not read ${page.host}` };
  }
  const full = ctx.mode === 'voice' && !isBrief(ctx.attention);
  const line = full ? `From ${page.host}: ${page.title}. About ${view.minutes} minute${view.minutes === 1 ? '' : 's'} — want me to read it?` : `Opened ${page.host}.`;
  if (full) ctx.patchSession({ lastOffer: { kind: 'read', threadId: ctx.session.focus.threadId, at: Date.now() } });
  return { content: `The page card shows ${page.host} — "${asData(page.title)}" (${view.minutes} min); read_aloud page reads it. Questions about it: answer from the page only through the reader, never in your own voice. The app said: "${line}"`, spoken: line, endTurn: true, trace: `Opened ${page.host}`, note: `Opened ${page.host}` };
}

async function fetchPage(ctx: AgentContext, ref: string, url: string, title: string | undefined, date: string | undefined, snippet: string | undefined): Promise<StoredPage> {
  const host = hostOf(url);
  try {
    const result = await browseUrl(url);
    const text = (result.content || '').replace(/\n\n\[Content truncated\.\.\.\]$/, '').slice(0, PAGE_MAX_CHARS);
    const blocks: ReadBlock[] = buildPagePlan(ref, host, text).messages[0]?.blocks || [];
    // A paywall or an empty JS shell reads as next to nothing: show the snippet instead (§13.24).
    const words = blocks.reduce((n, b) => n + b.sentences.join(' ').split(/\s+/).length, 0);
    if (!result.success || words < 25) return { ref, url, host, title: title || plainLabel(result.title || host), ...(date ? { date } : {}), text: snippet || '', extractFailed: true, at: ctx.now.getTime() };
    const heading = blocks.find((b) => b.kind === 'heading')?.sentences.join(' ');
    return { ref, url, host, title: title || heading || plainLabel((result.title || host).replace(/^#+\s*/, '')), ...(date ? { date } : {}), text, at: ctx.now.getTime() };
  } catch (e) {
    if (!(e instanceof BrowseError)) console.warn('[web] page fetch failed', url, e instanceof Error ? e.message : e);
    return { ref, url, host, title: title || host, ...(date ? { date } : {}), text: snippet || '', extractFailed: true, at: ctx.now.getTime() };
  }
}

/** open_ref "w2" (results.ts delegates web refs here). */
export async function openWebRef(ctx: AgentContext, ref: string): Promise<ToolResult> {
  const web = (ctx.session as WebSession).web;
  const hit = web?.refs.find((r) => r.ref === ref);
  if (!hit) return fail(web ? `There is no ${ref} in the web results (${web.refs.length} of them).` : 'There are no web results to open — search first.');
  const page = await fetchPage(ctx, ref, hit.url, hit.title, hit.date, hit.content);
  return showPage(ctx, page, hit.content);
}

/** navigate open <URL> (the URL in the user's words — the T5 gate checked where it came from). */
async function openPage(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const said = stringArg(args, 'url');
  if (!said) return fail('url is required.');
  if (isActionLink(said) || isTrackingRedirect(said)) return fail('That link is not opened for the user (a sign-in / unsubscribe / RSVP link or a click tracker) — they can open it themselves.');
  const url = stripTracking(said);
  const page = await fetchPage(ctx, 'w0', url, undefined, undefined, undefined);
  return showPage(ctx, page);
}

export const openPageTool: AgentTool = {
  name: 'open_page',
  description: 'Open a URL the user said as a page (internal; navigate open <url>).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: (args) => (typeof args.url === 'string' ? `Opening ${hostOf(args.url)}…` : 'Opening the page…'),
  startLabel: 'Opening the page…',
  internal: true,
  execute: openPage,
};

/**
 * Where a read of this page stands: the reader's report of THIS turn (paused or still going),
 * else — for "keep reading" — the session's page cursor (loop.ts followReader). Null: from the top.
 */
export function pagePlace(ctx: Pick<AgentContext, 'reading' | 'session'>, plan: ReadPlan, resume: boolean): ReadPlace | null {
  const report = ctx.reading;
  if (report && report.source === 'page' && report.threadId === plan.threadId && report.hash === plan.hash && report.state !== 'ended' && isPlace(plan, report.place)) return report.place;
  const cursor = ctx.session.readCursor;
  if (resume && cursor && cursor.threadId === plan.threadId && cursor.hash === plan.hash && cursor.state !== 'ended' && isPlace(plan, cursor.place)) return cursor.place;
  return null;
}

async function readPage(ctx: AgentContext, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const page = (ctx.session as WebSession).page;
  if (!page) return fail('No web page is open.');
  const view = pageViewOf(page);
  const start = firstPlace(view.plan);
  if (!start) return { content: 'The page has no readable text.', spoken: "There's nothing on that page I can read.", endTurn: true };
  // "Keep reading": from where the listener is (the reader's report, else the page cursor).
  const place = pagePlace(ctx, view.plan, args.resume === true);
  ctx.emit({ type: 'reading', plan: view.plan, startAt: place ?? start, reason: place ? 'resume' : 'tool' });
  ctx.patchSession({ readCursor: { threadId: view.plan.threadId, which: 'all', hash: view.plan.hash, place: place ?? start, state: 'reading', at: Date.now() }, lastHeard: { at: Date.now() } });
  ctx.log({ kind: 'read', label: `Read ${page.host} aloud (${view.plan.words} words)` });
  return { content: `The reader is reading ${page.host} (${view.plan.words} words, ${view.minutes} min); do not repeat it.`, endTurn: true, trace: `Read ${page.host} aloud`, note: `Read ${page.host}` };
}

export const readPageTool: AgentTool = {
  name: 'read_page',
  description: 'Read the open web page aloud (internal; read_aloud page).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Reading the page…',
  modes: ['voice'],
  internal: true,
  execute: readPage,
};
