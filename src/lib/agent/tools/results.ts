/**
 * Mail search and its results (docs/VOICE-TOOLS.md §3, §13.10–13.13, §14.2–14.8):
 *
 *  - search_mail_run — the structured search: the person resolved through the
 *    people index, dates compiled in the user's time zone, ONE compiled query and
 *    at most one relaxation (drop the date, else the keywords; never into spam or
 *    trash unless asked), thread headers only, re-ranked locally, rows with short
 *    refs (r1…) kept in the session, the spoken line written by code (T2).
 *  - catch_up — "what's new since this morning": a results set of kind
 *    'catch_up' in queue mode, needs-you first.
 *  - open_ref / go_back / results_more / close_results — the results card, the
 *    queue of results, and the focus stack (email → results → result → page).
 *
 * Shown: `results` (the card, or the queue being walked); the focus subject
 * 'results'; `results_closed` when the set is left. Said (Brief / Full): the
 * count line, the labelled hits, "Found it." with the intro. While a read is
 * in progress the focus never moves: the answer goes in the aside (§14.3).
 */
import { displayName, firstName, isAutomatedAddress, isBulkMessage, cleanSubject } from '@/lib/intelligence/heuristics';
import type { MessageMeta, ThreadMeta } from '@/lib/intelligence/gmail-lite';
import { introNow } from '../intros';
import { mailOf, type MailSearchPage } from '../mail-backend';
import { catchUpSince, compileWhen, dateOperators, spokenClock, spokenDay, type DateSpan } from '../mail-dates';
import { loadPeople, nameScore, resolvePerson, type PersonMatch } from '../people';
import { isBrief, numberWord } from '../speech-policy';
import { asData, plainLabel } from '../text';
import { FOCUS_STACK_MAX, type AgentContext, type AgentSession, type AgentTool, type MailQuery, type MailResults, type ResultBadge, type ResultRow, type SessionFocus, type ToolResult } from '../types';
import { arriveAt, introLineFor, setFocus } from './focus';
import { fail, stringArg } from './helpers';

/** What the session keeps of a results set (refs for "the second one", "more", "back"). */
export interface StoredResults extends Omit<MailResults, 'rows'> {
  /** Up to QUEUE_MAX refs (the screen shows ≤ ROWS_SHOWN rows). */
  refs: Array<{ ref: string; threadId: string; messageId: string }>;
  rows: ResultRow[];
  /** The compiled Gmail query (for "more"). */
  q: string;
  pageToken?: string;
}

export type SessionWithResults = AgentSession & { results?: StoredResults; lastList?: { kind: 'mail' | 'web'; id: string; at: number } };

const ROWS_SHOWN = 8;
const QUEUE_MAX = 20;
const CANDIDATES = 8;
const LIST_FRESH_MS = 10 * 60_000;
const STOP_WORDS = new Set(['the', 'a', 'an', 'about', 'of', 'for', 'to', 'from', 'my', 'his', 'her', 'their', 'our', 'that', 'this', 'email', 'emails', 'message', 'messages', 'mail', 'one', 'thing', 'stuff', 're']);

const WHERE_WORDS: Record<string, string> = { all: 'all mail', inbox: 'the inbox', sent: 'Sent', archive: 'the archive', spam_trash: 'spam and trash' };

function queryOf(args: Record<string, unknown>): MailQuery {
  const q: MailQuery = {};
  for (const key of ['person', 'about', 'raw_query'] as const) if (typeof args[key] === 'string' && (args[key] as string).trim()) q[key] = (args[key] as string).trim();
  if (args.direction === 'from' || args.direction === 'to' || args.direction === 'any') q.direction = args.direction;
  if (typeof args.where === 'string' && (WHERE_WORDS[args.where] || /^label:/.test(args.where))) q.where = args.where as MailQuery['where'];
  const when = args.when as Record<string, unknown> | undefined;
  if (when && typeof when === 'object') {
    if (typeof when.phrase === 'string' && when.phrase.trim()) q.when = { phrase: when.phrase.trim() };
    else if (typeof when.after === 'string' || typeof when.before === 'string') q.when = { ...(typeof when.after === 'string' ? { after: when.after } : {}), ...(typeof when.before === 'string' ? { before: when.before } : {}) };
  }
  if (Array.isArray(args.has)) q.has = (args.has as unknown[]).filter((h): h is 'attachment' | 'pdf' | 'link' => h === 'attachment' || h === 'pdf' || h === 'link');
  if (typeof args.unread === 'boolean') q.unread = args.unread;
  if (typeof args.starred === 'boolean') q.starred = args.starred;
  if (args.intent === 'find' || args.intent === 'answer') q.intent = args.intent;
  return q;
}

/** Topic words without filler ("the lab" → ["lab"]). */
export function aboutWords(about: string | undefined): string[] {
  return (about || '').toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/).filter((w) => w && !STOP_WORDS.has(w));
}

/** The status line (T1, §6): "Searching all mail for Maya · lab…" — human words, never syntax. */
export function searchStatus(args: Record<string, unknown>): string {
  const q = queryOf(args);
  const where = q.where && /^label:/.test(q.where) ? `“${q.where.slice(6)}”` : WHERE_WORDS[q.where || 'all'];
  const what = [q.person, aboutWords(q.about).join(' ')].filter(Boolean).join(' · ');
  return `Searching ${q.where === 'sent' ? 'Sent' : where}${what ? ` for ${what}` : ''}…`;
}

/** Code-written short label of a subject (§14.6): Re:/Fwd:/[tags] stripped, the first ~5 words. */
export function rowLabel(subject: string): string {
  const words = ((subject || '').trim() ? cleanSubject(subject) : '')
    .replace(/\[[^\]]*\]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => /[\p{L}\p{N}]/u.test(w));
  return plainLabel(words.slice(0, 5).join(' ')) || 'no subject';
}

function quoteOr(values: string[]): string {
  return values.length === 1 ? values[0] : values.join(' OR ');
}

interface Compiled {
  q: string;
  /** The same query without dates (relaxation 1) and without keywords (relaxation 2). */
  withoutDates?: string;
  withoutKeywords?: string;
}

/** The ONE compiled query (§13.10). Spam / trash only when asked. */
export function compileQuery(query: MailQuery, people: Array<{ email: string }>, span: DateSpan | null, options: { literal?: boolean } = {}): Compiled {
  if (query.raw_query) return { q: query.raw_query };
  const parts: string[] = [];
  if (query.person) {
    const said = query.person.replace(/[()":{}]/g, ' ').replace(/\s+/g, ' ').trim();
    // A fuzzy match (score < 1) may be the wrong person: the name as said is searched too (minor 3).
    const literal = options.literal && said ? [/\s/.test(said) ? `"${said}"` : said] : [];
    const who = people.length ? `(${quoteOr([...people.map((p) => p.email), ...literal])})` : `(${said})`;
    if (query.direction === 'to') parts.push(`to:${who}`);
    else if (query.direction === 'any') parts.push(`{from:${who} to:${who}}`);
    else parts.push(`from:${who}`);
  }
  const where = query.where || 'all';
  if (where === 'inbox') parts.push('in:inbox');
  else if (where === 'sent') parts.push('in:sent');
  else if (where === 'archive') parts.push('-in:inbox -in:sent');
  else if (where === 'spam_trash') parts.push('{in:spam in:trash}');
  else if (where.startsWith('label:')) parts.push(`label:"${where.slice(6).replace(/"/g, '')}"`);
  for (const h of query.has || []) parts.push(h === 'attachment' ? 'has:attachment' : h === 'pdf' ? 'filename:pdf' : '(http OR https)');
  if (query.unread) parts.push('is:unread');
  if (query.starred) parts.push('is:starred');
  const keywords = aboutWords(query.about);
  const dates = dateOperators(span);
  const q = [...parts, ...keywords, ...dates].join(' ');
  return {
    q,
    ...(dates.length ? { withoutDates: [...parts, ...keywords].join(' ') } : {}),
    ...(keywords.length && parts.length ? { withoutKeywords: [...parts, ...dates].join(' ') } : {}),
  };
}

/** Where a thread lives (and "this" for the email on screen). */
export function badgesOf(thread: Pick<ThreadMeta, 'id' | 'labelIds' | 'messages'>, userEmail: string, displayed?: string): ResultBadge[] {
  const labels = new Set(thread.labelIds);
  const badges: ResultBadge[] = [];
  if (labels.has('SPAM')) badges.push('spam');
  else if (labels.has('TRASH')) badges.push('trash');
  else if (labels.has('INBOX')) badges.push('inbox');
  else {
    const last = thread.messages[thread.messages.length - 1];
    badges.push(last && last.from.email.toLowerCase() === userEmail.toLowerCase() ? 'sent' : 'archived');
  }
  if (displayed && thread.id === displayed) badges.push('this');
  return badges;
}

function isHuman(m: MessageMeta): boolean {
  return !isBulkMessage(m) && !isAutomatedAddress(m.from.email);
}

interface Ranked {
  thread: ThreadMeta;
  message: MessageMeta;
  score: number;
}

/** Local re-rank (§3.2 step 5): sender > keywords in the subject > snippet; date fit; people over bulk; Primary; threads the user took part in. */
export function rank(threads: ThreadMeta[], hits: Map<string, string>, query: MailQuery, people: PersonMatch[], span: DateSpan | null, userEmail: string): Ranked[] {
  const emails = new Set(people.map((p) => p.email.toLowerCase()));
  const words = aboutWords(query.about);
  const out: Ranked[] = [];
  for (const thread of threads) {
    const message = thread.messages.find((m) => m.id === hits.get(thread.id)) || thread.messages[thread.messages.length - 1];
    if (!message) continue;
    let score = 0;
    if (emails.has(message.from.email.toLowerCase())) score += 3;
    else if (query.person && displayName(message.from).toLowerCase().includes(query.person.toLowerCase().replace(/^the /, ''))) score += 2;
    const subject = (thread.subject || message.subject || '').toLowerCase();
    const inSubject = words.filter((w) => subject.includes(w)).length;
    if (words.length && inSubject === words.length) score += 2;
    else score += inSubject * 0.75;
    if (words.some((w) => !subject.includes(w) && (message.snippet || '').toLowerCase().includes(w))) score += 0.5;
    const core = span?.core;
    if (core && (core.after === undefined || message.date >= core.after) && (core.before === undefined || message.date < core.before)) score += 1;
    if (isHuman(message)) score += 1;
    if (message.labelIds.some((l) => /^CATEGORY_(PROMOTIONS|UPDATES|SOCIAL|FORUMS)$/.test(l))) score -= 0.5;
    if (thread.messages.some((m) => m.from.email.toLowerCase() === userEmail.toLowerCase()) && message.from.email.toLowerCase() !== userEmail.toLowerCase()) score += 0.5;
    out.push({ thread, message, score });
  }
  return out.sort((a, b) => b.score - a.score || b.message.date - a.message.date);
}

function toRow(r: Ranked, i: number, userEmail: string, displayed: string | undefined, query: MailQuery): ResultRow {
  const subject = r.thread.subject || r.message.subject || '';
  return {
    ref: `r${i + 1}`,
    threadId: r.thread.id,
    messageId: r.message.id,
    from: { ...(r.message.from.name ? { name: plainLabel(r.message.from.name) } : {}), email: r.message.from.email },
    date: r.message.date,
    subject: plainLabel(subject),
    label: rowLabel(subject),
    snippet: plainLabel(r.message.snippet || '').slice(0, 140),
    messageCount: r.thread.messages.length,
    unread: r.thread.labelIds.includes('UNREAD'),
    hasAttachments: r.thread.messages.some((m) => m.hasAttachments) || (!!query.has?.length && (query.has.includes('attachment') || query.has.includes('pdf'))),
    badges: badgesOf(r.thread, userEmail, displayed),
  };
}

/** The turn this context runs (its id when the client sent one): ids made from it are stable when a turn is replayed. */
export function turnSeed(ctx: AgentContext): string {
  const turns = ctx.session.recentTurns || [];
  return turns.length ? turns[turns.length - 1].turnId : String(ctx.now.getTime());
}

function resultsId(seed: string): string {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) | 0;
  return `res-${(h >>> 0).toString(36)}`;
}

function capitalized(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** "Maya", "the registrar" — the person as the user said it, else the resolved name. */
function whoSaid(query: MailQuery): string {
  return query.person ? plainLabel(query.person) : '';
}

function aboutSaid(query: MailQuery): string {
  return query.about ? plainLabel(query.about) : '';
}

/** "Three from Maya about the lab" / "About 40 from Maya" */
function countLine(n: number, total: number, query: MailQuery): string {
  const count = total > n ? `About ${total}` : capitalized(numberWord(n));
  const who = whoSaid(query);
  const about = aboutSaid(query);
  return `${count}${who ? ` from ${who}` : ''}${about ? ` about ${about}` : total > 1 || n > 1 ? '' : ''}`;
}

function nothingLine(query: MailQuery, span: DateSpan | null): string {
  const who = whoSaid(query);
  const about = aboutSaid(query);
  return `Nothing${who ? ` from ${who}` : ''}${about ? ` about ${about}` : ''}${span ? ` ${span.label}` : ''}.`;
}

function filterLine(query: MailQuery, people: PersonMatch[], span: DateSpan | null, total: number): string {
  const person = people[0] ? plainLabel(people[0].name || people[0].email) : query.person ? plainLabel(query.person) : '';
  const words = aboutWords(query.about).join(' ');
  const where = query.where && /^label:/.test(query.where) ? `label ${query.where.slice(6)}` : WHERE_WORDS[query.where || 'all'];
  return [person, words && `“${words}”`, span?.label, where, String(total)].filter(Boolean).join(' · ');
}

/** The lane note of a search (VOICE-UX-V2 §4.1): "Found 3 from Maya about lab", "Nothing from Maya". */
export function searchNote(query: MailQuery, people: PersonMatch[], total: number): string {
  const who = people[0] ? plainLabel((people[0].name || people[0].email).split(/[\s@]+/)[0]) : query.person ? plainLabel(query.person) : '';
  const about = aboutWords(query.about).join(' ');
  const what = `${who ? ` from ${who}` : ''}${about ? ` about ${about}` : ''}`;
  return total ? `Found ${total}${what}` : `Nothing${what || ' found'}`;
}

function traceLine(query: MailQuery, people: PersonMatch[], span: DateSpan | null, total: number, relaxed?: string): string {
  const where = query.where && /^label:/.test(query.where) ? `the label ${query.where.slice(6)}` : WHERE_WORDS[query.where || 'all'];
  const bits = [people[0] ? `from ${plainLabel(people[0].name || people[0].email)}` : query.person ? `from ${plainLabel(query.person)}` : '', aboutWords(query.about).length ? `about “${aboutWords(query.about).join(' ')}”` : '', span ? span.label : ''].filter(Boolean);
  return `Searched ${where}${bits.length ? `: ${bits.join(', ')}` : ''} → ${total} result${total === 1 ? '' : 's'}${relaxed ? ` (${relaxed} to find them)` : ''}`;
}

/** The model's view (T4): ≤ 5 compact rows with refs, no ids, no bodies. */
function modelRows(rows: ResultRow[], now: number, tz: string | undefined): string {
  return rows
    .slice(0, 5)
    .map((r) => `${r.ref} ${displayName(r.from)} · ${spokenDay(r.date, now, tz)} · “${r.subject}” · ${r.snippet.slice(0, 80)}${r.snippet.length > 80 ? '…' : ''} · ${r.messageCount} msg${r.messageCount === 1 ? '' : 's'} · ${r.badges.filter((b) => b !== 'this').join(', ')}${r.badges.includes('this') ? ' · this one (on screen)' : ''}`)
    .join('\n');
}

/** One spoken segment per row (Full labels, the aside): "Tuesday, December lab schedule." with the row's ref (C0.1). */
function rowLines(stored: Pick<StoredResults, 'id'>, rows: ResultRow[], now: number, tz: string | undefined): Array<{ text: string; ref: { resultsId: string; row: string; threadId: string } }> {
  return rows.map((r) => ({ text: `${spokenDay(r.date, now, tz)}, ${r.label}.`, ref: { resultsId: stored.id, row: r.ref, threadId: r.threadId } }));
}

// ---------------------------------------------------------------------------
// The focus stack (§14.2): email → results → result → page, ≤ FOCUS_STACK_MAX
// ---------------------------------------------------------------------------

type Level = Omit<SessionFocus, 'stack'>;

function levelOf(focus: SessionFocus): Level {
  const { stack: _stack, ...level } = focus;
  void _stack;
  return level;
}

function capped(stack: Level[]): Level[] {
  // Keep the bottom (the email the user left) and the newest levels.
  return stack.length <= FOCUS_STACK_MAX ? stack : [stack[0], ...stack.slice(stack.length - FOCUS_STACK_MAX + 1)];
}

/** The level the results card is (no email open; the queue is the set's threads). */
function resultsLevel(base: Pick<SessionFocus, 'folder'>, stored: StoredResults): Level {
  return { folder: base.folder, subject: 'results', resultsId: stored.id, queue: stored.refs.map((r) => r.threadId), index: -1, queueSource: 'results', handled: [] };
}

/** In a results set right now (its card, or one of its emails)? */
export function inResults(focus: SessionFocus): boolean {
  return focus.queueSource === 'results' || focus.subject === 'results';
}

/** The stack under a new results set: a set that replaces another keeps what was under the old one. */
function stackUnder(focus: SessionFocus): Level[] {
  if (inResults(focus)) return (focus.stack || []).filter((l) => !(l.queueSource === 'results' || l.subject === 'results'));
  return capped([...(focus.stack || []), levelOf(focus)]);
}

function storedOf(ctx: AgentContext): StoredResults | undefined {
  return (ctx.session as SessionWithResults).results;
}

function saveResults(ctx: AgentContext, stored: StoredResults): void {
  const session = ctx.session as SessionWithResults;
  session.results = stored;
  session.lastList = { kind: 'mail', id: stored.id, at: stored.at };
  ctx.patchSession({ results: stored, lastList: session.lastList } as Partial<AgentSession>);
}

function publicResults(stored: StoredResults): MailResults {
  const { refs: _refs, q: _q, pageToken: _p, ...rest } = stored;
  void _refs;
  void _q;
  void _p;
  return { ...rest, rows: stored.rows.slice(0, ROWS_SHOWN) };
}

/** Opens result `i` of the stored set: focus (email, results queue), navigate, item. */
async function openAt(ctx: AgentContext, stored: StoredResults, i: number): Promise<{ threadId: string; arrival: Awaited<ReturnType<typeof arriveAt>> }> {
  const focus = ctx.session.focus;
  const threadId = stored.refs[i].threadId;
  const inSet = inResults(focus) && focus.resultsId === stored.id;
  const stack = inSet ? (focus.subject === 'results' ? capped([...(focus.stack || []), levelOf(focus)]) : focus.stack || []) : capped([...stackUnder(focus), resultsLevel(focus, stored)]);
  const handled = inSet ? focus.handled || [] : [];
  setFocus(ctx, { folder: focus.folder, subject: 'email', threadId, queue: stored.refs.map((r) => r.threadId), index: i, queueSource: 'results', resultsId: stored.id, handled, stack });
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId } });
  const arrival = await arriveAt(ctx, threadId);
  return { threadId, arrival };
}

/** "It's archived." / "It's in spam." — where an opened result lives (Full, §13.11). */
function whereItLives(row: ResultRow | undefined): string {
  if (!row) return '';
  if (row.badges.includes('spam')) return " It's in spam.";
  if (row.badges.includes('trash')) return " It's in the trash.";
  if (row.badges.includes('archived')) return " It's archived.";
  if (row.badges.includes('sent')) return ' It is one you sent.';
  return '';
}

async function introFor(ctx: AgentContext, threadId: string, arrival: Awaited<ReturnType<typeof arriveAt>>, how: boolean | 'back'): Promise<ToolResult['intro'] | undefined> {
  const line = introLineFor(ctx, arrival, how) ?? (await introNow(ctx, threadId, how).catch(() => null));
  return line ? { threadId, text: line } : undefined;
}

// ---------------------------------------------------------------------------
// search_mail_run
// ---------------------------------------------------------------------------

/** Ids of the newest matching message per thread, in list order (≤ QUEUE_MAX threads). */
function threadsOf(page: MailSearchPage): Map<string, string> {
  const hits = new Map<string, string>();
  for (const m of page.messages) if (!hits.has(m.threadId) && hits.size < QUEUE_MAX) hits.set(m.threadId, m.id);
  return hits;
}

/** A read is in progress of the email or the page on screen (§14.3: reading wins — the focus does not move). */
function isReading(ctx: AgentContext): boolean {
  const r = ctx.reading;
  if (ctx.mode !== 'voice' || !r || r.state === 'ended') return false;
  if (r.source === 'page') return ctx.session.focus.subject === 'page' && !!ctx.session.page && r.threadId === `page:${ctx.session.page.ref}`;
  return r.threadId === ctx.session.focus.threadId;
}

async function searchMailRun(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = queryOf(args);
  if (!query.person && !query.about && !query.raw_query && !query.when && !query.has?.length && query.unread === undefined && query.starred === undefined && !query.where) return fail('Say who or what to search for (person, about, when…).');
  const mail = mailOf(ctx);
  const now = ctx.now.getTime();
  const tz = ctx.tz || 'UTC';
  const signal = ctx.signal;
  let people: PersonMatch[] = [];
  if (query.person && !query.raw_query) {
    const resolution = resolvePerson(query.person, await loadPeople(ctx.uid, now).catch(() => []), now);
    if (resolution.ambiguous) {
      const [a, b] = resolution.matches;
      const ask = `${plainLabel(a.name || a.email)} or ${plainLabel(b.name || b.email)}?`;
      return { content: `Two people match "${asData(query.person)}": ${plainLabel(a.name || '')} <${a.email}> and ${plainLabel(b.name || '')} <${b.email}>. The app asked the user which one; search again with the one they pick.`, spoken: ask, endTurn: true, trace: `Asked which ${plainLabel(query.person)}` };
    }
    const top = resolution.matches[0];
    // One person may have several addresses (work, personal): same name, close scores.
    people = top ? resolution.matches.filter((m) => m === top || (m.name && top.name && m.name.toLowerCase() === top.name.toLowerCase() && top.score - m.score < 0.1)).slice(0, 3) : [];
  }
  const span = compileWhen(query.when, now, tz);
  const exact = !!people[0] && !!query.person && nameScore(query.person, people[0]) >= 1;
  const compiled = compileQuery(query, people, span, { literal: !exact });
  let page: MailSearchPage;
  let relaxed: string | undefined;
  try {
    page = await mail.search(compiled.q, { max: QUEUE_MAX, signal });
    if (!page.messages.length && (compiled.withoutDates || compiled.withoutKeywords)) {
      // §13.10: ONE relaxation — drop the date, else the keywords. Never into spam / trash.
      const next = compiled.withoutDates ?? compiled.withoutKeywords!;
      relaxed = compiled.withoutDates ? `dropped “${span?.label}”` : `dropped “${aboutWords(query.about).join(' ')}”`;
      page = await mail.search(next, { max: QUEUE_MAX, signal });
      if (!page.messages.length) relaxed = undefined;
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    return { ...fail(`Mail search failed: ${e instanceof Error ? e.message : String(e)}`), retryable: true };
  }
  const hits = threadsOf(page);
  const ids = [...hits.keys()];
  const displayed = ctx.pronounThreadId || ctx.session.focus.threadId;
  let ranked: Ranked[] = [];
  if (ids.length) {
    const metas = await mail.threadHeaders(ids.slice(0, CANDIDATES), signal);
    ranked = rank(metas, hits, query, people, span, ctx.userEmail);
  }
  const rows = ranked.map((r, i) => toRow(r, i, ctx.userEmail, displayed, query));
  // Refs: the ranked candidates first, then the rest of the list (only ids — for a queue beyond the screen).
  const rest = ids.filter((id) => !rows.some((r) => r.threadId === id)).map((id, j) => ({ ref: `r${rows.length + j + 1}`, threadId: id, messageId: hits.get(id) || '' }));
  const refs = [...rows.map((r) => ({ ref: r.ref, threadId: r.threadId, messageId: r.messageId })), ...rest].slice(0, QUEUE_MAX);
  const total = Math.max(page.estimate, refs.length);
  const confident = !!ranked.length && !rows[0].badges.includes('spam') && (ranked.length === 1 || ranked[0].score - (ranked[1]?.score ?? 0) >= 2);
  const reading = isReading(ctx);
  const full = ctx.mode === 'voice' && !isBrief(ctx.attention);
  const queueMode = !reading && rows.length >= 4 && full && !confident && query.intent !== 'answer';
  const stored: StoredResults = {
    id: resultsId(`${ctx.session.id}|${compiled.q}|${turnSeed(ctx)}`),
    kind: 'search',
    filterLine: filterLine(query, people, span, total),
    query,
    rows,
    refs,
    total,
    hasMore: !!page.nextPageToken || total > refs.length,
    confident,
    ...(relaxed ? { relaxed } : {}),
    mode: queueMode ? 'queue' : 'card',
    at: now,
    q: relaxed ? (compiled.withoutDates ?? compiled.withoutKeywords ?? compiled.q) : compiled.q,
    ...(page.nextPageToken ? { pageToken: page.nextPageToken } : {}),
  };
  const trace = traceLine(query, people, span, total, relaxed);
  const note = searchNote(query, people, rows.length ? total : 0);
  saveResults(ctx, stored);
  ctx.emit({ type: 'results', results: publicResults(stored) });
  const relaxedLine = relaxed && span ? `Nothing ${span.label} — ` : relaxed ? `Nothing with “${aboutWords(query.about).join(' ')}” — ` : '';
  const forModel = rows.length
    ? `${rows.length} result${rows.length === 1 ? '' : 's'} (about ${total})${relaxed ? `; ${relaxed} to find them` : ''}:\n${modelRows(rows, now, tz)}`
    : `No results for ${trace.replace(/ → 0 results.*$/, '')}.`;
  const setRef = { resultsId: stored.id };
  if (!rows.length) return { content: `${forModel} The app told the user.`, spoken: nothingLine(query, span), spokenRef: setRef, endTurn: query.intent !== 'answer', trace, note };
  // While a read is in progress the focus never moves: the hits go in the aside (§14.3).
  if (reading) {
    return { content: `${forModel}\nShown beside the email being read; the focus did not move.`, spoken: `${countLine(rows.length, total, query)}:`, spokenRef: setRef, lines: rowLines(stored, rows.slice(0, 3), now, tz), endTurn: query.intent !== 'answer', trace, note };
  }
  if (confident || queueMode) {
    const { threadId, arrival } = await openAt(ctx, stored, 0);
    const intro = await introFor(ctx, threadId, arrival, false); // found / opened, not "next"
    const lead = confident ? (full ? `Found it — from ${spokenDay(rows[0].date, now, tz)}.${whereItLives(rows[0])}` : 'Found it.') : `${countLine(rows.length, total, query)} — best match first.`;
    const content = `${forModel}\nOpened ${rows[0].ref} on screen${queueMode ? ` as 1 of ${refs.length} (say next to walk them)` : ''}.`;
    if (query.intent === 'answer') return { content: `${content} Answer the user's question about it (get_email gives its text).`, trace, note };
    // "Found it." is about the row it opens; "best match first" about the set.
    const leadRef = confident ? { ...setRef, row: rows[0].ref, threadId: rows[0].threadId } : setRef;
    return { content: `${content} The app said: "${lead}"`, spoken: `${relaxedLine}${lead}`, spokenRef: leadRef, intro, endTurn: true, trace, note };
  }
  setFocus(ctx, { ...resultsLevel(ctx.session.focus, stored), stack: stackUnder(ctx.session.focus) });
  const labelled = full && rows.length <= 3;
  const line = labelled ? `${countLine(rows.length, total, query)}:` : `${countLine(rows.length, total, query)}.`;
  if (query.intent === 'answer') return { content: `${forModel}\nShown as the results card. Answer the user's question from these rows (open one with navigate open "r2" for its text).`, trace, note };
  const lines = labelled ? rowLines(stored, rows, now, tz) : [];
  return { content: `${forModel}\nShown as the results card. The app said: "${[line, ...lines.map((l) => l.text)].join(' ')}"`, spoken: `${relaxedLine}${line}`, spokenRef: setRef, ...(lines.length ? { lines } : {}), endTurn: true, trace, note };
}

export const searchMailRunTool: AgentTool = {
  name: 'search_mail_run',
  description: 'Structured mail search (internal; the model calls search_mail).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: (args) => searchStatus(args),
  startLabel: 'Searching mail…',
  spokenLabel: 'One sec — searching your mail.',
  readOnly: true,
  internal: true,
  execute: searchMailRun,
};

// ---------------------------------------------------------------------------
// catch_up (§13.17, §14.8): a results kind, queue mode, needs-you first
// ---------------------------------------------------------------------------

export function catchUpStart(ctx: Pick<AgentContext, 'session' | 'tz'>, now: number, phrase?: string): number {
  if (phrase) {
    const span = compileWhen({ phrase: /^since /.test(phrase) ? phrase : `since ${phrase}` }, now, ctx.tz) ?? compileWhen({ phrase }, now, ctx.tz);
    if (span?.after !== undefined) return span.after;
  }
  return catchUpSince((ctx.session as AgentSession & { previousVoiceSessionAt?: number }).previousVoiceSessionAt, now, ctx.tz);
}

function sinceClock(t: number, tz: string | undefined): string {
  const spoken = spokenClock(t, tz || 'UTC');
  return /:/.test(spoken) || spoken === 'noon' ? spoken : `${spoken}:00`;
}

async function catchUp(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const now = ctx.now.getTime();
  const since = typeof args.since_at === 'number' ? args.since_at : catchUpStart(ctx, now, stringArg(args, 'since'));
  const mail = mailOf(ctx);
  const q = `in:inbox after:${Math.floor(since / 1000)}`;
  const spokenSince = spokenClock(since, ctx.tz || 'UTC');
  let page: MailSearchPage;
  try {
    page = await mail.search(q, { max: QUEUE_MAX, signal: ctx.signal });
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    return { ...fail(`Could not check what is new: ${e instanceof Error ? e.message : String(e)}`), retryable: true };
  }
  const hits = threadsOf(page);
  const metas = hits.size ? await mail.threadHeaders([...hits.keys()].slice(0, QUEUE_MAX), ctx.signal) : [];
  const ranked = metas
    .map((thread) => {
      const message = thread.messages.find((m) => m.id === hits.get(thread.id)) || thread.messages[thread.messages.length - 1];
      return { thread, message, score: message && isHuman(message) && message.from.email.toLowerCase() !== ctx.userEmail.toLowerCase() ? 1 : 0 };
    })
    .filter((r): r is Ranked => !!r.message)
    .sort((a, b) => b.score - a.score || b.message.date - a.message.date);
  const query: MailQuery = { where: 'inbox', when: { phrase: `since ${spokenSince}` } };
  const displayed = ctx.pronounThreadId || ctx.session.focus.threadId;
  const rows = ranked.map((r, i) => toRow(r, i, ctx.userEmail, displayed, query));
  const needs = ranked.filter((r) => r.score > 0);
  const trace = `Caught up since ${sinceClock(since, ctx.tz)} → ${rows.length} new, ${needs.length} need${needs.length === 1 ? 's' : ''} you`;
  const note = rows.length ? `${rows.length} new since ${sinceClock(since, ctx.tz)}` : `Nothing new since ${sinceClock(since, ctx.tz)}`;
  const stored: StoredResults = {
    id: resultsId(`${ctx.session.id}|catch_up|${since}|${turnSeed(ctx)}`),
    kind: 'catch_up',
    since,
    filterLine: `Since ${sinceClock(since, ctx.tz)} · ${rows.length} new · ${needs.length} need${needs.length === 1 ? 's' : ''} you`,
    query,
    rows,
    refs: rows.map((r) => ({ ref: r.ref, threadId: r.threadId, messageId: r.messageId })),
    total: rows.length,
    hasMore: false,
    confident: false,
    mode: 'queue',
    at: now,
    q,
  };
  saveResults(ctx, stored);
  ctx.emit({ type: 'results', results: publicResults(stored) });
  if (!rows.length) return { content: `Nothing new since ${spokenSince}.`, spoken: `Nothing new since ${spokenSince}.`, spokenRef: { resultsId: stored.id }, endTurn: true, trace, note };
  const names = [...new Set(needs.map((r) => plainLabel(firstName(r.message.from))))].slice(0, 3);
  const who = names.length ? ` — ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]}` : '';
  const line = `Since ${spokenSince}: ${numberWord(rows.length)} new, ${needs.length ? `${numberWord(needs.length)} need${needs.length === 1 ? 's' : ''} you${who}` : 'none that need you'}.`;
  const { threadId, arrival } = await openAt(ctx, stored, 0);
  const intro = await introFor(ctx, threadId, arrival, false); // found / opened, not "next"
  return { content: `${rows.length} new since ${spokenSince} (needs-you first):\n${modelRows(rows, now, ctx.tz)}\nOpened r1; "next" walks them. The app said: "${line}"`, spoken: line, spokenRef: { resultsId: stored.id }, intro, endTurn: true, trace, note };
}

export const catchUpTool: AgentTool = {
  name: 'catch_up',
  description: 'What is new since a time (internal; the model calls inbox_overview catch_up).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: (args) => (typeof args.since_label === 'string' ? `Checking what’s new since ${args.since_label}…` : 'Checking what’s new…'),
  startLabel: 'Checking what’s new…',
  spokenLabel: 'One sec — checking what’s new.',
  readOnly: true,
  internal: true,
  execute: catchUp,
};

/** For the inbox_overview route: when "since" starts and how the status line says it. */
export function catchUpArgs(session: AgentSession | undefined, tz: string | undefined, since?: string): Record<string, unknown> {
  if (!session) return since ? { since } : {};
  const now = Date.now();
  const at = catchUpStart({ session, tz }, now, since);
  return { since_at: at, since_label: sinceClock(at, tz) };
}

// ---------------------------------------------------------------------------
// open_ref, go_back, results_more, close_results, the end of a results queue
// ---------------------------------------------------------------------------

/** The most recent list, while it is fresh (§14.4): "the second one" means it. */
export function lastListOf(session: AgentSession, now: number): { kind: 'mail' | 'web'; id: string; at: number } | undefined {
  const list = (session as SessionWithResults).lastList;
  return list && now - list.at < LIST_FRESH_MS ? list : undefined;
}

async function openRef(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const ref = (stringArg(args, 'ref') || '').toLowerCase();
  if (/^w\d+$/.test(ref)) {
    const { openWebRef } = await import('./web');
    return openWebRef(ctx, ref);
  }
  const stored = storedOf(ctx);
  const wanted = stringArg(args, 'results_id');
  if (!stored || (wanted && wanted !== stored.id)) return fail('Those results are gone — search again.');
  const i = stored.refs.findIndex((r) => r.ref === ref);
  if (i < 0) return fail(`There is no ${ref} in the results (${stored.refs.length} of them).`);
  const { threadId, arrival } = await openAt(ctx, stored, i);
  const row = stored.rows.find((r) => r.ref === ref);
  const full = ctx.mode === 'voice' && !isBrief(ctx.attention);
  const intro = await introFor(ctx, threadId, arrival, false); // found / opened, not "next"
  const where = full ? whereItLives(row).trim() : '';
  ctx.log({ kind: 'navigate', label: `Opened result ${ref}${row ? ` — “${row.subject}”` : ''}`, threadId });
  return { content: `Opened ${ref} (${i + 1} of ${stored.refs.length} results).`, ...(where ? { spoken: where, spokenRef: { resultsId: stored.id, row: ref, threadId } } : {}), intro, endTurn: true };
}

export const openRefTool: AgentTool = {
  name: 'open_ref',
  description: 'Open a result by its ref (internal; navigate open "r2").',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Opening it…',
  internal: true,
  execute: openRef,
};

/** Leaves the results set for the level under it (the email the user left). */
async function backToBase(ctx: AgentContext, line?: string): Promise<ToolResult> {
  const focus = ctx.session.focus;
  const stack = [...(focus.stack || [])];
  let base: Level | undefined;
  while (stack.length && !base) {
    const level = stack.pop()!;
    if (!(level.queueSource === 'results' || level.subject === 'results' || level.subject === 'page')) base = level;
  }
  if (focus.resultsId) ctx.emit({ type: 'results_closed', id: focus.resultsId });
  const next: SessionFocus = { ...(base || { folder: focus.folder, queue: [], index: -1, queueSource: 'folder' as const }), ...(stack.length ? { stack } : {}) };
  if (!next.stack) delete next.stack;
  setFocus(ctx, next);
  if (!next.threadId) {
    ctx.emit({ type: 'navigate', target: { kind: 'inbox', folder: next.folder } });
    return { content: 'Back at the inbox.', spoken: line ?? 'Back at the inbox.', endTurn: true };
  }
  ctx.emit({ type: 'navigate', target: { kind: 'thread', threadId: next.threadId } });
  const arrival = await arriveAt(ctx, next.threadId);
  ctx.log({ kind: 'navigate', label: 'Back to the email from before the search', threadId: next.threadId });
  if (line) return { content: `Back on the email from before. The app said: "${line}"`, spoken: line, endTurn: true };
  return { content: 'Back on the email from before the search.', intro: await introFor(ctx, next.threadId, arrival, 'back'), endTurn: true };
}

async function goBack(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const focus = ctx.session.focus;
  const stack = focus.stack || [];
  if (!stack.length) {
    // Nothing above: "back" is the previous email.
    const { goToPreviousEmailTool } = await import('./navigate');
    return goToPreviousEmailTool.execute(ctx, args);
  }
  const top = stack[stack.length - 1];
  if (top.subject === 'results') {
    const stored = storedOf(ctx);
    setFocus(ctx, { ...top, ...(stack.length > 1 ? { stack: stack.slice(0, -1) } : {}) });
    const n = stored ? Math.max(stored.total, stored.refs.length) : top.queue.length;
    const full = ctx.mode === 'voice' && !isBrief(ctx.attention);
    const line = stored?.mode === 'queue' && full ? `Back to the ${numberWord(n)} results — say next or narrow it.` : `Back to the ${numberWord(n)} results.`;
    ctx.log({ kind: 'navigate', label: 'Back to the search results' });
    return { content: `Back on the results card. The app said: "${line}"`, spoken: line, ...(top.resultsId ? { spokenRef: { resultsId: top.resultsId } } : {}), endTurn: true };
  }
  return backToBase(ctx);
}

export const goBackTool: AgentTool = {
  name: 'go_back',
  description: 'Up one level (internal; navigate back).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Going back…',
  internal: true,
  execute: goBack,
};

/** "next" past the end of a results queue (§14.6, §14.8): the next page, or the end said and the way back. */
export async function resultsQueueEnd(ctx: AgentContext): Promise<ToolResult> {
  const stored = storedOf(ctx);
  if (stored?.kind === 'catch_up') {
    const since = stored.since ? spokenClock(stored.since, ctx.tz || 'UTC') : 'this morning';
    return backToBase(ctx, `That's everything since ${since}.`);
  }
  if (stored?.pageToken) {
    const more = await resultsMore(ctx, { results_id: stored.id });
    if (!more.content.startsWith('ERROR')) {
      const next = storedOf(ctx);
      if (next && next.refs.length > stored.refs.length) {
        const { threadId, arrival } = await openAt(ctx, next, stored.refs.length);
        return { content: `Next page: opened ${next.refs[stored.refs.length].ref}.`, intro: await introFor(ctx, threadId, arrival, true), endTurn: true };
      }
    }
  }
  return { content: 'That was the last result.', spoken: 'That was the last result.', ...(stored ? { spokenRef: { resultsId: stored.id } } : {}), endTurn: true };
}

async function resultsMore(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const stored = storedOf(ctx);
  if (!stored || (stringArg(args, 'results_id') && stringArg(args, 'results_id') !== stored.id)) return fail('Those results are gone — search again.');
  if (!stored.pageToken) return { content: 'That is all of them.', spoken: "That's all of them.", endTurn: true };
  const mail = mailOf(ctx);
  const page = await mail.search(stored.q, { max: QUEUE_MAX, pageToken: stored.pageToken, signal: ctx.signal });
  const known = new Set(stored.refs.map((r) => r.threadId));
  const hits = new Map([...threadsOf(page)].filter(([id]) => !known.has(id)));
  const metas = hits.size ? await mail.threadHeaders([...hits.keys()].slice(0, CANDIDATES), ctx.signal) : [];
  const ranked = rank(metas, hits, stored.query, [], null, ctx.userEmail);
  const offset = stored.refs.length;
  const rows = ranked.map((r, i) => toRow(r, offset + i, ctx.userEmail, ctx.session.focus.threadId, stored.query));
  const next: StoredResults = {
    ...stored,
    rows: [...stored.rows, ...rows],
    refs: [...stored.refs, ...rows.map((r) => ({ ref: r.ref, threadId: r.threadId, messageId: r.messageId }))].slice(0, QUEUE_MAX * 3),
    hasMore: !!page.nextPageToken,
    ...(page.nextPageToken ? { pageToken: page.nextPageToken } : { pageToken: undefined }),
  };
  saveResults(ctx, next);
  ctx.emit({ type: 'results', results: { ...publicResults(next), rows: next.rows } });
  const focus = ctx.session.focus;
  if (inResults(focus) && focus.resultsId === next.id) setFocus(ctx, { ...focus, queue: next.refs.map((r) => r.threadId) });
  return { content: `${rows.length} more:\n${modelRows(rows, ctx.now.getTime(), ctx.tz)}`, spoken: rows.length ? `${capitalized(numberWord(rows.length))} more.` : "That's all of them.", spokenRef: { resultsId: next.id }, endTurn: true };
}

export const resultsMoreTool: AgentTool = {
  name: 'results_more',
  description: 'The next page of results (internal; the card\'s More).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Getting more…',
  readOnly: true,
  internal: true,
  execute: resultsMore,
};

/**
 * archive_rows (C0.1): the catch-up FYI row's "Archive all" — the rows on screen are the
 * preview, the tap is the confirm: one batch, one receipt ("✓ Archived 4 · Undo").
 */
async function archiveRows(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const stored = storedOf(ctx);
  const wanted = stringArg(args, 'results_id');
  if (!stored || (wanted && wanted !== stored.id)) return fail('Those results are gone — nothing was archived.');
  const refs = Array.isArray(args.refs) ? (args.refs as unknown[]).filter((r): r is string => typeof r === 'string') : [];
  const ids = [...new Set(refs.map((ref) => stored.refs.find((r) => r.ref === ref)?.threadId).filter((id): id is string => !!id))];
  if (!ids.length) return fail('None of those rows are in the results.');
  const { archiveList } = await import('./unsubscribe');
  return archiveList(ctx, ids, { label: (n) => `Archived ${n}`, full: (count) => `Archived ${count}.`, failed: 'them' });
}

export const archiveRowsTool: AgentTool = {
  name: 'archive_rows',
  description: 'Archive rows of a results set (internal; the card\'s Archive all).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Archiving them…',
  internal: true,
  execute: archiveRows,
};

export const closeResultsTool: AgentTool = {
  name: 'close_results',
  description: 'Close the results (internal; the card\'s ✕).',
  input_schema: { type: 'object', properties: {} },
  statusLabel: 'Closing the search…',
  internal: true,
  execute: async (ctx) => (inResults(ctx.session.focus) ? backToBase(ctx) : { content: 'No results are open.', endTurn: true }),
};

/** The state block's lines about the list on screen (refs the model may use). */
export function listLines(session: AgentSession, now: number, tz: string | undefined): string[] {
  const list = lastListOf(session, now);
  const stored = (session as SessionWithResults).results;
  if (!list || list.kind !== 'mail' || !stored || stored.id !== list.id) return [];
  const where = session.focus.subject === 'results' ? 'On screen: the results card' : inResults(session.focus) ? `On screen: result ${session.focus.index + 1} of ${session.focus.queue.length} of` : 'Most recent list:';
  const head = `${where} ${stored.kind === 'catch_up' ? 'the catch-up' : 'a mail search'} “${asData(stored.filterLine)}”${stored.relaxed ? ` (${stored.relaxed})` : ''}:`;
  return [head, modelRows(stored.rows, now, tz), 'Ordinals and "open" mean this list (navigate open "r2"); "back" returns to the level before.'];
}
