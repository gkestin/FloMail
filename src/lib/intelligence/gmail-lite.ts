/**
 * Quota-light Gmail metadata access for the intelligence layer.
 *
 * `lib/gmail.ts` already covers actions (archive, star, snooze, fetchThread…)
 * and is reused for those. What it does not offer is a cheap, header-only
 * thread read that keeps the List-Unsubscribe / List-Id / Precedence headers
 * we need for noise detection. This module fills exactly that gap using
 * `format=metadata` (no body parts are transferred) and paced batches.
 *
 * Server-only: tokens are minted server-side (google-tokens.ts).
 */
import 'server-only';
import { parseFrom, parseAddressList } from '@/lib/email-parsing';
import { decodeHtmlEntities } from '@/lib/gmail';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Headers requested with format=metadata. Keep this list short: it is per message. */
const META_HEADERS = [
  'From',
  'To',
  'Cc',
  'Subject',
  'Date',
  'Reply-To',
  'List-Unsubscribe',
  'List-Unsubscribe-Post',
  'List-Id',
  'Precedence',
  'Auto-Submitted',
  'Content-Type',
];

export interface AddressMeta {
  name?: string;
  email: string;
}

export interface MessageMeta {
  id: string;
  threadId: string;
  from: AddressMeta;
  to: AddressMeta[];
  cc: AddressMeta[];
  subject: string;
  snippet: string;
  /** Epoch ms (Gmail internalDate, falling back to the Date header). */
  date: number;
  labelIds: string[];
  replyTo?: string;
  listUnsubscribe?: string;
  listUnsubscribePost?: string;
  listId?: string;
  precedence?: string;
  autoSubmitted?: string;
  /** The message carries files (top-level multipart/mixed). */
  hasAttachments?: boolean;
}

export interface ThreadMeta {
  id: string;
  subject: string;
  snippet: string;
  /** Chronological (oldest first), as Gmail returns them. */
  messages: MessageMeta[];
  /** Union of message labels. */
  labelIds: string[];
  lastMessageAt: number;
  historyId?: string;
}

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailMessageResource {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: { mimeType?: string; headers?: GmailHeader[] };
}

interface GmailThreadResource {
  id: string;
  historyId?: string;
  messages?: GmailMessageResource[];
}

export class GmailHttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'GmailHttpError';
  }
}

function authHeaders(accessToken: string): HeadersInit {
  return { Authorization: `Bearer ${accessToken}` };
}

async function gmailGet<T>(accessToken: string, path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${GMAIL_API_BASE}/${path}`, { headers: authHeaders(accessToken), signal });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GmailHttpError(res.status, `Gmail ${path.split('?')[0]} failed: ${res.status} ${text.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export async function gmailPost<T>(accessToken: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${GMAIL_API_BASE}/${path}`, {
    method: 'POST',
    headers: { ...authHeaders(accessToken), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GmailHttpError(res.status, `Gmail ${path.split('?')[0]} failed: ${res.status} ${text.slice(0, 200)}`);
  }
  if (res.status === 204) return {} as T;
  return (await res.json()) as T;
}

function header(headers: GmailHeader[] | undefined, name: string): string {
  if (!headers) return '';
  const lower = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === lower)?.value || '';
}

function toAddressList(raw: string): AddressMeta[] {
  if (!raw) return [];
  return parseAddressList(raw)
    .filter((p) => p.email)
    .map((p) => ({ name: p.name || undefined, email: p.email.toLowerCase() }));
}

export function parseMessageMeta(msg: GmailMessageResource): MessageMeta {
  const headers = msg.payload?.headers;
  const parsedFrom = parseFrom(header(headers, 'From'));
  const dateHeader = header(headers, 'Date');
  const internal = msg.internalDate ? Number(msg.internalDate) : NaN;
  const fromHeaderDate = dateHeader ? Date.parse(dateHeader) : NaN;
  const date = Number.isFinite(internal) ? internal : Number.isFinite(fromHeaderDate) ? fromHeaderDate : 0;
  const optional = (name: string): string | undefined => header(headers, name) || undefined;
  return {
    id: msg.id,
    threadId: msg.threadId,
    from: { name: parsedFrom.name || undefined, email: (parsedFrom.email || '').toLowerCase() },
    to: toAddressList(header(headers, 'To')),
    cc: toAddressList(header(headers, 'Cc')),
    subject: header(headers, 'Subject'),
    snippet: decodeHtmlEntities(msg.snippet || ''),
    date,
    labelIds: msg.labelIds || [],
    replyTo: optional('Reply-To'),
    listUnsubscribe: optional('List-Unsubscribe'),
    listUnsubscribePost: optional('List-Unsubscribe-Post'),
    listId: optional('List-Id'),
    precedence: optional('Precedence'),
    autoSubmitted: optional('Auto-Submitted'),
    // A message with files is multipart/mixed at the top (inline images alone are multipart/related).
    hasAttachments: /^multipart\/mixed/i.test(header(headers, 'Content-Type') || msg.payload?.mimeType || ''),
  };
}

function toThreadMeta(data: GmailThreadResource): ThreadMeta {
  const messages = (data.messages || []).map(parseMessageMeta).sort((a, b) => a.date - b.date);
  const last = messages[messages.length - 1];
  const first = messages[0];
  const labels = new Set<string>();
  for (const m of messages) for (const l of m.labelIds) labels.add(l);
  return {
    id: data.id,
    subject: first?.subject || last?.subject || '(No Subject)',
    snippet: last?.snippet || '',
    messages,
    labelIds: Array.from(labels),
    lastMessageAt: last?.date || 0,
    historyId: data.historyId,
  };
}

/** threads.list — ids only, newest first (Gmail default ordering). 5 quota units. */
export async function listThreadIds(
  accessToken: string,
  options: { labelIds?: string[]; q?: string; maxResults?: number; pageToken?: string } = {}
): Promise<{ ids: string[]; nextPageToken?: string }> {
  const params = new URLSearchParams({ maxResults: String(Math.min(options.maxResults ?? 50, 500)) });
  for (const l of options.labelIds || []) params.append('labelIds', l);
  if (options.q) params.set('q', options.q);
  if (options.pageToken) params.set('pageToken', options.pageToken);
  const data = await gmailGet<{ threads?: { id: string }[]; nextPageToken?: string }>(accessToken, `threads?${params}`);
  return { ids: (data.threads || []).map((t) => t.id), nextPageToken: data.nextPageToken };
}

/** messages.list — ids only, newest first. 5 quota units. */
export async function listMessageIds(
  accessToken: string,
  options: { labelIds?: string[]; q?: string; maxResults?: number } = {}
): Promise<{ id: string; threadId: string }[]> {
  const params = new URLSearchParams({ maxResults: String(Math.min(options.maxResults ?? 50, 500)) });
  for (const l of options.labelIds || []) params.append('labelIds', l);
  if (options.q) params.set('q', options.q);
  const data = await gmailGet<{ messages?: { id: string; threadId: string }[] }>(accessToken, `messages?${params}`);
  return data.messages || [];
}

function metaQuery(): string {
  return `format=metadata&${META_HEADERS.map((h) => `metadataHeaders=${h}`).join('&')}`;
}

/** Only what toThreadMeta reads (a partial response: smaller and faster to parse, minor 6). */
const THREAD_META_FIELDS = 'id,historyId,messages(id,threadId,labelIds,snippet,internalDate,payload(mimeType,headers))';

/** threads.get with format=metadata (headers + snippet + labels, no bodies). 10 quota units. */
export async function fetchThreadMeta(accessToken: string, threadId: string, signal?: AbortSignal): Promise<ThreadMeta> {
  const data = await gmailGet<GmailThreadResource>(accessToken, `threads/${threadId}?${metaQuery()}&fields=${encodeURIComponent(THREAD_META_FIELDS)}`, signal);
  return toThreadMeta(data);
}

/** messages.list with its page token and Gmail's estimate (the user describes a message, not a thread). 5 quota units. */
export async function listMessagesPage(
  accessToken: string,
  options: { q: string; maxResults?: number; pageToken?: string; signal?: AbortSignal },
): Promise<{ messages: { id: string; threadId: string }[]; nextPageToken?: string; resultSizeEstimate: number }> {
  const params = new URLSearchParams({ maxResults: String(Math.min(options.maxResults ?? 20, 500)), q: options.q });
  if (options.pageToken) params.set('pageToken', options.pageToken);
  const data = await gmailGet<{ messages?: { id: string; threadId: string }[]; nextPageToken?: string; resultSizeEstimate?: number }>(accessToken, `messages?${params}`, options.signal);
  const messages = data.messages || [];
  return { messages, nextPageToken: data.nextPageToken, resultSizeEstimate: data.resultSizeEstimate ?? messages.length };
}

/** labels.list (user and system labels). 1 quota unit. */
export async function listLabels(accessToken: string, signal?: AbortSignal): Promise<Array<{ id: string; name: string; type?: string }>> {
  const data = await gmailGet<{ labels?: Array<{ id: string; name: string; type?: string }> }>(accessToken, 'labels', signal);
  return data.labels || [];
}

/** messages.get with format=metadata. 5 quota units. */
export async function fetchMessageMeta(accessToken: string, messageId: string): Promise<MessageMeta> {
  const data = await gmailGet<GmailMessageResource>(accessToken, `messages/${messageId}?${metaQuery()}`);
  return parseMessageMeta(data);
}

export interface PacedOptions {
  /** Parallel requests per batch (default 5 → ~250 quota units/s with 200 ms pacing). */
  batchSize?: number;
  /** Delay between batches in ms (default 200). */
  delayMs?: number;
  signal?: AbortSignal;
}

/**
 * Run `fn` over `ids` in paced parallel batches, dropping failures (logged)
 * so one deleted thread never fails a whole brief.
 */
export async function pacedMap<T>(
  ids: string[],
  fn: (id: string) => Promise<T>,
  options: PacedOptions = {}
): Promise<T[]> {
  const batchSize = options.batchSize ?? 5;
  const delayMs = options.delayMs ?? 200;
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    if (options.signal?.aborted) break;
    const slice = ids.slice(i, i + batchSize);
    const results = await Promise.allSettled(slice.map((id) => fn(id)));
    for (const r of results) {
      if (r.status === 'fulfilled') out.push(r.value);
      else console.warn('[intelligence] skipped item:', (r.reason as Error)?.message || r.reason);
    }
    if (i + batchSize < ids.length) await new Promise((res) => setTimeout(res, delayMs));
  }
  return out;
}

export async function fetchThreadMetas(accessToken: string, ids: string[], options?: PacedOptions): Promise<ThreadMeta[]> {
  const metas = await pacedMap(ids, (id) => fetchThreadMeta(accessToken, id), options);
  // Preserve the list order (newest first) even though batches may resolve out of order.
  const order = new Map(ids.map((id, i) => [id, i]));
  return metas.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/** threads.modify — generic label change used for batch undo (re-add INBOX / STARRED). */
export async function modifyThreadLabels(
  accessToken: string,
  threadId: string,
  change: { addLabelIds?: string[]; removeLabelIds?: string[] }
): Promise<void> {
  await gmailPost(accessToken, `threads/${threadId}/modify`, change);
}
