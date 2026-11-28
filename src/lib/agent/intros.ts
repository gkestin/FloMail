/**
 * Thread intro cache: users/{uid}/threadIntros/{threadId} = { lastMessageId, intro, at }.
 *
 * An intro is the one spoken line that introduces a thread. Having it cached
 * is what lets "archive it" finish in ONE model call (docs/VOICE-V3.md §6.2):
 * the tool appends the next thread's intro to its canned confirmation.
 * /api/agent/prefetch keeps the next three queued threads warm.
 */
import 'server-only';
import type { EmailThread } from '@/types';
import { fetchThread } from '@/lib/gmail';
import { getCachedBrief } from '@/lib/intelligence/brief';
import { FAST_MODEL, structuredCall } from '@/lib/intelligence/llm';
import { adminDb } from '@/lib/server/firebase-admin';
import { INTRO_TOOL, MAX_INTRO_THREADS, buildIntroPrompt, fallbackIntro, introFromBrief, introRow, lastMessageIdOf, parseIntros, type IntroRow } from './intro-text';
import { gistOf, introFacts } from './item';
import { introLine } from './speech-policy';
import { warmThread } from './thread-cache';
import type { AgentContext, InboxBrief } from './types';

export interface ThreadIntro {
  lastMessageId: string;
  intro: string;
  /** Last time the intro was written or re-validated against the thread. */
  at: number;
}

/** Within this window a cached intro is spoken without re-checking the thread (prefetch re-validates it on every navigation). */
export const INTRO_TRUST_MS = 20 * 60 * 1000;
const TOUCH_AFTER_MS = 5 * 60 * 1000;

function introRef(uid: string, threadId: string) {
  return adminDb().doc(`users/${uid}/threadIntros/${threadId}`);
}

export async function readIntro(uid: string, threadId: string): Promise<ThreadIntro | null> {
  const snap = await introRef(uid, threadId).get();
  if (!snap.exists) return null;
  const data = snap.data() as Partial<ThreadIntro>;
  if (typeof data.intro !== 'string' || typeof data.lastMessageId !== 'string') return null;
  return { intro: data.intro, lastMessageId: data.lastMessageId, at: typeof data.at === 'number' ? data.at : 0 };
}

async function writeIntro(uid: string, threadId: string, intro: ThreadIntro): Promise<void> {
  await introRef(uid, threadId).set(intro);
}

/** The cached intro of a thread if it can be trusted right now, else null. Never calls a model. */
export async function cachedIntroFor(ctx: Pick<AgentContext, 'uid' | 'now' | 'getThread'>, threadId: string): Promise<string | null> {
  const cached = await readIntro(ctx.uid, threadId).catch(() => null);
  if (!cached) return null;
  if (ctx.now.getTime() - cached.at < INTRO_TRUST_MS) return cached.intro;
  const thread = await ctx.getThread(threadId).catch(() => null);
  return thread && lastMessageIdOf(thread) === cached.lastMessageId ? cached.intro : null;
}

async function generate(rows: IntroRow[], signal?: AbortSignal): Promise<Map<string, string>> {
  const prompt = buildIntroPrompt(rows);
  const raw = await structuredCall({ model: FAST_MODEL, system: prompt.system, user: prompt.user, tool: INTRO_TOOL, maxTokens: 400, signal });
  return parseIntros(raw, rows);
}

function seedFromBrief(brief: InboxBrief | null, row: IntroRow): string | null {
  const item = brief?.items.find((i) => i.threadId === row.threadId);
  return item ? introFromBrief(item, row) : null;
}

export interface EnsureIntrosOptions {
  uid: string;
  accessToken: string;
  userEmail: string;
  threadIds: string[];
  /** Threads the caller already has in hand (not re-fetched, not warmed). */
  known?: ReadonlyMap<string, EmailThread>;
  signal?: AbortSignal;
}

async function loadThread(o: EnsureIntrosOptions, threadId: string): Promise<EmailThread | null> {
  const known = o.known?.get(threadId);
  if (known) return known;
  try {
    const thread = await fetchThread(o.accessToken, threadId);
    warmThread(o.uid, thread);
    return thread;
  } catch (e) {
    console.warn('[agent/intros] thread fetch failed', threadId, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Makes sure up to three threads have a current intro and returns them by
 * thread id. Cached lines whose thread has no newer message are reused; missing
 * ones are seeded from the inbox brief's reason when it has one, and the rest
 * are written by the fast model in ONE call. A thread the model could not
 * cover gets a code-written line that is returned but not cached.
 * Fetched threads land in the warm thread cache (thread-cache.ts).
 */
export async function ensureIntros(o: EnsureIntrosOptions): Promise<Map<string, string>> {
  const ids = [...new Set(o.threadIds)].slice(0, MAX_INTRO_THREADS);
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const now = Date.now();
  const loaded = await Promise.all(ids.map(async (id) => ({ id, thread: await loadThread(o, id), cached: await readIntro(o.uid, id).catch(() => null) })));
  const missing: IntroRow[] = [];
  for (const { id, thread, cached } of loaded) {
    const row = thread ? introRow(thread, o.userEmail) : null;
    if (!row) continue;
    if (cached && cached.lastMessageId === row.lastMessageId) {
      out.set(id, cached.intro);
      if (now - cached.at > TOUCH_AFTER_MS) void writeIntro(o.uid, id, { ...cached, at: now }).catch(() => undefined);
    } else {
      missing.push(row);
    }
  }
  if (!missing.length) return out;
  const brief = await getCachedBrief(o.uid).catch(() => null);
  const fresh = new Map<string, string>();
  const forModel: IntroRow[] = [];
  for (const row of missing) {
    const seeded = seedFromBrief(brief, row);
    if (seeded) fresh.set(row.threadId, seeded);
    else forModel.push(row);
  }
  if (forModel.length) {
    const generated = await generate(forModel, o.signal).catch((e: unknown) => {
      console.warn('[agent/intros] intro generation failed', e instanceof Error ? e.message : e);
      return new Map<string, string>();
    });
    for (const [id, line] of generated) fresh.set(id, line);
  }
  await Promise.all(
    missing.map(async (row) => {
      const line = fresh.get(row.threadId);
      out.set(row.threadId, line ?? fallbackIntro(row));
      if (line) await writeIntro(o.uid, row.threadId, { lastMessageId: row.lastMessageId, intro: line, at: now }).catch(() => undefined);
    }),
  );
  return out;
}

/**
 * The spoken intro of one thread right now, by the speech policy (speech-policy.ts
 * introLine): a short email needs no gist (its body is read), a long one uses the
 * cached gist, or one written inline (one fast-model call, else a code-written line).
 */
export async function introNow(ctx: AgentContext, threadId: string, afterMove: boolean | 'back' = false): Promise<string | null> {
  const [thread, cached] = await Promise.all([ctx.getThread(threadId).catch(() => null), cachedIntroFor(ctx, threadId).catch(() => null)]);
  if (!thread) return cached;
  const facts = introFacts(thread, ctx.userEmail, gistOf(cached));
  if (!facts) return cached;
  const options = { attention: ctx.attention, style: ctx.voiceStyle, afterMove };
  const quick = introLine(facts, options);
  if (quick) return quick;
  const intros = await ensureIntros({
    uid: ctx.uid,
    accessToken: ctx.accessToken,
    userEmail: ctx.userEmail,
    threadIds: [threadId],
    known: new Map([[threadId, thread]]),
    signal: ctx.signal,
  }).catch(() => new Map<string, string>());
  return introLine({ ...facts, gist: gistOf(intros.get(threadId)) }, options);
}
