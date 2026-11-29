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
import { INTRO_TOOL, MAX_INTRO_THREADS, buildIntroPrompt, fallbackIntro, introFromBrief, introRow, lastMessageIdOf, lineOf, parseIntros, summaryNow, type IntroDraft, type IntroRow, type StoredSummary } from './intro-text';
import { INTRO_VERBATIM_MAX_WORDS, gistOf, introFacts, latestFacts } from './item';
import { introLine } from './speech-policy';
import { warmThread } from './thread-cache';
import type { AgentContext, EmailSummary, InboxBrief, ThreadReadState } from './types';

/**
 * v2: the record holds the triage summary (VOICE-UX-V2 §12.7); a record without it is rewritten by the next ensureIntros.
 * v3: summaries are made from the mail pipeline's reader text (src/lib/mail/text.ts): v2 records were made from the old
 * flattening (stylesheet text, raw URLs), and their quotes may not be found in the reader the screen now shows.
 */
export const INTRO_VERSION = 3;

export interface ThreadIntro {
  lastMessageId: string;
  intro: string;
  /** Last time the intro was written or re-validated against the thread. */
  at: number;
  v?: number;
  summary?: StoredSummary;
}

/** An intro as it stands now: the line to speak, the summary with Greg's read state applied. */
export interface IntroEntry {
  line: string;
  summary?: EmailSummary;
  readState?: ThreadReadState;
}

/** The summaries this request knows, by thread (the intro speak carries the one it speaks). */
const SUMMARIES = new WeakMap<object, Map<string, EmailSummary>>();

export function rememberSummary(ctx: object, threadId: string, summary: EmailSummary | undefined): void {
  if (!summary) return;
  let known = SUMMARIES.get(ctx);
  if (!known) SUMMARIES.set(ctx, (known = new Map()));
  known.set(threadId, summary);
}

export function summaryOf(ctx: object, threadId: string): EmailSummary | undefined {
  return SUMMARIES.get(ctx)?.get(threadId);
}

/** A cached record read against the thread as it is now: the one-line form once Greg has read it all. */
export function entryOf(record: Pick<ThreadIntro, 'intro' | 'summary'>, thread: EmailThread | null, userEmail: string): IntroEntry {
  const row = thread ? introRow(thread, userEmail) : null;
  if (!record.summary || !row || record.summary.messageId !== row.lastMessageId) return { line: record.intro, ...(row ? { readState: row.read } : {}) };
  const summary = summaryNow(record.summary, row.read);
  return { line: lineOf(summary, row), summary, readState: row.read };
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
  return { intro: data.intro, lastMessageId: data.lastMessageId, at: typeof data.at === 'number' ? data.at : 0, ...(typeof data.v === 'number' ? { v: data.v } : {}), ...(data.summary && Array.isArray(data.summary.sentences) ? { summary: data.summary } : {}) };
}

async function writeIntro(uid: string, threadId: string, intro: ThreadIntro): Promise<void> {
  await introRef(uid, threadId).set(intro);
}

/**
 * The cached intro of a thread if it can be trusted right now, else null — with Greg's read state
 * applied (a summary he has since read becomes its one-line form). Never calls a model.
 */
export async function cachedIntroEntry(ctx: Pick<AgentContext, 'uid' | 'now' | 'getThread' | 'userEmail'>, threadId: string): Promise<IntroEntry | null> {
  const cached = await readIntro(ctx.uid, threadId).catch(() => null);
  if (!cached) return null;
  const trusted = ctx.now.getTime() - cached.at < INTRO_TRUST_MS;
  // The thread is usually in hand already (arriveAt fetches it alongside); it says what is new.
  const thread = trusted && !cached.summary ? null : await ctx.getThread(threadId).catch(() => null);
  if (!trusted && !(thread && lastMessageIdOf(thread) === cached.lastMessageId)) return null;
  const entry = entryOf(cached, thread, ctx.userEmail);
  rememberSummary(ctx, threadId, entry.summary);
  return entry;
}

/** The cached intro line (see cachedIntroEntry). */
export async function cachedIntroFor(ctx: Pick<AgentContext, 'uid' | 'now' | 'getThread' | 'userEmail'>, threadId: string): Promise<string | null> {
  return (await cachedIntroEntry(ctx, threadId))?.line ?? null;
}

/** Fast-model output budget: ~250 tokens a thread (sentences with quotes, a line, an ask). */
const MAX_OUTPUT_TOKENS = 900;

async function generate(rows: IntroRow[], signal?: AbortSignal, tz?: string): Promise<Map<string, IntroDraft>> {
  const now = Date.now();
  const prompt = buildIntroPrompt(rows, now, tz);
  const raw = await structuredCall({ model: FAST_MODEL, system: prompt.system, user: prompt.user, tool: INTRO_TOOL, maxTokens: MAX_OUTPUT_TOKENS, signal });
  return parseIntros(raw, rows, now, tz);
}

function seedFromBrief(brief: InboxBrief | null, row: IntroRow): IntroDraft | null {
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
  /** The user's time zone ("2 new since Tuesday"). */
  tz?: string;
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
 * thread id, read state applied (IntroEntry). Cached v2 records whose thread has no newer
 * message are reused; missing ones (or records from before the summaries) are seeded from
 * the inbox brief's reason when it has one, and the rest are written by the fast model in
 * ONE call. A thread the model could not cover gets a code-written line that is returned
 * but not cached. Fetched threads land in the warm thread cache (thread-cache.ts).
 */
export async function ensureIntros(o: EnsureIntrosOptions): Promise<Map<string, IntroEntry>> {
  const ids = [...new Set(o.threadIds)].slice(0, MAX_INTRO_THREADS);
  const out = new Map<string, IntroEntry>();
  if (!ids.length) return out;
  const now = Date.now();
  const loaded = await Promise.all(ids.map(async (id) => ({ id, thread: await loadThread(o, id), cached: await readIntro(o.uid, id).catch(() => null) })));
  const missing: Array<{ row: IntroRow; thread: EmailThread }> = [];
  for (const { id, thread, cached } of loaded) {
    const row = thread ? introRow(thread, o.userEmail) : null;
    if (!row || !thread) continue;
    if (cached && cached.lastMessageId === row.lastMessageId && cached.v === INTRO_VERSION) {
      out.set(id, entryOf(cached, thread, o.userEmail));
      if (now - cached.at > TOUCH_AFTER_MS) void writeIntro(o.uid, id, { ...cached, at: now }).catch(() => undefined);
    } else {
      missing.push({ row, thread });
    }
  }
  if (!missing.length) return out;
  const brief = await getCachedBrief(o.uid).catch(() => null);
  const fresh = new Map<string, IntroDraft>();
  const forModel: IntroRow[] = [];
  for (const { row, thread } of missing) {
    const seeded = seedFromBrief(brief, row);
    if (seeded) {
      fresh.set(row.threadId, seeded);
      continue;
    }
    // A short email is its own intro (its body is read, §12.3 B): the model writes no summary for it.
    const words = latestFacts(thread).words;
    if (!(words > 0 && words <= INTRO_VERBATIM_MAX_WORDS)) forModel.push(row);
  }
  if (forModel.length) {
    const generated = await generate(forModel, o.signal, o.tz).catch((e: unknown) => {
      console.warn('[agent/intros] intro generation failed', e instanceof Error ? e.message : e);
      return new Map<string, IntroDraft>();
    });
    for (const [id, draft] of generated) fresh.set(id, draft);
  }
  await Promise.all(
    missing.map(async ({ row, thread }) => {
      const draft = fresh.get(row.threadId);
      if (!draft) {
        out.set(row.threadId, { line: fallbackIntro(row), readState: row.read });
        return;
      }
      const record: ThreadIntro = { lastMessageId: row.lastMessageId, intro: draft.line, at: now, v: INTRO_VERSION, summary: draft.summary };
      out.set(row.threadId, entryOf(record, thread, o.userEmail));
      await writeIntro(o.uid, row.threadId, record).catch(() => undefined);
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
    tz: ctx.tz,
  }).catch(() => new Map<string, IntroEntry>());
  const entry = intros.get(threadId);
  rememberSummary(ctx, threadId, entry?.summary);
  return introLine({ ...facts, gist: gistOf(entry?.line) }, options);
}
