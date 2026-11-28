/**
 * Inbox brief: what needs me / what's FYI / what's noise, for the whole inbox.
 *
 * Pipeline: threads.list (INBOX, newest first) → metadata fetch (paced) →
 * heuristics (newsletters, self-sent, automated) → Claude Haiku for the rest in
 * batches of ~20 → sorted BriefItems. Cached at users/{uid}/inboxBrief/current
 * for 10 minutes while the newest thread id is unchanged; per-thread
 * classifications are memoised by last message id so a refresh only sends the
 * genuinely new threads to the model.
 */
import 'server-only';
import type Anthropic from '@anthropic-ai/sdk';
import type { BriefItem, InboxBrief } from '@/lib/agent/types';
import { adminDb } from '@/lib/server/firebase-admin';
import { fetchThreadMetas, listThreadIds, type ThreadMeta } from './gmail-lite';
import { listContacts } from './contacts';
import { displayName, lastInbound, lastMessage, preClassify, sortByPriority, type BriefCategory } from './heuristics';
import { FAST_MODEL, structuredCall } from './llm';
import { computeWaitingOn } from './waiting-on';

export { briefToSpoken, briefToText, waitingOnToSpoken } from './brief-text';

export const BRIEF_TTL_MS = 10 * 60_000;
const LLM_BATCH = 20;

interface StoredClassification {
  category: BriefCategory;
  reason: string;
  priority: number;
  lastMessageId: string;
}

interface BriefCacheDoc {
  generatedAt: number;
  newestThreadId: string | null;
  threadIds: string[];
  brief: InboxBrief;
  classifications: Record<string, StoredClassification>;
}

export interface BuildBriefOptions {
  uid: string;
  accessToken: string;
  userEmail: string;
  now?: Date;
  maxThreads?: number;
  force?: boolean;
  /** Include the waiting-on list (extra Gmail calls; default true). */
  includeWaitingOn?: boolean;
  signal?: AbortSignal;
}

function cacheRef(uid: string) {
  return adminDb().doc(`users/${uid}/inboxBrief/current`);
}

export async function getCachedBrief(uid: string): Promise<InboxBrief | null> {
  const snap = await cacheRef(uid).get();
  if (!snap.exists) return null;
  const data = snap.data() as Partial<BriefCacheDoc>;
  return data.brief ?? null;
}

export async function invalidateBrief(uid: string): Promise<void> {
  await cacheRef(uid).delete().catch((e: unknown) => console.warn('[brief] invalidate failed', e));
}

function fromLabel(t: ThreadMeta, userEmail: string): string {
  const m = lastInbound(t, userEmail) || lastMessage(t);
  if (!m) return 'Unknown';
  const name = displayName(m.from);
  return m.from.email && name !== m.from.email ? `${name} <${m.from.email}>` : m.from.email || name;
}

interface ClassifyRow {
  threadId: string;
  category: BriefCategory;
  reason: string;
  priority: number;
}

const CLASSIFY_TOOL: Anthropic.Tool = {
  name: 'classify_threads',
  description: 'Classify each inbox thread for a busy person who is listening, not reading.',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            threadId: { type: 'string' },
            category: { type: 'string', enum: ['needs_you', 'fyi', 'noise'] },
            reason: { type: 'string', description: 'One short line (≤ 12 words): why it matters, or why it is noise.' },
            priority: { type: 'integer', minimum: 0, maximum: 100 },
          },
          required: ['threadId', 'category', 'reason', 'priority'],
        },
      },
    },
    required: ['items'],
  },
};

const CLASSIFY_SYSTEM = `You triage a Gmail inbox for its owner. For each thread decide:
- needs_you: a person is waiting on the owner (question, request, approval, decision, scheduling, reply expected), or something time-sensitive the owner must act on.
- fyi: worth knowing, no action expected (confirmations, receipts, updates, threads the owner already answered, CC'd discussions).
- noise: newsletters, promotions, social notifications, automated digests, cold outreach, anything safe to archive unread.
Priority 0-100: urgency × importance. Direct asks from real people and deadlines score 70-95; routine FYI 20-45; noise under 15.
Reason: one short line, spoken-friendly, no markdown, name the ask ("asks for budget sign-off by Friday").
Return every threadId you were given exactly once.`;

function describeThread(t: ThreadMeta, userEmail: string, now: number, hints: string[]): string {
  const last = lastMessage(t);
  const inbound = lastInbound(t, userEmail) || last;
  const ageH = last ? Math.max(0, Math.round((now - last.date) / 3_600_000)) : 0;
  const age = ageH < 48 ? `${ageH}h ago` : `${Math.round(ageH / 24)}d ago`;
  const snippet = (t.snippet || '').replace(/\s+/g, ' ').slice(0, 220);
  const parts = [
    `threadId: ${t.id}`,
    `from: ${inbound ? fromLabel(t, userEmail) : 'unknown'}`,
    `subject: ${(last?.subject || t.subject).slice(0, 120)}`,
    `messages: ${t.messages.length}, latest ${age}`,
    hints.length ? `flags: ${hints.join('; ')}` : '',
    `snippet: ${snippet}`,
  ].filter(Boolean);
  return parts.join('\n');
}

async function classifyBatch(
  threads: { meta: ThreadMeta; hints: string[] }[],
  userEmail: string,
  now: number,
  signal?: AbortSignal
): Promise<Map<string, ClassifyRow>> {
  const user = `Owner: ${userEmail}\nNow: ${new Date(now).toISOString()}\n\n` +
    threads.map((t, i) => `--- Thread ${i + 1} ---\n${describeThread(t.meta, userEmail, now, t.hints)}`).join('\n\n');
  const raw = (await structuredCall({ model: FAST_MODEL, system: CLASSIFY_SYSTEM, user, tool: CLASSIFY_TOOL, maxTokens: 2048, signal })) as {
    items?: Partial<ClassifyRow>[];
  };
  const out = new Map<string, ClassifyRow>();
  for (const row of raw.items || []) {
    if (!row.threadId) continue;
    const category: BriefCategory = row.category === 'needs_you' || row.category === 'fyi' || row.category === 'noise' ? row.category : 'fyi';
    const priority = Math.max(0, Math.min(100, Math.round(Number(row.priority ?? 40)) || 0));
    out.set(row.threadId, { threadId: row.threadId, category, reason: (row.reason || '').trim().slice(0, 140) || 'Needs a look', priority });
  }
  return out;
}

export async function buildInboxBrief(options: BuildBriefOptions): Promise<InboxBrief> {
  const { uid, accessToken, userEmail } = options;
  const now = (options.now ?? new Date()).getTime();
  const maxThreads = options.maxThreads ?? 60;
  const includeWaitingOn = options.includeWaitingOn ?? true;

  const { ids } = await listThreadIds(accessToken, { labelIds: ['INBOX'], maxResults: maxThreads });
  const newestThreadId = ids[0] ?? null;

  const cacheSnap = await cacheRef(uid).get();
  const cached = cacheSnap.exists ? (cacheSnap.data() as Partial<BriefCacheDoc>) : undefined;
  if (
    !options.force &&
    cached?.brief &&
    typeof cached.generatedAt === 'number' &&
    now - cached.generatedAt < BRIEF_TTL_MS &&
    cached.newestThreadId === newestThreadId
  ) {
    return cached.brief;
  }

  const metas = await fetchThreadMetas(accessToken, ids, { signal: options.signal });
  const memo: Record<string, StoredClassification> = { ...(cached?.classifications || {}) };

  const items: BriefItem[] = [];
  const pending: { meta: ThreadMeta; hints: string[]; fallback: ClassifyRow }[] = [];

  for (const meta of metas) {
    const last = lastMessage(meta);
    const lastId = last?.id || '';
    const known = memo[meta.id];
    const base = { threadId: meta.id, from: fromLabel(meta, userEmail), subject: last?.subject || meta.subject, receivedAt: meta.lastMessageAt };
    if (known && known.lastMessageId === lastId) {
      items.push({ ...base, category: known.category, reason: known.reason, priority: known.priority });
      continue;
    }
    const pre = preClassify(meta, userEmail, now);
    if (pre.confident && pre.category) {
      memo[meta.id] = { category: pre.category, reason: pre.reason, priority: pre.priority, lastMessageId: lastId };
      items.push({ ...base, category: pre.category, reason: pre.reason, priority: pre.priority });
      continue;
    }
    pending.push({
      meta,
      hints: pre.hints,
      fallback: { threadId: meta.id, category: pre.category ?? 'fyi', reason: pre.reason, priority: pre.priority },
    });
  }

  // Model pass, ~20 threads per call, calls in parallel (bounded by batch count).
  const batches: typeof pending[] = [];
  for (let i = 0; i < pending.length; i += LLM_BATCH) batches.push(pending.slice(i, i + LLM_BATCH));
  const results = await Promise.allSettled(batches.map((b) => classifyBatch(b, userEmail, now, options.signal)));
  batches.forEach((batch, bi) => {
    const r = results[bi];
    const rows = r.status === 'fulfilled' ? r.value : new Map<string, ClassifyRow>();
    if (r.status === 'rejected') console.warn('[brief] classification batch failed, using heuristics:', (r.reason as Error)?.message);
    for (const p of batch) {
      const row = rows.get(p.meta.id) ?? p.fallback;
      const last = lastMessage(p.meta);
      memo[p.meta.id] = { category: row.category, reason: row.reason, priority: row.priority, lastMessageId: last?.id || '' };
      items.push({
        threadId: p.meta.id,
        from: fromLabel(p.meta, userEmail),
        subject: last?.subject || p.meta.subject,
        receivedAt: p.meta.lastMessageAt,
        category: row.category,
        reason: row.reason,
        priority: row.priority,
      });
    }
  });

  // VIPs first (docs/VOICE-TOOLS.md §13.20): their mail is never noise and leads its category.
  const vips = new Set((await listContacts(uid, 200).catch(() => [])).filter((c) => c.vip).map((c) => c.email.toLowerCase()));
  if (vips.size) {
    const senderOf = new Map(metas.map((m) => [m.id, (lastMessage(m)?.from.email || '').toLowerCase()]));
    for (const item of items) {
      if (!vips.has(senderOf.get(item.threadId) || '')) continue;
      item.priority = 100;
      if (item.category === 'noise') item.category = 'fyi';
    }
  }
  const sorted = sortByPriority(items);
  const counts = { needs_you: 0, fyi: 0, noise: 0 };
  for (const i of sorted) counts[i.category] += 1;

  let waitingOn: InboxBrief['waitingOn'];
  if (includeWaitingOn) {
    try {
      waitingOn = await computeWaitingOn({ accessToken, userEmail, now: new Date(now), signal: options.signal });
    } catch (e) {
      console.warn('[brief] waiting-on failed:', (e as Error)?.message);
    }
  }

  const brief: InboxBrief = { generatedAt: now, counts, items: sorted, ...(waitingOn ? { waitingOn } : {}) };

  // Keep the memo bounded to the threads we still see (+ a little slack for threads that just left the inbox).
  const keep = new Set(ids);
  const prunedMemo: Record<string, StoredClassification> = {};
  for (const [id, c] of Object.entries(memo)) if (keep.has(id)) prunedMemo[id] = c;

  const doc: BriefCacheDoc = { generatedAt: now, newestThreadId, threadIds: ids, brief, classifications: prunedMemo };
  await cacheRef(uid).set(doc).catch((e: unknown) => console.warn('[brief] cache write failed', e));
  return brief;
}
