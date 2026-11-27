/**
 * The ONE agent loop: load session → apply client patches → build prompt →
 * model call (streaming text) → execute tool_use blocks sequentially → repeat
 * (max 8 iterations) → persist session → `turn_done`.
 *
 * Used by POST /api/agent/turn (SSE sink) and POST /api/agent/llm (Firestore
 * sink, ElevenLabs speaks the returned text). UI buttons that bypass the model
 * (undo banner, Send/Discard on the draft card) run through `withAgentContext`.
 */
import 'server-only';
import type { EmailDraft, EmailThread } from '@/types';
import { fetchThread } from '@/lib/gmail';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { loadUserContext, touchFocusThreadContacts } from './context';
import { recordAgentError } from './diagnostics';
import type { EventSink } from './events';
import { resolveModel } from './models';
import { buildSystemPromptParts, type SystemPromptParts } from './prompt';
import { getProvider } from './providers';
import { getSession, loadOrCreateSession, saveSession } from './session';
import { getTool, statusLabelFor, toolsForMode } from './tools';
import type { AgentContext, AgentMode, AgentSession, HistoryToolCall, LedgerEntry, SessionFocus, ToolResult, UIEvent } from './types';

export const MAX_ITERATIONS = 8;
const MAX_TOKENS = 2000;
const TOOL_SUMMARY_CHARS = 160;

export interface ContextParams {
  uid: string;
  userEmail: string;
  userName?: string;
  mode: AgentMode;
  sessionId: string;
  tz?: string;
  sink: EventSink;
  signal?: AbortSignal;
  /** Client-side focus (folder, thread, queue) applied before the turn. */
  focusPatch?: Partial<SessionFocus>;
  /** Draft as edited on screen (null clears it). */
  draftPatch?: EmailDraft | null;
}

export interface RunTurnParams extends ContextParams {
  userText: string;
  modelId?: string;
  /** Receives spoken text deltas as they stream (voice transport starts TTS early). */
  onSpokenDelta?: (delta: string) => void;
}

export interface TurnResult {
  /** Final assistant text of the turn (what voice mode speaks). */
  spokenText: string;
  session: AgentSession;
}

interface LiveContext {
  ctx: AgentContext;
  dirty: Set<keyof AgentSession>;
  /** Context notes already shown to the model this turn (dropped at save). */
  consumedContext: string[];
}

/**
 * Merge a client focus patch into the session focus (used here and by PATCH /api/agent/session).
 * A triage (priority) queue is server-owned: the client's folder-ordered list must not
 * replace it. Only an explicit priority patch, or go_to_inbox (which resets queueSource
 * to 'folder' server-side), leaves triage. threadId/folder still apply and index is
 * recomputed against the kept queue.
 */
export function mergeFocus(current: SessionFocus, patch: Partial<SessionFocus>): SessionFocus {
  const keepPriorityQueue = current.queueSource === 'priority' && patch.queueSource !== 'priority';
  const effective: Partial<SessionFocus> = { ...patch };
  if (keepPriorityQueue) {
    delete effective.queue;
    delete effective.queueSource;
  }
  const next: SessionFocus = { ...current, ...effective };
  if (!Array.isArray(next.queue)) next.queue = current.queue;
  if (next.threadId && next.queue.length) next.index = next.queue.indexOf(next.threadId);
  else if (!next.threadId) next.index = -1;
  return next;
}

function applyFocusPatch(session: AgentSession, patch: Partial<SessionFocus> | undefined, dirty: Set<keyof AgentSession>): void {
  if (!patch) return;
  dirty.add('focus');
  session.focus = mergeFocus(session.focus, patch);
}

function applyDraftPatch(session: AgentSession, patch: EmailDraft | null | undefined, dirty: Set<keyof AgentSession>): void {
  if (patch === undefined) return;
  session.draft = patch ?? undefined;
  dirty.add('draft');
}

function buildContext(params: ContextParams, session: AgentSession, accessToken: string): LiveContext {
  const cache = new Map<string, Promise<EmailThread | null>>();
  const dirty = new Set<keyof AgentSession>();
  const getThread = (threadId: string): Promise<EmailThread | null> => {
    const hit = cache.get(threadId);
    if (hit) return hit;
    const p = fetchThread(accessToken, threadId).catch((e: unknown) => {
      console.warn('[agent/loop] fetchThread failed', threadId, e instanceof Error ? e.message : e);
      return null;
    });
    cache.set(threadId, p);
    return p;
  };
  const ctx: AgentContext = {
    uid: params.uid,
    userEmail: params.userEmail,
    userName: params.userName,
    mode: params.mode,
    session,
    accessToken,
    now: new Date(),
    tz: params.tz,
    emit: (event: UIEvent) => params.sink.emit(event),
    getFocusThread: () => (session.focus.threadId ? getThread(session.focus.threadId) : Promise.resolve(null)),
    getThread,
    log: (entry: Omit<LedgerEntry, 'at'>) => {
      session.ledger.push({ ...entry, at: Date.now() });
      dirty.add('ledger');
    },
    patchSession: (patch: Partial<AgentSession>) => {
      Object.assign(session, patch);
      (Object.keys(patch) as (keyof AgentSession)[]).forEach((k) => dirty.add(k));
    },
    signal: params.signal,
  };
  return { ctx, dirty, consumedContext: [] };
}

/**
 * End-of-turn persistence. The live document wins for everything another
 * request may have changed meanwhile:
 * - `pendingSend` / `lastAction` are ALWAYS taken from the document: they are
 *   written through the moment they change (armSend, recordAction, cancel,
 *   commit), so memory can only be stale (an Undo may have landed mid-turn).
 * - `draft` / `focus` are taken from the document unless this turn set them.
 * - `pendingContext` = notes added elsewhere (minus the ones this turn showed
 *   the model) ∪ notes this turn added (inject_context).
 * - `ledger` is the union (a commit-send may have appended a 'Sent' line).
 */
async function reconcileAndSave(live: LiveContext): Promise<void> {
  const { session } = live.ctx;
  const { dirty } = live;
  const fresh = await getSession(session.uid, session.id).catch(() => null);
  if (fresh) {
    session.pendingSend = fresh.pendingSend;
    session.lastAction = fresh.lastAction;
    if (!dirty.has('draft')) session.draft = fresh.draft;
    if (!dirty.has('focus')) session.focus = fresh.focus;
    session.pendingContext = mergePendingContext(fresh.pendingContext || [], live.consumedContext, dirty.has('pendingContext') ? session.pendingContext || [] : []);
    session.ledger = mergeLedger(session.ledger, fresh.ledger);
  }
  await saveSession(session);
}

/** Pure: notes from the document minus the consumed ones, plus notes added by this request (deduped, capped). */
export function mergePendingContext(fresh: string[], consumed: string[], added: string[]): string[] {
  const gone = new Set(consumed);
  const out: string[] = [];
  for (const n of [...fresh.filter((n) => !gone.has(n)), ...added]) if (!out.includes(n)) out.push(n);
  return out.slice(-10);
}

/** Union of two ledgers (a commit-send may have appended while this turn ran), oldest first. */
function mergeLedger(mine: LedgerEntry[], theirs: LedgerEntry[]): LedgerEntry[] {
  const key = (e: LedgerEntry): string => `${e.at}|${e.label}`;
  const seen = new Set(mine.map(key));
  const merged = [...mine, ...theirs.filter((e) => !seen.has(key(e)))];
  return merged.sort((a, b) => a.at - b.at).slice(-200);
}

/**
 * Loads the session, builds the tool context, runs `fn`, persists and flushes.
 * `fn` must not throw for user-facing failures; it should emit `error` instead.
 */
export async function withAgentContext<T>(params: ContextParams, fn: (ctx: AgentContext, live: LiveContext) => Promise<T>): Promise<T> {
  // Session load and token mint are independent: run them together (latency).
  const [session, accessToken] = await Promise.all([
    loadOrCreateSession(params.uid, params.sessionId, params.mode),
    getAccessTokenForUser(params.uid),
  ]);
  const live = buildContext(params, session, accessToken);
  applyFocusPatch(session, params.focusPatch, live.dirty);
  applyDraftPatch(session, params.draftPatch, live.dirty);
  // Kick off the focus-thread fetch now so prompt assembly never waits for Gmail first.
  if (session.focus.threadId) void live.ctx.getFocusThread();
  try {
    return await fn(live.ctx, live);
  } finally {
    await reconcileAndSave(live).catch((e) => {
      // Never silent: pendingSend/lastAction were written through, but history/draft state was not saved.
      console.error('[agent/loop] persist failed', e);
      params.sink.emit({ type: 'error', text: `Couldn't save the conversation state (${e instanceof Error ? e.message : String(e)}). Actions already taken stand; the next turn may not remember this one.` });
    });
    await params.sink.flush().catch(() => undefined);
  }
}

function isFailure(result: ToolResult): boolean {
  return result.content.startsWith('ERROR:');
}

async function executeToolCall(ctx: AgentContext, call: HistoryToolCall): Promise<ToolResult> {
  const tool = getTool(call.name);
  if (!tool) return { content: `ERROR: Unknown tool "${call.name}".` };
  if (tool.modes && !tool.modes.includes(ctx.mode)) return { content: `ERROR: "${call.name}" is not available in ${ctx.mode} mode.` };
  const label = statusLabelFor(tool, call.args);
  ctx.emit({ type: 'tool_started', name: call.name, label });
  let result: ToolResult;
  try {
    result = await tool.execute(ctx, call.args);
  } catch (e) {
    result = { content: `ERROR: ${e instanceof Error ? e.message : String(e)}` };
  }
  const ok = !isFailure(result);
  ctx.emit({ type: 'tool_finished', name: call.name, label, ok, summary: result.content.slice(0, TOOL_SUMMARY_CHARS) });
  if (!ok) console.warn('[agent/loop] tool failed', call.name, result.content);
  return result;
}

function maybeEmitModelNotice(ctx: AgentContext, notice: string | undefined): void {
  if (!notice) return;
  const shown = ctx.session.noticesShown || [];
  if (shown.includes(notice)) return;
  ctx.session.noticesShown = [...shown, notice];
  ctx.patchSession({ noticesShown: ctx.session.noticesShown });
  ctx.emit({ type: 'notice', text: notice });
}

async function buildPrompt(ctx: AgentContext, mode: AgentMode, tz: string | undefined): Promise<SystemPromptParts> {
  const threadP = ctx.getFocusThread();
  const user = await loadUserContext(ctx.uid, ctx.userEmail, threadP); // prefs/style load in parallel with the thread
  const thread = await threadP;
  return buildSystemPromptParts({
    mode,
    userEmail: ctx.userEmail,
    userName: ctx.userName,
    tz,
    now: ctx.now,
    draftingPreferences: user.draftingPreferences,
    focusThread: thread,
    folder: ctx.session.focus.folder,
    session: ctx.session,
    styleProfileText: user.styleProfileText,
    contactNotesText: user.contactNotesText,
  });
}

async function runModelLoop(ctx: AgentContext, params: RunTurnParams, initialSystem: SystemPromptParts): Promise<string> {
  const resolved = resolveModel(params.modelId, params.mode);
  maybeEmitModelNotice(ctx, resolved.notice);
  const provider = getProvider(resolved.provider);
  const tools = toolsForMode(params.mode);
  const spoken: string[] = [];
  let system = initialSystem;
  let promptThreadId = ctx.session.focus.threadId;
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (params.signal?.aborted) break;
    if (ctx.session.focus.threadId !== promptThreadId) {
      // A navigation tool moved the focus: rebuild the prompt around the new thread.
      promptThreadId = ctx.session.focus.threadId;
      system = await buildPrompt(ctx, params.mode, params.tz);
    }
    let first = true;
    const step = await provider.step({
      modelId: resolved.modelId,
      system,
      history: ctx.session.history,
      tools,
      maxTokens: MAX_TOKENS,
      signal: params.signal,
      onText: (delta) => {
        ctx.emit({ type: 'assistant_text', text: delta, final: false });
        params.onSpokenDelta?.(first && spoken.length ? ` ${delta}` : delta);
        first = false;
      },
    });
    if (step.text) {
      ctx.emit({ type: 'assistant_text', text: step.text, final: true });
      spoken.push(step.text);
    }
    ctx.session.history.push({ role: 'assistant', content: step.text, at: Date.now(), toolCalls: step.toolCalls.length ? step.toolCalls : undefined });
    if (!step.toolCalls.length) break;
    let endTurn = false;
    for (const call of step.toolCalls) {
      const result = await executeToolCall(ctx, call);
      ctx.session.history.push({ role: 'tool', toolCallId: call.id, name: call.name, content: result.content, at: Date.now() });
      if (result.endTurn) endTurn = true;
    }
    if (endTurn) break;
    if (i === MAX_ITERATIONS - 1) ctx.emit({ type: 'notice', text: 'Reached the maximum number of steps for one turn.' });
  }
  return spoken.join(' ').trim();
}

/** Runs one user turn through the model and tools. Always ends with `turn_done`. */
export async function runTurn(params: RunTurnParams): Promise<TurnResult> {
  return withAgentContext(params, async (ctx, live) => {
    let spokenText = '';
    try {
      const system = await buildPrompt(ctx, params.mode, params.tz);
      // Contact memory accrues passively: fire-and-forget, errors swallowed (cached thread, no extra Gmail call).
      touchFocusThreadContacts(ctx.uid, await ctx.getFocusThread(), ctx.userEmail);
      live.consumedContext = [...(ctx.session.pendingContext || [])];
      ctx.session.pendingContext = [];
      ctx.session.history.push({ role: 'user', content: params.userText, at: Date.now() });
      spokenText = await runModelLoop(ctx, params, system);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await recordAgentError(ctx.uid, { where: 'run-turn', error: e, sessionId: ctx.session.id, turnText: params.userText });
      ctx.emit({ type: 'error', text: `Something went wrong: ${message}` });
      if (!spokenText) spokenText = 'Sorry, something went wrong on my side. Nothing was changed.';
    } finally {
      ctx.emit({ type: 'turn_done' });
    }
    return { spokenText, session: ctx.session };
  });
}
