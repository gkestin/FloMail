/**
 * Batch actions with preview → confirm → undo (docs/UX-INTENT.md "Batch").
 *
 * planBatch   : resolve a filter to threads, store the preview at
 *               users/{uid}/batches/{batchId} (expires in 10 min), return it.
 * executeBatch: perform the action on the selected threads via lib/gmail.ts.
 * undoBatch   : reverse archive / star / unstar / snooze from `undoData`.
 */
import 'server-only';
import { randomUUID } from 'crypto';
import { Timestamp } from 'firebase-admin/firestore';
import type { BatchPreviewItem, UndoableActionKind } from '@/lib/agent/types';
import { adminDb } from '@/lib/server/firebase-admin';
import {
  archiveThread,
  getListUnsubscribeAction,
  getSnoozeLabelId,
  moveToInbox,
  snoozeThread,
  starThread,
  unstarThread,
} from '@/lib/gmail';
import type { ListUnsubscribeAction } from '@/lib/mail-driver/types';
import { resolveAgentSnoozeDate, type SnoozeOptionId as SnoozeOption } from '@/lib/snooze-options';
import { buildInboxBrief, getCachedBrief, invalidateBrief } from './brief';
import { fetchThreadMetas, listThreadIds, modifyThreadLabels, type ThreadMeta } from './gmail-lite';
import { displayName, lastInbound, lastMessage } from './heuristics';
import { checkPublicHttpUrl } from '@/lib/server/ssrf-guard';

export type BatchAction = 'archive' | 'star' | 'unstar' | 'snooze' | 'unsubscribe';

/** Exactly one key is used; the first present wins in this order. */
export interface BatchFilter {
  category?: 'noise' | 'fyi';
  from?: string;
  olderThanDays?: number;
  query?: string;
}

export const BATCH_TTL_MS = 10 * 60_000;
const MAX_BATCH_ITEMS = 50;

export class BatchError extends Error {
  constructor(public code: 'not_found' | 'expired' | 'already_executed' | 'cancelled' | 'bad_request', message: string) {
    super(message);
    this.name = 'BatchError';
  }
}

interface ItemMeta {
  unsubscribe?: ListUnsubscribeAction;
  skipReason?: string;
  subject: string;
  snippet: string;
  senderName: string;
}

export interface BatchDoc {
  id: string;
  uid: string;
  action: BatchAction;
  filter: BatchFilter;
  filterLabel: string;
  items: BatchPreviewItem[];
  meta: Record<string, ItemMeta>;
  snoozeUntil?: number;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'executed' | 'cancelled';
  result?: BatchExecuteResult;
}

export interface BatchPreview {
  batchId: string;
  action: BatchAction;
  filterLabel: string;
  items: BatchPreviewItem[];
  /** Threads that cannot be acted on (e.g. no one-click unsubscribe), with a reason. */
  skipped: { threadId: string; from: string; reason: string }[];
  expiresAt: number;
  snoozeUntil?: number;
}

export interface BatchExecuteResult {
  batchId: string;
  action: BatchAction;
  count: number;
  threadIds: string[];
  skipped: { threadId: string; reason: string }[];
  failed: { threadId: string; reason: string }[];
  label: string;
  /** Present when the action is reversible (archive / star / unstar / snooze). */
  undoData?: Record<string, unknown>;
  executedAt: number;
}

function batchRef(uid: string, batchId: string) {
  return adminDb().doc(`users/${uid}/batches/${batchId}`);
}

export function describeFilter(filter: BatchFilter): string {
  if (filter.category === 'noise') return 'newsletters and other noise';
  if (filter.category === 'fyi') return 'FYI threads';
  if (filter.from) return `threads from ${filter.from}`;
  if (typeof filter.olderThanDays === 'number') return `threads older than ${filter.olderThanDays} day${filter.olderThanDays === 1 ? '' : 's'}`;
  if (filter.query) return `threads matching "${filter.query}"`;
  return 'threads';
}

function actionVerb(action: BatchAction, past = false): string {
  switch (action) {
    case 'archive':
      return past ? 'Archived' : 'Archive';
    case 'star':
      return past ? 'Starred' : 'Star';
    case 'unstar':
      return past ? 'Unstarred' : 'Unstar';
    case 'snooze':
      return past ? 'Snoozed' : 'Snooze';
    case 'unsubscribe':
      return past ? 'Unsubscribed from' : 'Unsubscribe from';
  }
}

function filterToQuery(filter: BatchFilter): string {
  if (filter.from) return `in:inbox from:${filter.from.trim()}`;
  if (typeof filter.olderThanDays === 'number') return `in:inbox older_than:${Math.max(1, Math.floor(filter.olderThanDays))}d`;
  if (filter.query) return filter.query.trim();
  throw new BatchError('bad_request', 'A filter is required (category, from, olderThanDays or query).');
}

function itemFrom(meta: ThreadMeta, userEmail: string): { from: string; subject: string; senderName: string } {
  const m = lastInbound(meta, userEmail) || lastMessage(meta);
  const senderName = m ? displayName(m.from) : 'Unknown';
  const from = m && m.from.email && senderName !== m.from.email ? `${senderName} <${m.from.email}>` : m?.from.email || senderName;
  return { from, subject: m?.subject || meta.subject, senderName };
}

export async function planBatch(options: {
  uid: string;
  accessToken: string;
  userEmail: string;
  filter: BatchFilter;
  action: BatchAction;
  snoozeOption?: SnoozeOption;
  customDate?: string;
  timeZone?: string;
  max?: number;
}): Promise<BatchPreview> {
  const { uid, accessToken, userEmail, filter, action } = options;
  const max = Math.min(options.max ?? MAX_BATCH_ITEMS, MAX_BATCH_ITEMS);
  const filterLabel = describeFilter(filter);

  let snoozeUntil: number | undefined;
  if (action === 'snooze') {
    if (!options.snoozeOption) throw new BatchError('bad_request', 'snoozeOption is required for a snooze batch.');
    snoozeUntil = resolveAgentSnoozeDate(options.snoozeOption, options.customDate, new Date(), options.timeZone).getTime();
  }

  // Resolve candidate thread ids.
  let ids: string[];
  let briefFrom = new Map<string, { from: string; subject: string }>();
  if (filter.category) {
    const brief = (await getCachedBrief(uid)) ?? (await buildInboxBrief({ uid, accessToken, userEmail, includeWaitingOn: false }));
    const items = brief.items.filter((i) => i.category === filter.category);
    ids = items.slice(0, max).map((i) => i.threadId);
    briefFrom = new Map(items.map((i) => [i.threadId, { from: i.from, subject: i.subject }]));
  } else {
    ids = (await listThreadIds(accessToken, { q: filterToQuery(filter), maxResults: max })).ids;
  }

  const items: BatchPreviewItem[] = [];
  const meta: Record<string, ItemMeta> = {};
  const skipped: BatchPreview['skipped'] = [];

  // Unsubscribe and snooze need headers / snippets; category-based archive can reuse the brief.
  const needMetas = action === 'unsubscribe' || action === 'snooze' || !filter.category;
  if (needMetas) {
    const metas = await fetchThreadMetas(accessToken, ids);
    for (const t of metas) {
      const { from, subject, senderName } = itemFrom(t, userEmail);
      const m: ItemMeta = { subject, snippet: t.snippet.slice(0, 200), senderName };
      let selected = true;
      if (action === 'unsubscribe') {
        const inbound = lastInbound(t, userEmail) || lastMessage(t);
        const unsub = getListUnsubscribeAction({ listUnsubscribe: inbound?.listUnsubscribe, listUnsubscribePost: inbound?.listUnsubscribePost });
        if (unsub && unsub.type === 'post') m.unsubscribe = unsub;
        else {
          selected = false;
          m.skipReason = unsub ? 'No one-click unsubscribe (needs a browser or an email)' : 'No unsubscribe link';
          skipped.push({ threadId: t.id, from, reason: m.skipReason });
        }
      }
      items.push({ threadId: t.id, from, subject, selected });
      meta[t.id] = m;
    }
  } else {
    for (const id of ids) {
      const b = briefFrom.get(id);
      if (!b) continue;
      items.push({ threadId: id, from: b.from, subject: b.subject, selected: true });
      meta[id] = { subject: b.subject, snippet: '', senderName: b.from.replace(/<[^>]*>/g, '').trim() || b.from };
    }
  }

  const batchId = randomUUID();
  const now = Date.now();
  const doc: BatchDoc = {
    id: batchId,
    uid,
    action,
    filter,
    filterLabel,
    items,
    meta,
    createdAt: now,
    expiresAt: now + BATCH_TTL_MS,
    status: 'pending',
    ...(snoozeUntil ? { snoozeUntil } : {}),
  };
  await batchRef(uid, batchId).set(doc);
  return { batchId, action, filterLabel, items, skipped, expiresAt: doc.expiresAt, snoozeUntil };
}

export async function getBatch(uid: string, batchId: string): Promise<BatchDoc | null> {
  const snap = await batchRef(uid, batchId).get();
  return snap.exists ? (snap.data() as BatchDoc) : null;
}

/** Most recent pending batch, for voice turns where the model lost the id. */
export async function getLatestPendingBatch(uid: string): Promise<BatchDoc | null> {
  // Single-field order + in-code status filter: no composite index needed.
  const snap = await adminDb().collection(`users/${uid}/batches`).orderBy('createdAt', 'desc').limit(5).get();
  const now = Date.now();
  for (const d of snap.docs) {
    const doc = d.data() as BatchDoc;
    if (doc.status === 'pending' && doc.expiresAt > now) return doc;
  }
  return null;
}

export async function cancelBatch(uid: string, batchId: string): Promise<void> {
  await batchRef(uid, batchId).set({ status: 'cancelled' }, { merge: true });
}

async function runPaced<T>(ids: string[], fn: (id: string) => Promise<T>, batchSize = 5, delayMs = 200): Promise<PromiseSettledResult<T>[]> {
  const out: PromiseSettledResult<T>[] = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    const slice = ids.slice(i, i + batchSize);
    out.push(...(await Promise.allSettled(slice.map(fn))));
    if (i + batchSize < ids.length) await new Promise((r) => setTimeout(r, delayMs));
  }
  return out;
}

/** Max time we give a sender's List-Unsubscribe endpoint. */
const UNSUBSCRIBE_TIMEOUT_MS = 10_000;

/**
 * RFC 8058 one-click POST. The URL comes from a sender-controlled header, so it
 * goes through the SSRF guard (public https only), gets a hard timeout and is
 * never followed through redirects (a 3xx is reported, not chased).
 */
async function oneClickUnsubscribe(action: ListUnsubscribeAction): Promise<void> {
  if (action.type !== 'post') throw new Error('Not a one-click unsubscribe');
  const check = checkPublicHttpUrl(action.url);
  if (!check.ok) throw new Error(`Unsubscribe URL rejected: ${check.reason}`);
  if (check.url.protocol !== 'https:') throw new Error('Unsubscribe URL is not HTTPS');
  const res = await fetch(check.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'FloMail/2.0 (One-Click Unsubscribe)' },
    body: action.body || 'List-Unsubscribe=One-Click',
    redirect: 'manual',
    signal: AbortSignal.timeout(UNSUBSCRIBE_TIMEOUT_MS),
  });
  await res.body?.cancel().catch(() => undefined);
  if (res.status >= 300 && res.status < 400) throw new Error(`Unsubscribe endpoint redirected (${res.status}); not followed`);
  if (!res.ok) throw new Error(`Unsubscribe endpoint returned ${res.status}`);
}

export async function executeBatch(options: {
  uid: string;
  accessToken: string;
  batchId: string;
  selectedThreadIds?: string[];
}): Promise<BatchExecuteResult> {
  const { uid, accessToken, batchId } = options;
  const doc = await getBatch(uid, batchId);
  if (!doc) throw new BatchError('not_found', 'That batch preview no longer exists.');
  if (doc.status === 'executed') throw new BatchError('already_executed', 'That batch was already done.');
  if (doc.status === 'cancelled') throw new BatchError('cancelled', 'That batch was cancelled.');
  if (doc.expiresAt < Date.now()) throw new BatchError('expired', 'That preview expired — ask for it again to get a fresh list.');

  const allowed = new Set(doc.items.map((i) => i.threadId));
  const chosen = options.selectedThreadIds
    ? options.selectedThreadIds.filter((id) => allowed.has(id))
    : doc.items.filter((i) => i.selected).map((i) => i.threadId);

  const skipped: BatchExecuteResult['skipped'] = [];
  const failed: BatchExecuteResult['failed'] = [];
  const done: string[] = [];
  const ids: string[] = [];
  for (const id of chosen) {
    const m = doc.meta[id];
    if (doc.action === 'unsubscribe' && !m?.unsubscribe) {
      skipped.push({ threadId: id, reason: m?.skipReason || 'No one-click unsubscribe' });
      continue;
    }
    ids.push(id);
  }

  let snoozeLabelId: string | undefined;
  if (doc.action === 'snooze') snoozeLabelId = await getSnoozeLabelId(accessToken);

  const perThread = async (id: string): Promise<void> => {
    switch (doc.action) {
      case 'archive':
        return archiveThread(accessToken, id);
      case 'star':
        return starThread(accessToken, id);
      case 'unstar':
        return unstarThread(accessToken, id);
      case 'unsubscribe': {
        const m = doc.meta[id];
        if (!m?.unsubscribe) throw new Error('No one-click unsubscribe');
        return oneClickUnsubscribe(m.unsubscribe);
      }
      case 'snooze': {
        // Invariant (claude.md): the tracking record is written BEFORE the Gmail
        // label and rolled back on failure, so a thread can never leave the inbox untracked.
        const until = doc.snoozeUntil ?? Date.now() + 4 * 3_600_000;
        const m = doc.meta[id];
        const recRef = adminDb().doc(`users/${uid}/snoozedEmails/${id}`);
        await recRef.set({
          threadId: id,
          userId: uid,
          snoozeUntil: Timestamp.fromMillis(until),
          snoozedAt: Timestamp.now(),
          subject: m?.subject || '',
          snippet: m?.snippet || '',
          senderName: m?.senderName || '',
        });
        try {
          await snoozeThread(accessToken, id);
        } catch (e) {
          await recRef.delete().catch(() => undefined);
          throw e;
        }
        return;
      }
    }
  };

  const results = await runPaced(ids, perThread);
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') done.push(ids[i]);
    else failed.push({ threadId: ids[i], reason: (r.reason as Error)?.message || 'failed' });
  });

  const label = `${actionVerb(doc.action, true)} ${done.length} ${done.length === 1 ? 'thread' : 'threads'} (${doc.filterLabel})`;
  const reversible = doc.action !== 'unsubscribe';
  const result: BatchExecuteResult = {
    batchId,
    action: doc.action,
    count: done.length,
    threadIds: done,
    skipped,
    failed,
    label,
    executedAt: Date.now(),
    ...(reversible && done.length > 0
      ? { undoData: { action: doc.action, threadIds: done, ...(snoozeLabelId ? { snoozeLabelId } : {}) } }
      : {}),
  };
  await batchRef(uid, batchId).set({ status: 'executed', result }, { merge: true });
  if (done.length > 0) await invalidateBrief(uid);
  return result;
}

/** Reverse a batch using the `undoData` returned by executeBatch (also stored in session.lastAction). */
export async function undoBatch(options: { uid: string; accessToken: string; undoData: Record<string, unknown> }): Promise<{ count: number; failed: string[]; label: string }> {
  const { uid, accessToken, undoData } = options;
  const action = undoData.action as BatchAction | undefined;
  const threadIds = Array.isArray(undoData.threadIds) ? (undoData.threadIds as unknown[]).filter((t): t is string => typeof t === 'string') : [];
  if (!action || threadIds.length === 0) throw new BatchError('bad_request', 'Nothing to undo.');

  const snoozeLabelId = typeof undoData.snoozeLabelId === 'string' ? undoData.snoozeLabelId : action === 'snooze' ? await getSnoozeLabelId(accessToken) : undefined;

  const reverse = async (id: string): Promise<void> => {
    switch (action) {
      case 'archive':
        return moveToInbox(accessToken, id);
      case 'star':
        return unstarThread(accessToken, id);
      case 'unstar':
        return starThread(accessToken, id);
      case 'snooze':
        await modifyThreadLabels(accessToken, id, { addLabelIds: ['INBOX'], removeLabelIds: snoozeLabelId ? [snoozeLabelId] : [] });
        await adminDb().doc(`users/${uid}/snoozedEmails/${id}`).delete().catch(() => undefined);
        return;
      case 'unsubscribe':
        throw new Error('Unsubscribe cannot be undone');
    }
  };

  const results = await runPaced(threadIds, reverse);
  const failed: string[] = [];
  let count = 0;
  results.forEach((r, i) => (r.status === 'fulfilled' ? count++ : failed.push(threadIds[i])));
  if (count > 0) await invalidateBrief(uid);
  const noun = count === 1 ? 'thread' : 'threads';
  const label = action === 'archive' ? `Moved ${count} ${noun} back to the inbox` : action === 'snooze' ? `Unsnoozed ${count} ${noun}` : `Undid ${action} on ${count} ${noun}`;
  return { count, failed, label };
}

export function batchActionToUndoKind(action: BatchAction): UndoableActionKind | 'unsubscribe' {
  return action === 'unsubscribe' ? 'unsubscribe' : 'batch';
}
