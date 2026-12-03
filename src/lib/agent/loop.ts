/**
 * The ONE agent loop, used by POST /api/agent/turn in both modes (every event
 * goes out on that request's SSE stream). A turn takes one of four paths:
 *
 *   model   user words → model (streaming text) → tools → … (max 8 steps).
 *           A tool may finish the turn itself with a canned line (`spoken` +
 *           `endTurn`), so an action costs ONE model call.
 *   reflex  voice only: an exact short command ("archive it") runs the same
 *           tool through the registry with no model call (reflex.ts).
 *   canned  `event: 'open' | 'focus_changed'`: greet / introduce the email on
 *           screen from the intro cache; the main model is not called.
 *   guard   wordless transcript — answered in the route, never reaches here.
 *
 * Conversation memory is receipts + the open segment (memory.ts): compaction
 * happens only at the start of a turn, everything else is append-only so the
 * request prefix stays byte-identical and cached (request.ts).
 *
 * UI buttons that bypass the model (undo banner, Send/Discard on the draft
 * card) run through `withAgentContext`.
 */
import 'server-only';
import type { EmailDraft, EmailThread } from '@/types';
import { mailOf, restMailBackend, type MailBackend } from './mail-backend';
import { adminDb } from '@/lib/server/firebase-admin';
import { topUpPeople } from './people';
import { lastListOf, listLines } from './tools/results';
import { carryAdded } from './draft-builder';
import { pendingView } from './tools/unsubscribe';
import { isClaimed, newestPending, pendingUnsubscribesOf } from './pending';
import { buildPagePlan, buildReadPlan, firstPlace, type ReadPlace, type ReadPlan } from './read-plan';
import { getCachedBrief } from '@/lib/intelligence/brief';
import { briefToSpoken } from '@/lib/intelligence/brief-text';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import type { ClientTurnMetrics, ServerTurnMetrics, VoiceTurnEvent, VoiceTurnExtras } from '@/lib/voice/contract';
import { loadStableUserContext, loadThreadContactNotes, loadVoiceStyle, touchFocusThreadContacts } from './context';
import { recordAgentError, recordTurnMetrics } from './diagnostics';
import type { EventSink } from './events';
import { introNow, summaryOf } from './intros';
import {
  appendAssistant,
  appendToolResults,
  appendUserBlocks,
  appendedSince,
  applyInterruption,
  boundaryTime,
  draftSignature,
  enforceSegmentCeiling,
  hasOpenedBlock,
  insertOpenedBlock,
  markSegment,
  maskOldToolResults,
  rebaseSegment,
  rollSegment,
  textBlock,
  trimSegment,
  unionReceipts,
  type SegmentMark,
  type ToolOutcome,
} from './memory';
import { resolveModel } from './models';
import { buildStableSystem, stateBlock, threadOpenedBlock } from './prompt';
import { getProvider, type ModelProvider, type ModelStep } from './providers';
import { detectReadOffer, expressesSendIntent, isAffirmative, matchReflex, speakableFailure, type ReflexAction } from './reflex';
import type { CarriedBlock } from './request';
import { claimTurn, getSession, loadOrCreateSession, saveSessionMerged } from './session';
import { appendSessionLog } from './session-log';
import { cardCall, cardNote, failureWords, retryFor } from './card-actions';
import { gateCall, gateKindOf } from './gate';
import { emailLinks } from './links';
import { offerRun } from './offers';
import { failureLine, INTRO_VERBATIM_MAX_WORDS, revisitLine } from './speech-policy';
import { isRevisit, withIntroduced } from './revisits';
import { introFacts } from './item';
import { asData, plainLabel } from './text';
import { describeThread, spokenFirstName } from './tools/helpers';
import { findRun, joinRun, replayRun, runInterrupted, runKey, runSink, startRun, supersedeOrphans, type TurnRun } from './turn-runs';
import { takeWarmThread } from './thread-cache';
import { getTool, internalName, resolveCall, statusLabelFor, toolsForMode } from './tools';
import { callForToolset, rewriteSegmentTools } from './tools/rewrite';
import { CITE_TOOL, textForToolset, toolsetFromEnv, type InternalCall, type ToolsetId } from './tools/v2';
import { citedEvidence } from './tools/read';
import { arriveAt, introLineFor, withThreadInQueue } from './tools/focus';
import { knownPlace, readingStateOf } from './tools/read-aloud';
import type {
  AgentContext,
  AgentMode,
  AgentSession,
  Earcon,
  EmailSummary,
  Evidence,
  HistoryToolCall,
  LastHeard,
  LastOffer,
  LedgerEntry,
  RecentTurn,
  SegmentBlock,
  SessionFocus,
  SpeakKind,
  SpeakRef,
  SpokenSummary,
  ToolResult,
  UIEvent,
} from './types';
import { sendIsPending } from './types';

export const MAX_ITERATIONS = 8;
/** At most this many passages back one answer (assistant_text.evidence). */
const MAX_EVIDENCE = 3;
const MAX_TOKENS = 2000;
const TOOL_SUMMARY_CHARS = 160;
/** A batch preview older than this no longer blocks reflex commands (lib/intelligence/batch BATCH_TTL_MS). */
const BATCH_PENDING_MS = 10 * 60_000;
/** An inbox brief older than this is not read out as the greeting. */
const BRIEF_FRESH_MS = 2 * 60 * 60_000;
/**
 * How long a turn waits for the previous turn of the same session (it may be in
 * the middle of a slow tool). After that it does NOT run on stale state: it
 * says so and leaves the session alone.
 */
const SESSION_LOCK_WAIT_MS = 45_000;
export const STILL_WORKING_LINE = "I'm still working on the previous request — give me a moment.";
/** An offer stands this long after the user can have heard it. */
const OFFER_TTL_MS = 60_000;
/** The web sources row shows this many (tools/web.ts SOURCES_SHOWN). */
const WEB_SOURCES_SHOWN = 3;
/** What a turn said, as kept with its id for a duplicate request. */
const MAX_STORED_SPOKEN_CHARS = 600;
/** How long a duplicate waits for a turn that is still running on another instance. */
const DUPLICATE_WAIT_MS = 20_000;
const DUPLICATE_POLL_MS = 500;
/** No tool result is stored or sent beyond this. */
const MAX_TOOL_RESULT_CHARS = 16_000;
const NOT_RUN_MOVED = 'Not run: the email on screen changed after the previous action in this same step, so this call would have acted on a different email than the user meant. Nothing was done for it. Do not repeat it on the new email unless the user asks again.';
const NOT_RUN_ENDED = 'Not run: the previous action already finished this turn.';
const NOT_RUN_INTERRUPTED = 'Not run: interrupted by the user before it started. Nothing was changed by it.';
const CANCELLED = 'Cancelled: the user moved on before it finished. Nothing was changed by it and nothing was shown.';
const DEFAULT_START_LABEL = 'Working…';
/** Tools whose result carries mail, search hits or web pages: wrapped as untrusted data for the model. */
const UNTRUSTED_RESULT_TOOLS = new Set(['get_email_content', 'search_emails', 'web_search', 'browse_url', 'get_inbox_brief', 'start_triage', 'list_waiting_on', 'batch_action', 'recall_session', 'recall_contact', 'get_contact_history', 'get_draft_content', 'search_mail_run', 'catch_up', 'results_more', 'web_run', 'open_ref', 'open_page', 'read_page']);
export const READY_LINE = 'Ready when you are.';
const SORRY_LINE = 'Sorry, something went wrong on my side.';
const CARRIED_NOTE = '[This email came on screen after the previous action.]';
const TOOLS_THAT_SHOW_THE_DRAFT = new Set(['prepare_draft', 'update_draft', 'get_draft_content']);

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
  /** The client's list becomes the session's queue (the voice `open` event only). */
  acceptQueue?: boolean;
  /** Replaces the Gmail REST backend (tests: a fake with realistic latencies). */
  mail?: (accessToken: string) => MailBackend;
}

export interface RunTurnParams extends ContextParams {
  /** The final utterance exactly as displayed. Absent on an `event` turn. */
  userText?: string;
  /** Voice: the session opened / the user navigated by hand (no words). */
  event?: VoiceTurnEvent;
  voice?: VoiceTurnExtras;
  modelId?: string;
  /** When the request arrived (epoch ms); turn metrics are measured from here. */
  startedAt?: number;
  /** Replaces the model provider (scripts/test-brain.mjs drives the loop with a scripted one). */
  provider?: ModelProvider;
  /** Overrides how long this turn waits for the previous one (tests). */
  lockWaitMs?: number;
  /**
   * Idempotency key of the turn (defaults to `voice.turnId`). A request whose id
   * this session already executed is answered — replayed or resynced — never run again.
   */
  turnId?: string;
  /** Overrides how long a duplicate waits for a turn that is running on another instance (tests). */
  duplicateWaitMs?: number;
  /** @deprecated v2 ElevenLabs transport: receives the model's text deltas. */
  onSpokenDelta?: (delta: string) => void;
  /** The tool set offered to the model (default: the mode's from the environment — tools/v2.ts toolsetFromEnv). */
  toolset?: ToolsetId;
}

export interface TurnResult {
  /** Everything the agent said this turn (model text and canned lines). */
  spokenText: string;
  session: AgentSession | null;
  metrics: ServerTurnMetrics;
}

interface LiveContext {
  ctx: AgentContext;
  dirty: Set<keyof AgentSession>;
  /** Context notes already shown to the model this turn (dropped at save). */
  consumedContext: string[];
  /** `rev` of the document this request loaded. */
  loadedRev: number;
  /** A turn: how much of the segment existed before it appended anything (for a rebase). */
  mark?: SegmentMark;
  /** The turn id this request claimed; the save marks it done with what was said. */
  turnId?: string;
  turnSpoken?: string;
  /** The client's focus patch left this results set (an email opened by hand). */
  leftResults?: string;
}

// ---------------------------------------------------------------------------
// Session context shared by turns and button actions
// ---------------------------------------------------------------------------

/**
 * Merge a client focus patch into the session focus (used here and by PATCH /api/agent/session).
 * Server-owned queues keep their list: a triage (priority) queue is left only by an
 * explicit priority patch or go_to_inbox (which resets queueSource to 'folder'
 * server-side); the voice queue (docs/VOICE-UX.md §16.6c) takes the client's list
 * only on the voice `open` event (`acceptQueue`), which starts it with nothing
 * handled. threadId/folder still apply and index is recomputed against the kept queue.
 */
export function mergeFocus(current: SessionFocus, patch: Partial<SessionFocus>, options: { acceptQueue?: boolean } = {}): SessionFocus {
  // The focus stack, the subject and the results set are the server's (docs/VOICE-TOOLS.md §14.16).
  const { stack: _stack, subject: _subject, resultsId: _resultsId, ...clientPatch } = patch;
  void _stack;
  void _subject;
  void _resultsId;
  patch = clientPatch;
  // `open` (M7): the client's list becomes the queue — a results set or a page card from before is gone, with its levels.
  if (options.acceptQueue && (current.queueSource === 'results' || current.subject === 'results' || current.subject === 'page' || current.stack?.length)) {
    current = { folder: current.folder, queue: [], index: -1, queueSource: 'folder' };
  }
  if (current.queueSource === 'results' || current.subject === 'results' || current.subject === 'page') {
    // Opening an email by hand that is not in the results leaves them for the queue under them.
    const leaving = !!patch.threadId && patch.threadId !== current.threadId && !current.queue.includes(patch.threadId);
    if (!leaving) {
      const keep: SessionFocus = { ...current, ...(patch.folder ? { folder: patch.folder } : {}) };
      if (patch.threadId && current.queue.includes(patch.threadId)) Object.assign(keep, { threadId: patch.threadId, index: current.queue.indexOf(patch.threadId), subject: 'email' as const });
      return keep;
    }
    const base = (current.stack || []).find((l) => l.queueSource !== 'results' && l.subject !== 'results' && l.subject !== 'page');
    current = base ? { ...base } : { folder: current.folder, queue: [], index: -1, queueSource: 'folder' };
  }
  const keepQueue = options.acceptQueue
    ? false
    : (current.queueSource === 'priority' && patch.queueSource !== 'priority') || current.queueSource === 'voice';
  const effective: Partial<SessionFocus> = { ...patch };
  if (keepQueue) {
    delete effective.queue;
    delete effective.queueSource;
    delete effective.handled;
  }
  let next: SessionFocus = { ...current, ...effective };
  if (!Array.isArray(next.queue)) next.queue = current.queue;
  if (options.acceptQueue && next.queueSource === 'voice') next.handled = [];
  // Voice queue: an email opened by hand that is not in it joins it right after where the user was,
  // so "next" / "previous" always step through the queue from it (never a relative guess).
  if (next.threadId && next.queueSource === 'voice') next = withThreadInQueue(next, next.threadId, options.acceptQueue ? -1 : current.index);
  if (next.threadId && next.queue.length) next.index = next.queue.indexOf(next.threadId);
  else if (!next.threadId) next.index = -1;
  return next;
}

function applyFocusPatch(session: AgentSession, patch: Partial<SessionFocus> | undefined, dirty: Set<keyof AgentSession>, acceptQueue?: boolean): string | undefined {
  if (!patch) return undefined;
  dirty.add('focus');
  const before = session.focus.resultsId;
  session.focus = mergeFocus(session.focus, patch, { acceptQueue });
  // The client left a results set (an email opened by hand): the turn says so (results_closed).
  return before && session.focus.resultsId !== before ? before : undefined;
}

function applyDraftPatch(session: AgentSession, patch: EmailDraft | null | undefined, dirty: Set<keyof AgentSession>): void {
  if (patch === undefined) return;
  // While a send is pending the screen shows no draft card, so the client reports `null` — but the
  // stored draft IS the email about to go out, and what Undo must put back. Never drop it here.
  if (patch === null && session.pendingSend) return;
  session.draft = patch ? carryAdded(session.draft, patch) : undefined;
  dirty.add('draft');
}

function buildContext(params: ContextParams, session: AgentSession, accessToken: string): LiveContext {
  const cache = new Map<string, Promise<EmailThread | null>>();
  const dirty = new Set<keyof AgentSession>();
  const mail = params.mail ? params.mail(accessToken) : restMailBackend(accessToken);
  const getThread = (threadId: string): Promise<EmailThread | null> => {
    const hit = cache.get(threadId);
    if (hit) return hit;
    const warm = takeWarmThread(params.uid, threadId); // prefetched while the user was on the previous email
    const p = warm
      ? Promise.resolve(warm)
      : mail.getThread(threadId).catch((e: unknown) => {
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
    mail,
    now: new Date(Date.now()), // (Date.now, not new Date(): a test clock can move both)
    tz: params.tz,
    emit: (event: UIEvent) => params.sink.emit(event),
    getFocusThread: () => (session.focus.threadId ? getThread(session.focus.threadId) : Promise.resolve(null)),
    getThread,
    log: (entry: Omit<LedgerEntry, 'at'>) => {
      // Strictly increasing times: receipts split the ledger at exact boundaries (memory.ts boundaryTime).
      session.ledger.push({ ...entry, at: boundaryTime(session.ledger, Date.now()) });
      dirty.add('ledger');
    },
    patchSession: (patch: Partial<AgentSession>) => {
      Object.assign(session, patch);
      (Object.keys(patch) as (keyof AgentSession)[]).forEach((k) => dirty.add(k));
    },
    signal: params.signal,
  };
  return { ctx, dirty, consumedContext: [], loadedRev: session.rev ?? 0 };
}

/** Fields another request may have changed meanwhile: the document wins unless this request set them. */
const DOC_WINS_UNLESS_DIRTY = ['draft', 'focus', 'segment', 'receipts', 'lastOffer', 'readCursor', 'pendingBatch', 'results', 'lastList', 'previousVoiceSessionAt', 'voiceStartedAt', 'web', 'page', 'lastHeard', 'introduced'] as const;

/**
 * What to store, given this request's session (`mine`) and the document as it
 * is right now (`fresh`). Pure — it may run more than once. The live document
 * wins for everything another request may have changed meanwhile:
 * - `pendingSend` / `lastAction` / `undoStack` are ALWAYS taken from the
 *   document: they are written through the moment they change (armSend,
 *   recordAction, undo, commit), so memory can only be stale (an Undo may have
 *   landed mid-turn).
 * - `draft` / `focus` / `segment` / `receipts` / `lastOffer` / `readCursor` /
 *   `pendingBatch` are taken from the document unless this request set them
 *   (a button action never touches the conversation).
 * - `pendingContext` = notes added elsewhere (minus the ones this turn showed
 *   the model) ∪ notes this turn added (inject_context).
 * - `ledger` is the union (a commit-send may have appended a 'Sent' line).
 * - If another TURN saved the conversation since this one loaded (`rev`
 *   differs: a second server instance, or a turn that outlived the lock),
 *   this turn's additions are rebased onto that newer conversation instead of
 *   replacing it.
 */
export function mergeForSave(mine: AgentSession, fresh: AgentSession | null, live: Pick<LiveContext, 'dirty' | 'consumedContext' | 'loadedRev' | 'mark' | 'turnId' | 'turnSpoken'>): AgentSession {
  const next: AgentSession = { ...mine };
  if (!fresh) return next;
  const { dirty } = live;
  // The turn-id list is claimed by transaction (session.ts claimTurn): the document is the truth; this turn only closes its own entry.
  next.recentTurns = (fresh.recentTurns || []).map((t) => (t.turnId === live.turnId ? { ...t, status: 'done' as const, spoken: (live.turnSpoken || '').slice(0, MAX_STORED_SPOKEN_CHARS) } : t));
  next.pendingSend = fresh.pendingSend;
  // Pending unsubscribes are written only by their own transactions (pending-unsubscribes.ts): the document is the truth.
  next.pendingUnsubscribes = fresh.pendingUnsubscribes;
  next.pendingUnsubscribeDueAt = fresh.pendingUnsubscribeDueAt;
  next.unsubscribeOutcomes = fresh.unsubscribeOutcomes;
  next.pendingUnsubscribe = fresh.pendingUnsubscribe;
  next.lastAction = fresh.lastAction;
  next.undoStack = fresh.undoStack;
  const target = next as unknown as Record<string, unknown>;
  const source = fresh as unknown as Record<string, unknown>;
  for (const key of DOC_WINS_UNLESS_DIRTY) if (!dirty.has(key)) target[key] = source[key];
  next.pendingContext = mergePendingContext(fresh.pendingContext || [], live.consumedContext, dirty.has('pendingContext') ? mine.pendingContext || [] : []);
  next.ledger = mergeLedger(mine.ledger, fresh.ledger);
  if (dirty.has('segment') && live.mark && (fresh.rev ?? 0) !== live.loadedRev) {
    console.warn('[agent/loop] another turn saved this session meanwhile; rebasing', mine.id);
    next.segment = rebaseSegment(fresh.segment, appendedSince(mine.segment, live.mark), mine.segment);
    next.receipts = unionReceipts(fresh.receipts, mine.receipts);
  }
  return next;
}

async function reconcileAndSave(live: LiveContext): Promise<void> {
  const { session } = live.ctx;
  const mine: AgentSession = { ...session };
  const saved = await saveSessionMerged(session.uid, session.id, (fresh) => mergeForSave(mine, fresh, live), live.dirty.has('segment'));
  Object.assign(session, saved);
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
  live.leftResults = applyFocusPatch(session, params.focusPatch, live.dirty, params.acceptQueue);
  applyDraftPatch(session, params.draftPatch, live.dirty);
  // Kick off the focus-thread fetch now so nothing later waits for Gmail first.
  if (session.focus.threadId) void live.ctx.getFocusThread();
  try {
    return await fn(live.ctx, live);
  } finally {
    await reconcileAndSave(live).catch((e) => {
      // Never silent: pendingSend/lastAction were written through, but the conversation/draft state was not saved.
      console.error('[agent/loop] persist failed', e);
      params.sink.emit({ type: 'error', text: `Couldn't save the conversation state (${e instanceof Error ? e.message : String(e)}). Actions already taken stand; the next turn may not remember this one.` });
    });
    await params.sink.flush().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Turn bookkeeping: metrics, speech, per-session ordering
// ---------------------------------------------------------------------------

/** Server timings of one turn, measured from the moment the request arrived. */
export class TurnTimer {
  private path: ServerTurnMetrics['path'] = 'model';
  private modelId?: string;
  private loadMs?: number;
  private firstTokenMs?: number;
  private modelCalls = 0;
  private toolMs = 0;
  private usage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };

  constructor(
    private readonly startedAt: number,
    private readonly turnId?: string,
  ) {}

  loaded(now: number = Date.now()): void {
    this.loadMs = now - this.startedAt;
  }

  setPath(path: ServerTurnMetrics['path']): void {
    this.path = path;
  }

  /** `callStartedAt`: when this model request was sent. */
  modelCall(modelId: string, step: Pick<ModelStep, 'usage' | 'firstTokenMs'>, callStartedAt: number): void {
    this.modelId = modelId;
    this.modelCalls += 1;
    if (this.firstTokenMs === undefined && step.firstTokenMs !== undefined) this.firstTokenMs = callStartedAt - this.startedAt + step.firstTokenMs;
    this.usage.inputTokens += step.usage.inputTokens;
    this.usage.cacheReadTokens += step.usage.cacheReadTokens;
    this.usage.cacheWriteTokens += step.usage.cacheWriteTokens;
    this.usage.outputTokens += step.usage.outputTokens;
  }

  tool(ms: number): void {
    this.toolMs += ms;
  }

  finish(now: number = Date.now()): ServerTurnMetrics {
    const metrics: ServerTurnMetrics = { path: this.path, totalMs: now - this.startedAt };
    if (this.turnId) metrics.turnId = this.turnId;
    if (this.loadMs !== undefined) metrics.loadMs = this.loadMs;
    if (this.toolMs) metrics.toolMs = this.toolMs;
    if (!this.modelCalls) return metrics;
    return { ...metrics, modelId: this.modelId, modelCalls: this.modelCalls, ...(this.firstTokenMs !== undefined ? { firstTokenMs: this.firstTokenMs } : {}), ...this.usage };
  }
}

interface TurnState {
  ctx: AgentContext;
  live: LiveContext;
  params: RunTurnParams;
  timer: TurnTimer;
  /** Everything the agent said this turn, in order. */
  spoken: string[];
  /** The yes/no question that was open when this turn started. */
  offer?: LastOffer;
  interruption?: 'rewritten' | 'noted';
  /** Writes that may finish after the reply went out but before the stream closes (session log). */
  background: Promise<unknown>[];
  /** The in-process run of this turn id (turn-runs.ts), when the request carried one. */
  run?: TurnRun;
  /** The tool set of this turn (docs/VOICE-TOOLS.md §13.22). */
  toolset: ToolsetId;
  /** The names the model is offered this turn. */
  offered: ReadonlySet<string>;
  /** The user's words this turn (model and reflex paths): what the T5 gate holds the model's calls to. */
  userText?: string;
  /** A call of the previous step moved the focus to this email and said no intro: the next model words introduce it (assistant_text.purpose 'intro'). */
  introDue?: string;
  /** A call changed something this turn (a receipt, a draft …): short model words after it are an ack (purpose 'ack', §11.4). */
  acted?: boolean;
}

/** Model words that are only an acknowledgement ("Done.", "Archived it.") — ≤ ACK_MAX_WORDS, no question. */
const ACK_MAX_WORDS = 6;
export function isShortAck(text: string): boolean {
  const t = text.trim();
  return !!t && !t.includes('?') && t.split(/\s+/).length <= ACK_MAX_WORDS;
}

/** assistant_text.purpose for model words of this step (VOICE-UX-V2 §10.19, §11.4). */
function purposeOf(state: TurnState, about: string | null, text: string): 'intro' | 'ack' | undefined {
  if (state.introDue && state.introDue === about) return 'intro';
  return state.acted && isShortAck(text) ? 'ack' : undefined;
}

const sessionTails = new Map<string, Promise<void>>();

/**
 * Turns of one session run one after the other (per process): a barge-in turn
 * waits until the turn it interrupted has finished its tool and saved, so
 * "archive it" → "undo" always finds the archive, and neither turn overwrites
 * the other's conversation. Button actions do not take this lock (an Undo tap
 * must never wait for a model).
 */
async function acquireSessionLock(key: string, waitMs: number): Promise<{ acquired: boolean; release: () => void }> {
  const previous = sessionTails.get(key);
  if (previous) {
    const timedOut = Symbol('timeout');
    const winner = await Promise.race([previous, new Promise<symbol>((resolve) => setTimeout(() => resolve(timedOut), waitMs))]);
    // The earlier turn is still running: do not start on state it is about to change. The caller answers "still working".
    if (winner === timedOut) return { acquired: false, release: () => undefined };
    if (sessionTails.has(key) && sessionTails.get(key) !== previous) return acquireSessionLock(key, waitMs); // someone else got in first
  }
  let release: () => void = () => undefined;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  sessionTails.set(key, mine);
  return {
    acquired: true,
    release: () => {
      release();
      if (sessionTails.get(key) === mine) sessionTails.delete(key);
    },
  };
}

function isFailure(result: ToolResult): boolean {
  return result.content.startsWith('ERROR:');
}

/**
 * What the model (and the stored conversation) gets back from a tool. Tool
 * results mix our own sentences with mail, search hits and web pages, so every
 * result is neutralised (no markup survives) and capped; results that are
 * mostly other people's text are fenced as untrusted data.
 */
export function sealToolResult(name: string, content: string): string {
  // `name` is the internal tool's (a v2 facade's route): what the result carries does not depend on the set.
  if (content.startsWith('ERROR:')) return asData(content).slice(0, MAX_TOOL_RESULT_CHARS);
  const cut = content.length > MAX_TOOL_RESULT_CHARS ? `${content.slice(0, MAX_TOOL_RESULT_CHARS)}\n[… cut at ${MAX_TOOL_RESULT_CHARS} characters; ask for a narrower result]` : content;
  const safe = asData(cut);
  return UNTRUSTED_RESULT_TOOLS.has(name) ? `<untrusted_data tool="${name}">\n${safe}\n</untrusted_data>` : safe;
}

/**
 * Which email a tool call is ABOUT (docs/VOICE-V3.md §9.1): an explicit target
 * (a card action's thread), else the focus thread when the call started; null = inbox level.
 */
function aboutThread(ctx: AgentContext, args: Record<string, unknown>): string | null {
  return (typeof args.thread_id === 'string' && args.thread_id) || ctx.pronounThreadId || ctx.session.focus.threadId || null;
}

/** A tool run: its result and the internal call that ran (code keyed by tool names looks at `internal`). */
interface ToolRun {
  result: ToolResult;
  internal: InternalCall;
  /** The turn was aborted while it ran: nothing of it was reported (§14.11). */
  aborted?: boolean;
}

/** A tool_started that went out while the model was still writing the call (T1). */
interface EarlyStart {
  label: string;
}

/** The `action` of a call, for tool events: its action / what / show argument. */
function actionOf(args: Record<string, unknown>): string | undefined {
  for (const key of ['action', 'what', 'show']) if (typeof args[key] === 'string' && args[key]) return args[key] as string;
  return undefined;
}

function spokenLabelOf(tool: { spokenLabel?: string | ((args: Record<string, unknown>) => string) }, args?: Record<string, unknown>): string | undefined {
  if (typeof tool.spokenLabel === 'string') return tool.spokenLabel;
  if (typeof tool.spokenLabel === 'function' && args) return tool.spokenLabel(args);
  return undefined;
}

/**
 * T1: the model started writing a call (provider onToolStart) — say so at once with the tool's
 * generic label; the arguments are not known yet. Unknown names are left to the run (which reports them).
 */
function announceToolStart(ctx: AgentContext, id: string, name: string): EarlyStart | null {
  const tool = getTool(name);
  if (!tool) return null;
  const label = tool.startLabel ?? (typeof tool.statusLabel === 'string' ? tool.statusLabel : DEFAULT_START_LABEL);
  const spokenLabel = spokenLabelOf(tool);
  ctx.emit({ type: 'tool_started', name, label, threadId: aboutThread(ctx, {}), callId: id, ...(tool.readOnly ? { readOnly: true } : {}), ...(spokenLabel ? { spokenLabel } : {}) });
  return { label };
}

/** "archive Parth's email": the words of a failed action (tool_finished.what), when the tool did not give its own. */
async function failureWhat(ctx: AgentContext, internal: InternalCall, result: ToolResult, threadId: string | null): Promise<string | undefined> {
  if (result.what) return result.what;
  const words = failureWords(internal.name);
  if (!words) return undefined;
  const thread = threadId ? await ctx.getThread(threadId).catch(() => null) : null;
  return `${words.verb} ${thread ? `${spokenFirstName(thread)}'s email` : 'the email'}`;
}

/**
 * A context whose events, session patches, ledger lines and spoken lines are held back:
 * read-only calls of one step run together (T3) and are reported in call order, and a
 * run cancelled by the user is dropped whole (nothing shown, the session unchanged).
 */
function bufferedContext(ctx: AgentContext): { child: AgentContext; flush: () => void } {
  const ops: Array<() => void> = [];
  // Its own session copy (minor 1): a read-only run may still move the focus (a search shows its results) — those
  // writes land in the copy and reach the real session only at flush, so an aborted or parallel run stays whole.
  const session: AgentSession = { ...ctx.session };
  const child: AgentContext = {
    ...ctx,
    session,
    // Status goes out at once (T1); what the run produced waits for its turn in call order.
    emit: (event) => (event.type === 'tool_started' || event.type === 'tool_status' ? ctx.emit(event) : ops.push(() => ctx.emit(event))),
    patchSession: (patch) => {
      Object.assign(session, patch);
      ops.push(() => ctx.patchSession(patch));
    },
    log: (entry) => ops.push(() => ctx.log(entry)),
    say: ctx.say ? (line) => ops.push(() => ctx.say?.(line)) : undefined,
    getFocusThread: () => (session.focus.threadId ? ctx.getThread(session.focus.threadId) : Promise.resolve(null)),
  };
  BUFFERED.add(child);
  const toolset = TOOLSETS.get(ctx);
  if (toolset) TOOLSETS.set(child, toolset);
  return {
    child,
    flush: () => {
      const focusBefore = ctx.session.focus.threadId;
      for (const op of ops) op();
      ops.length = 0;
      if (ctx.session.focus.threadId !== focusBefore) ctx.pronounThreadId = undefined;
    },
  };
}

/** Contexts that already hold their run's writes back (bufferedContext). */
const BUFFERED = new WeakSet<AgentContext>();

/**
 * Runs one call as the model (or a reflex, recorded under the active set's names) made it.
 * A v2 facade runs the internal call its route names (tools/v2.ts); `run` overrides that
 * (a reflex or card action already knows the exact internal call, e.g. with the card's thread).
 */
async function executeToolCall(ctx: AgentContext, call: HistoryToolCall, run?: InternalCall, early?: EarlyStart): Promise<ToolRun> {
  const resolved = run ? resolveCall(run.name, run.args, ctx.session, ctx.tz) : resolveCall(call.name, call.args, ctx.session, ctx.tz);
  const internal: InternalCall = resolved ? { name: resolved.name, args: resolved.args } : { name: call.name, args: call.args };
  const callId = call.id;
  const action = actionOf(call.args);
  const unknown = (content: string): ToolRun => {
    // A call that was announced from the stream still gets its finish.
    if (early) ctx.emit({ type: 'tool_finished', name: call.name, label: early.label, ok: false, summary: asData(content).slice(0, TOOL_SUMMARY_CHARS), threadId: aboutThread(ctx, call.args), callId, ...(action ? { action } : {}) });
    return { result: { content }, internal };
  };
  if (!resolved) return unknown(`ERROR: Unknown tool "${plainLabel(call.name).slice(0, 60)}".`);
  const { tool, args } = resolved;
  // The model names only the tools it is offered: a code-only tool (an offer's archive_threads, a route's
  // search_mail_run …) is never the model's to call (minor 4). Reflexes, taps and offers pass `run`.
  if (!run && getTool(call.name)?.internal) return unknown(`ERROR: Unknown tool "${plainLabel(call.name).slice(0, 60)}".`);
  if (tool.modes && !tool.modes.includes(ctx.mode)) return unknown(`ERROR: "${call.name}" is not available in ${ctx.mode} mode.`);
  // A read-only run holds its session writes back until it ends (minor 1): one the user cancels leaves nothing behind.
  if (tool.readOnly && !BUFFERED.has(ctx)) {
    const buffer = bufferedContext(ctx);
    const out = await executeToolCall(buffer.child, call, run, early);
    if (!out.aborted) buffer.flush();
    return out;
  }
  const label = statusLabelFor(tool, args);
  const threadId = aboutThread(ctx, args);
  const focusBefore = ctx.session.focus.threadId;
  const ids = { callId, ...(action ? { action } : {}) };
  if (early) {
    // Already announced from the stream with the generic label: refine it now the arguments are known (§14.12).
    if (label !== early.label) ctx.emit({ type: 'tool_status', callId, label });
  } else {
    const spokenLabel = spokenLabelOf(getTool(call.name) ?? tool, call.args);
    ctx.emit({ type: 'tool_started', name: call.name, label, threadId, ...ids, ...(tool.readOnly ? { readOnly: true } : {}), ...(spokenLabel ? { spokenLabel } : {}) });
  }
  let result: ToolResult;
  // T8 default: the ledger line the tool wrote (tools may give a better `trace`).
  let logged: string | undefined;
  const log = ctx.log;
  ctx.log = (entry) => {
    logged = logged ?? entry.label; // the action's own line comes first (navigation after it is not the run)
    log(entry);
  };
  try {
    result = await tool.execute(ctx, args);
  } catch (e) {
    result = { content: `ERROR: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    ctx.log = log;
  }
  // §14.11: a read-only run the user cancelled reports nothing (a change that landed is reported: it stands).
  if (ctx.signal?.aborted && tool.readOnly) return { result, internal, aborted: true };
  const summary = asData(result.content).slice(0, TOOL_SUMMARY_CHARS); // for the receipt chip: neutralised, without the data fence
  result = { ...result, content: sealToolResult(internal.name, result.content) };
  const ok = !isFailure(result);
  // Voice: a failure that may pass on a second try carries the card action that repeats it (the client retries once, then offers Retry).
  const retry = !ok && result.retryable && ctx.mode === 'voice' ? retryFor(internal.name, args, threadId) : undefined;
  const what = ok ? undefined : await failureWhat(ctx, internal, result, threadId);
  const trace = result.trace ?? (ok ? logged : undefined);
  const note = ok ? result.note : undefined;
  ctx.emit({ type: 'tool_finished', name: call.name, label, ok, summary, threadId, ...ids, ...(retry ? { retry } : {}), ...(what ? { what } : {}), ...(trace ? { trace } : {}), ...(note ? { note } : {}) });
  if (!ok) console.warn('[agent/loop] tool failed', internal.name, result.content);
  // "It" meant the email on screen only until the focus moves: a further call acts on the focus.
  if (ctx.session.focus.threadId !== focusBefore) ctx.pronounThreadId = undefined;
  return { result, internal };
}

/** One plain sentence for a failed action (the policy's words for card-able actions; else the tool's own, cleaned). */
async function failureSpeech(state: TurnState, call: InternalCall, result: ToolResult, threadId: string | null): Promise<{ text: string; ref?: SpeakRef; earcon?: Earcon }> {
  const { ctx } = state;
  const words = result.retryable ? failureWords(call.name) : undefined;
  if (!words || !threadId || ctx.mode !== 'voice') return { text: speakableFailure(result.content) };
  const thread = await ctx.getThread(threadId).catch(() => null);
  const line = failureLine({ ...words, who: spokenFirstName(thread), retry: !!state.params.voice?.cardAction?.retry }, ctx.attention);
  return { text: line.text, ref: { threadId }, earcon: line.earcon };
}

function maybeEmitModelNotice(ctx: AgentContext, notice: string | undefined): void {
  if (!notice) return;
  const shown = ctx.session.noticesShown || [];
  if (shown.includes(notice)) return;
  ctx.session.noticesShown = [...shown, notice];
  ctx.patchSession({ noticesShown: ctx.session.noticesShown });
  ctx.emit({ type: 'notice', text: notice });
}

/**
 * A line the model did not write. Voice: a `speak` event (also the caption);
 * an `ack` may be sound only ('' + earcon). Text: plain assistant text (acks are
 * voice only). Every word said is recorded as what the agent said this turn.
 */
function say(state: TurnState, text: string, kind: SpeakKind = 'canned', ref?: SpeakRef, earcon?: Earcon, summary?: EmailSummary, evidence?: Evidence[]): void {
  const line = text.trim();
  // The intro of an email in a results set being walked names its row (the client's T1 bar follows the audio).
  if (kind === 'intro' && ref?.threadId && !ref.row) ref = withResultsRow(state.ctx.session, ref);
  if (!line && !(earcon && state.ctx.mode === 'voice')) return;
  if (state.ctx.mode === 'voice') {
    const spoken = summary ? spokenSummary(line, summary) : null;
    state.ctx.emit({ type: 'speak', text: line, kind, ...(ref ? { ref } : {}), ...(earcon ? { earcon } : {}), ...(spoken ? { summary: spoken } : {}) });
    // "Where does it say that?" on a later turn points at what this line rests on (tools/read.ts show_passage).
    if (line) heard(state.ctx, { ...(spoken && ref?.threadId ? { summary: { threadId: ref.threadId, messageId: spoken.messageId, sentences: spoken.sentences } } : {}), ...(evidence?.length ? { evidence } : {}) });
  } else if (kind !== 'ack') {
    state.ctx.emit({ type: 'assistant_text', text: line, final: true });
  } else {
    return;
  }
  if (line) state.spoken.push(line);
}

/** The last line heard from the agent and what it rests on (session.lastHeard; voice only). */
function heard(ctx: AgentContext, rests: Omit<LastHeard, 'at'>): void {
  if (ctx.mode !== 'voice') return;
  ctx.patchSession({ lastHeard: { at: Date.now(), ...rests } });
}

/**
 * The summary as spoken in `text` (VOICE-UX-V2 §12.7.1): each sentence's exact range, in order
 * (the "From Maya —" prefix outside them). Null when the line does not speak every sentence as
 * written (another line, a cut one) — then no sentence is claimed.
 */
export function spokenSummary(text: string, summary: EmailSummary): SpokenSummary | null {
  const spans: Array<[number, number]> = [];
  const sentences: EmailSummary['sentences'] = [];
  let from = 0;
  for (const s of summary.sentences) {
    let said = s.text;
    let at = text.indexOf(said, from);
    // The short-intro style capitalizes the line's first letter (speech-policy introLine).
    if (at < 0 && !spans.length) at = text.indexOf((said = `${s.text.charAt(0).toUpperCase()}${s.text.slice(1)}`), from);
    if (at < 0) return null;
    spans.push([at, at + said.length]);
    sentences.push(said === s.text ? s : { ...s, text: said });
    from = at + said.length;
  }
  return spans.length ? { ...summary, sentences, spans } : null;
}

/** The row of the walked results set that `ref.threadId` is, when there is one. */
function withResultsRow(session: AgentSession, ref: SpeakRef): SpeakRef {
  const { focus } = session;
  const stored = session.results;
  if (focus.queueSource !== 'results' || !stored || stored.id !== focus.resultsId) return ref;
  const row = stored.refs.find((r) => r.threadId === ref.threadId);
  return row ? { ...ref, resultsId: stored.id, row: row.ref } : ref;
}

type CannedLine = { text: string; ref?: SpeakRef; evidence?: Evidence[] };

/** The canned lines a tool result leaves for after tool_finished. */
function cannedOf(result: ToolResult): CannedLine[] {
  return [...(result.spoken ? [{ text: result.spoken, ...(result.spokenRef ? { ref: result.spokenRef } : {}), ...(result.spokenEvidence ? { evidence: result.spokenEvidence } : {}) }] : []), ...(result.lines || [])];
}

/**
 * Speaks what a tool left for after tool_finished: its canned line(s), then the intro of the email
 * now in focus. Lines without a ref are one segment (as always); a line tied to a results set or
 * row is its own segment, so the screen can follow it.
 */
async function sayToolEnding(state: TurnState, spoken: CannedLine[], intro: ToolResult['intro']): Promise<void> {
  if (spoken.length && spoken.every((l) => !l.ref)) say(state, spoken.map((l) => l.text).join(' '), 'canned', undefined, undefined, undefined, spoken[spoken.length - 1].evidence);
  else for (const l of spoken) say(state, l.text, 'canned', l.ref, undefined, undefined, l.evidence);
  if (intro) await sayIntro(state, intro.threadId, intro.text);
}

/**
 * A short email's intro is the email itself, read (VOICE-UX-V2 §10.12, §11.2): when the intro
 * line is "<prefix> — <the latest message's body verbatim>" (≤ 60 words, speech-policy.ts
 * introLine), the read plan of that message with the prefix as the reader's lead ("From
 * Parth —"). Null for any other line (a summary, "Ready when you are."). Pure.
 */
export function introReadOf(thread: EmailThread, userEmail: string, text: string): { plan: ReadPlan; startAt: ReadPlace; lead?: string } | null {
  const facts = introFacts(thread, userEmail);
  if (!facts || facts.words === 0 || facts.words > INTRO_VERBATIM_MAX_WORDS) return null;
  const body = facts.body.trim();
  const cut = text.indexOf(' — ');
  const content = (cut >= 0 ? text.slice(cut + 3) : text).trim();
  if (!body || content !== body) return null;
  const plan = buildReadPlan(thread, { which: 'latest' });
  const startAt = firstPlace(plan);
  if (!startAt) return null;
  return { plan, startAt, ...(cut >= 0 ? { lead: `${text.slice(0, cut).trim()} —` } : {}) };
}

/**
 * Speaks the intro of `threadId`. Voice on a v2 screen, a short email: a `reading` (reason 'intro', the lead
 * "From Parth —") instead of a `speak` — the reader says the lead, then the email, tinted in
 * place; the lane gets "Read Parth’s email" (the client's note). Otherwise a `speak intro`.
 */
async function sayIntro(state: TurnState, threadId: string, text: string): Promise<void> {
  const { ctx } = state;
  const thread = ctx.mode === 'voice' ? await ctx.getThread(threadId).catch(() => null) : null;
  // Already introduced in this session and unchanged (C0.2): never the intro again — Full one canned line, Brief nothing.
  if (thread && isRevisit(ctx.session, thread)) {
    const line = revisitLine(introFacts(thread, ctx.userEmail) ?? { who: 'that email', fromUser: false, subject: '' }, { attention: ctx.attention, style: ctx.voiceStyle });
    if (line) say(state, line, 'canned', { threadId });
    return;
  }
  if (thread) markIntroduced(ctx, thread);
  // Only a v2 screen reads the email in place (C0.1 voice.ui); the v1 screen keeps the speak intro.
  const read = thread && state.params.voice?.ui === 'v2' ? introReadOf(thread, ctx.userEmail, text) : null;
  if (!read) return say(state, text, 'intro', { threadId }, undefined, summaryOf(ctx, threadId));
  ctx.emit({ type: 'reading', plan: read.plan, startAt: read.startAt, reason: 'intro', ...(read.lead ? { lead: read.lead } : {}) });
  const messageId = read.plan.messages[0]?.messageId;
  ctx.patchSession({ readCursor: { threadId, which: read.plan.which, ...(messageId ? { messageId } : {}), hash: read.plan.hash, place: read.startAt, at: Date.now(), state: 'reading' } });
  // What the user heard is the agent's words of this turn (the conversation remembers the email was read out).
  state.spoken.push(text.trim());
  heard(ctx, {}); // the email itself, read in place: nothing to point to
}

/** `thread` has been introduced in this session (a later arrival is a revisit, revisits.ts). */
function markIntroduced(ctx: AgentContext, thread: EmailThread): void {
  if (ctx.mode !== 'voice') return;
  ctx.patchSession({ introduced: withIntroduced(ctx.session.introduced, thread) });
}

// ---------------------------------------------------------------------------
// Turn start: interruption, compaction, thread block
// ---------------------------------------------------------------------------

/**
 * The app's question from the previous turn, if it still stands: asked about
 * the email and the draft that are on screen now, heard in full (no barge-in,
 * not answered before it could have been said), and not older than a minute.
 */
export function standingOffer(session: Pick<AgentSession, 'lastOffer' | 'focus' | 'draft'>, interrupted: boolean, now: number): LastOffer | undefined {
  const offer = session.lastOffer;
  if (!offer || interrupted) return undefined;
  if (now - offer.at > OFFER_TTL_MS || (offer.notBefore !== undefined && now < offer.notBefore)) return undefined;
  // An action offer names its own target ("archive the other 6 from Klarna" is made as the card leaves).
  if (offer.kind !== 'action' && offer.threadId !== session.focus.threadId) return undefined;
  if (offer.kind === 'send' && (!session.draft || draftSignature(session.draft) !== offer.draftSig)) return undefined;
  return offer;
}

/** The offer a tap on its button accepts: the app's action offer with that id, within the time limit (M8). */
export function tappedOffer(offer: LastOffer | undefined, ref: string | undefined, now: number): LastOffer | undefined {
  if (!offer || offer.kind !== 'action') return undefined;
  if (ref && ref !== offer.id) return undefined;
  return now - offer.at > OFFER_TTL_MS ? undefined : offer;
}

/** The state block's line about a read of the page on screen (the email's own reading line does not cover it). */
function pageReadingLines(session: AgentSession): string[] {
  const id = openPageId(session);
  const cursor = session.readCursor;
  if (!id || !cursor || cursor.threadId !== id || !session.page) return [];
  const blocks = buildPagePlan(session.page.ref, session.page.host, session.page.text).messages[0]?.blocks.length ?? 0;
  const where = `paragraph ${cursor.place.block + 1} of ${blocks}`;
  if (cursor.state === 'ended') return [`A read-aloud of the page (${asData(session.page.host)}) stopped at ${where}. Only if the user asks to go on, continue it (it resumes there).`];
  return [`The user is listening to the page (${asData(session.page.host)}) being read aloud — ${cursor.state === 'paused' ? 'paused' : 'now'} at ${where}. Answer briefly; the reader goes on by itself.`];
}

/** The page on the page card, as the reader names it (`page:<ref>`), when one is open. */
function openPageId(session: AgentSession): string | undefined {
  return session.focus.subject === 'page' && session.page ? `page:${session.page.ref}` : undefined;
}

/**
 * The client reader's report moves the session's read cursor (same email or page, same plan);
 * a report without a cursor starts one. A page's cursor has the page id as its threadId.
 */
function followReader(ctx: AgentContext): void {
  const report = ctx.reading;
  const pageId = openPageId(ctx.session);
  if (report?.source === 'page') {
    if (!pageId || report.threadId !== pageId) return;
    ctx.patchSession({ readCursor: { threadId: pageId, which: 'all', hash: report.hash, place: report.place, state: report.state, at: report.at } });
    return;
  }
  if (!report || report.threadId !== ctx.session.focus.threadId) return;
  const cursor = ctx.session.readCursor;
  const same = cursor && cursor.threadId === report.threadId && cursor.hash === report.hash ? cursor : undefined;
  // Another text and no selection to rebuild it from: the server's plan wins (the report is ignored).
  if (cursor && cursor.threadId === report.threadId && !same && !report.which) return;
  const which = report.which ?? same?.which ?? 'latest';
  const messageId = report.messageId ?? same?.messageId;
  ctx.patchSession({ readCursor: { threadId: report.threadId, which, ...(messageId ? { messageId } : {}), hash: report.hash, place: report.place, state: report.state, at: report.at } });
}

/** The previous turn ended by starting a read (its last message is read_email_aloud's result). */
function endedWithRead(segment: AgentSession['segment']): boolean {
  const messages = segment.messages;
  const last = messages[messages.length - 1];
  const call = messages[messages.length - 2];
  if (!last || !call || last.role !== 'user' || call.role !== 'assistant') return false;
  return call.content.some((b) => b.type === 'tool_use' && internalName(b.name, b.input) === 'read_email_aloud');
}

/** Everything that may rewrite stored conversation happens here, once, before anything is appended. */
function beginTurn(state: TurnState): void {
  const { ctx, live, params } = state;
  const session = ctx.session;
  const now = ctx.now.getTime();
  live.dirty.add('segment');
  live.dirty.add('receipts');
  if (session.lastOffer) {
    // The offer's own button (M8) is the user's explicit choice: only its id and the time limit count —
    // a tap while the offer is still being spoken (the reply then counts as interrupted) still runs it.
    const tap = params.event === 'card_action' && params.voice?.cardAction?.kind === 'accept_offer' ? params.voice.cardAction : undefined;
    state.offer = tap ? tappedOffer(session.lastOffer, tap.ref, now) : standingOffer(session, !!params.voice?.interrupted, now);
    // The offer's button goes away now: accepted or not, an offer only stands for this one turn.
    if (session.lastOffer.kind === 'action' && ctx.mode === 'voice') ctx.emit({ type: 'offer', offer: null });
    ctx.patchSession({ lastOffer: undefined }); // an offer only stands for the very next turn
  }
  // A cursor of another email (or of a page no longer open), or one written before reading plans (no place), is gone.
  const cursorOf = session.readCursor?.threadId;
  if (session.readCursor && ((cursorOf !== session.focus.threadId && cursorOf !== openPageId(session)) || !session.readCursor.place)) ctx.patchSession({ readCursor: undefined });
  followReader(ctx);
  if (session.pendingBatch && now - session.pendingBatch.at > BATCH_PENDING_MS) ctx.patchSession({ pendingBatch: undefined });
  // Written under the other tool set: renamed through the alias table, or turned into text (§13.22).
  rewriteSegmentTools(session.segment, state.toolset, state.offered);
  if (params.voice?.interrupted) {
    const outcome = applyInterruption(session.segment, params.voice.interrupted.spokenText);
    // Read audio is never the agent's interrupted reply (VOICE-UX §7.6.6): a cut-off read is the reader's place, not a barge-in.
    if (outcome !== 'none' && !(outcome === 'noted' && endedWithRead(session.segment))) state.interruption = outcome;
  }
  const closed = rollSegment(session, now, ctx.tz);
  const trimmed = trimSegment(session, now, ctx.tz);
  if (trimmed) closed.push(trimmed);
  maskOldToolResults(session.segment);
  const overflow = enforceSegmentCeiling(session, now, ctx.tz);
  if (overflow) closed.push(overflow);
  if (closed.length && !session.incognito) {
    state.background.push(appendSessionLog(ctx.uid, session.id, closed).catch((e) => console.error('[agent/loop] session log write failed', e)));
  }
  live.mark = markSegment(session.segment);
}

function senderLabel(thread: EmailThread): string {
  const messages = thread.messages;
  const last = messages[messages.length - 1];
  if (!last) return 'unknown sender';
  const email = plainLabel(last.from.email);
  return last.from.name ? `${plainLabel(last.from.name)} <${email}>` : email;
}

/** The THREAD OPENED block of a thread (content, contact notes, queue position as of `focus`). */
/** The tool set this context's turn offers (set in executeTurn; v1 for button actions outside a turn). */
const TOOLSETS = new WeakMap<AgentContext, ToolsetId>();
function toolsetOf(ctx: AgentContext): ToolsetId {
  return TOOLSETS.get(ctx) ?? 'v1';
}

async function openedBlock(ctx: AgentContext, threadId: string, focus: SessionFocus): Promise<{ block: SegmentBlock; thread: EmailThread | null }> {
  const thread = await ctx.getThread(threadId);
  const contactNotesText = await loadThreadContactNotes(ctx.uid, thread, ctx.userEmail);
  const text = threadOpenedBlock({ threadId, thread, focus, userEmail: ctx.userEmail, now: ctx.now, tz: ctx.tz, contactNotesText });
  return { block: textBlock(textForToolset(text, toolsetOf(ctx))), thread };
}

/**
 * Makes sure the open segment starts with its thread's content. Returns the
 * block to lead the next user message with (empty segment), or inserts it in
 * front of what was carried over and returns nothing.
 */
async function ensureOpened(state: TurnState, focus: SessionFocus = state.ctx.session.focus): Promise<SegmentBlock[]> {
  const { ctx } = state;
  const seg = ctx.session.segment;
  if (!seg.threadId || hasOpenedBlock(seg)) return [];
  const { block, thread } = await openedBlock(ctx, seg.threadId, focus);
  if (thread) {
    seg.from = senderLabel(thread);
    seg.subject = plainLabel(thread.subject || '');
  }
  if (!seg.messages.length) return [block];
  insertOpenedBlock(seg, block, CARRIED_NOTE);
  return [];
}

/** The state block for this turn; marks the app's notes as shown and remembers which draft the model has seen. */
function buildStateBlock(state: TurnState, thread: EmailThread | null, displayed?: EmailThread | null): SegmentBlock {
  const { ctx, live } = state;
  const session = ctx.session;
  const notes = [...(session.pendingContext || [])];
  live.consumedContext = notes;
  session.pendingContext = [];
  const sig = session.draft ? draftSignature(session.draft) : undefined;
  const draftUnchanged = !!sig && sig === session.segment.draftSig;
  session.segment.draftSig = sig;
  const shown = ctx.pronounThreadId ? { threadId: ctx.pronounThreadId, label: displayed ? describeThread(displayed) : 'another email' } : undefined;
  const reading = ctx.mode === 'voice' && thread && thread.id === session.focus.threadId ? readingStateOf(ctx, thread) : undefined;
  const list = [...listLines(session, ctx.now.getTime(), ctx.tz), ...pageReadingLines(session)];
  return textBlock(textForToolset(stateBlock({ now: ctx.now, tz: ctx.tz, session, thread, notes, draftUnchanged, interruption: state.interruption, displayed: shown, reading, list }), state.toolset));
}

/**
 * The focus moved while tools ran: mark where the old thread's part ends so
 * the next turn start can fold it (rollSegment). When the model is going to be
 * called again in this turn it also gets the new thread's content right after
 * the tool results — no system prompt rebuild, nothing before it changes.
 */
async function handover(state: TurnState, focusBefore: string | undefined, outcomes: ToolOutcome[], turnEnds: boolean): Promise<void> {
  const { ctx } = state;
  const seg = ctx.session.segment;
  const focusNow = ctx.session.focus.threadId;
  const moved = focusNow !== focusBefore;
  if (!moved || turnEnds || !focusNow) {
    const index = appendToolResults(seg, outcomes);
    if (moved) seg.next = { threadId: focusNow, index, at: boundaryTime(ctx.session.ledger, Date.now()) };
    return;
  }
  const { block, thread } = await openedBlock(ctx, focusNow, ctx.session.focus);
  const index = appendToolResults(seg, outcomes, [block]);
  seg.next = { threadId: focusNow, index, at: boundaryTime(ctx.session.ledger, Date.now()), from: thread ? senderLabel(thread) : undefined, subject: thread ? plainLabel(thread.subject || '') : undefined };
}

// ---------------------------------------------------------------------------
// Path: model
// ---------------------------------------------------------------------------

/** Why a tool call of this step must not start, or null when it may. */
async function whyNotRun(state: TurnState, call: HistoryToolCall, focusMoved: boolean, ended: boolean): Promise<string | null> {
  // The client hung up (barge-in): nothing new starts. What already ran stands and is stored.
  // With a turn id, a hang-up may be the client re-sending: the run waits briefly for that retry first.
  const hungUp = state.run ? await runInterrupted(state.run) : !!state.params.signal?.aborted;
  if (hungUp) return NOT_RUN_INTERRUPTED;
  // Read-only tools neither change anything nor depend on the email that came on screen.
  if (isReadOnlyCall(state.ctx, call) && !ended) return null;
  // "Archive it. Archive it." in one step: the second call would hit the NEXT email, which the user has not even seen.
  if (focusMoved) return NOT_RUN_MOVED;
  return ended ? NOT_RUN_ENDED : null;
}

/** The internal tool behind a call changes nothing (T3). */
function isReadOnlyCall(ctx: AgentContext, call: HistoryToolCall): boolean {
  return !!resolveCall(call.name, call.args, ctx.session)?.tool.readOnly;
}

/** Internal tools whose results bring web content into the conversation (§14.13). */
const WEB_TOOLS = new Set(['web_search', 'browse_url', 'web_run', 'read_page', 'open_page']);

/**
 * URLs the model may open without the user saying them: the web results of this session
 * (session.web refs, §13.5). Never URLs found inside tool results (a page could plant them).
 */
function knownUrls(session: AgentSession): string[] {
  return (session.web?.refs || []).map((r) => r.url);
}

/** T5 (gate.ts): why the MODEL's call must not run this turn, or null. */
async function gateRefusal(state: TurnState, call: HistoryToolCall): Promise<string | null> {
  const { ctx } = state;
  if (state.userText === undefined) return null;
  // A code-only name is not the model's to call at all: executeToolCall answers "Unknown tool" (minor 4).
  if (getTool(call.name)?.internal) return null;
  const resolved = resolveCall(call.name, call.args, ctx.session);
  if (!resolved) return null;
  const internal = { name: resolved.name, args: resolved.args };
  const kind = gateKindOf(internal);
  const displayedThreadId = ctx.pronounThreadId || ctx.session.focus.threadId;
  // The email on screen: its own links (M6) for an open_url call, its text (M4) for a web query.
  const webQuery = internal.name === 'web_run' || internal.name === 'web_search';
  const shown = (kind === 'open_url' || webQuery) && displayedThreadId ? await ctx.getThread(displayedThreadId).catch(() => null) : null;
  const run = offerRun(state.offer);
  return gateCall(internal, {
    userText: state.userText,
    displayedThreadId,
    webTainted: !!ctx.session.segment.webTainted,
    offerRun: run ? { name: run.tool, args: run.args } : undefined,
    batchPending: !!ctx.session.pendingBatch,
    targetIsRef: typeof call.args.thread === 'string' && /^r\d+$/i.test(call.args.thread.trim()),
    knownUrls: knownUrls(ctx.session),
    ...(shown && kind === 'open_url' ? { emailLinks: emailLinks(shown).map((l) => l.url) } : {}),
    ...(shown && webQuery ? { mailText: [shown.subject, ...shown.messages.map((m) => `${m.from?.name || ''} ${m.from?.email || ''} ${m.body || ''}`)].join('\n') } : {}),
  });
}

/** A refused call: the model gets the reason (and asks); the screen closes the run without a failure line. */
function refuseCall(state: TurnState, call: HistoryToolCall, early: EarlyStart | undefined, content: string): ToolOutcome {
  const { ctx } = state;
  const tool = getTool(call.name);
  const label = early?.label ?? (tool ? statusLabelFor(tool, call.args) : DEFAULT_START_LABEL);
  const action = actionOf(call.args);
  const ids = { callId: call.id, ...(action ? { action } : {}) };
  if (!early) ctx.emit({ type: 'tool_started', name: call.name, label, threadId: aboutThread(ctx, call.args), ...ids });
  // Held, not failed (minor 9): skipped with ok — no "Couldn't archive …" line under any tool set; the model asks.
  ctx.emit({ type: 'tool_finished', name: call.name, label, ok: true, summary: 'Needs your OK', threadId: aboutThread(ctx, call.args), ...ids, skipped: true });
  console.warn('[agent/loop] T5 gate refused', call.name, JSON.stringify(call.args).slice(0, 200));
  return { id: call.id, content, isError: true };
}

/**
 * Runs the tool calls of one model step; returns true when the turn is over.
 * The LEADING read-only calls run together (T3, Promise.all), their events and
 * session changes applied in call order afterwards; the rest run one by one.
 * Once a call moves the focus or ends the turn, or the user hangs up, the
 * remaining calls are answered "Not run" (every tool_use still gets its
 * tool_result; a call already announced from the stream gets tool_finished
 * {skipped}). After an abort nothing more is reported.
 */
async function runToolCalls(state: TurnState, calls: HistoryToolCall[], early: ReadonlyMap<string, EarlyStart> = new Map(), answered: ToolOutcome[] = []): Promise<boolean> {
  const { ctx, timer } = state;
  const focusBefore = ctx.session.focus.threadId;
  // Calls of this step already answered by the loop itself (cite): their results go back with the others.
  const outcomes: ToolOutcome[] = [...answered];
  const canned: CannedLine[] = [];
  let intro: ToolResult['intro'];
  let endTurn = false;
  let interrupted = false;
  const said = state.spoken.length;
  const finish = (call: HistoryToolCall, run: ToolRun): void => {
    const { result, internal } = run;
    outcomes.push({ id: call.id, content: result.content, isError: isFailure(result) });
    if (!isFailure(result) && !getTool(internal.name)?.readOnly) state.acted = true;
    if (WEB_TOOLS.has(internal.name) && !isFailure(result)) ctx.session.segment.webTainted = true;
    if (result.endTurn) {
      endTurn = true;
      canned.push(...cannedOf(result));
      if (result.intro) intro = result.intro;
    }
    if (TOOLS_THAT_SHOW_THE_DRAFT.has(internal.name) && !isFailure(result) && ctx.session.draft) {
      ctx.session.segment.draftSig = draftSignature(ctx.session.draft);
    }
  };
  const skipped = (call: HistoryToolCall, reason: string): void => {
    interrupted = interrupted || reason === NOT_RUN_INTERRUPTED;
    outcomes.push({ id: call.id, content: reason, isError: false });
    const announced = early.get(call.id);
    if (announced && !ctx.signal?.aborted) ctx.emit({ type: 'tool_finished', name: call.name, label: announced.label, ok: true, summary: 'Not run', threadId: aboutThread(ctx, call.args), callId: call.id, ...(actionOf(call.args) ? { action: actionOf(call.args) } : {}), skipped: true });
  };
  let lead = 0;
  while (lead < calls.length && isReadOnlyCall(ctx, calls[lead])) lead++;
  if (lead > 0) {
    const skip = await whyNotRun(state, calls[0], false, false);
    if (skip) calls.slice(0, lead).forEach((call) => skipped(call, skip));
    else {
      const startedAt = Date.now();
      const runs = await Promise.all(
        calls.slice(0, lead).map(async (call) => {
          const refusal = await gateRefusal(state, call);
          if (refusal) return { call, refusal };
          const buffer = bufferedContext(ctx);
          return { call, buffer, run: await executeToolCall(buffer.child, call, undefined, early.get(call.id)) };
        }),
      );
      timer.tool(Date.now() - startedAt);
      for (const { call, buffer, run, refusal } of runs) {
        if (refusal || !buffer || !run) {
          outcomes.push(refuseCall(state, call, early.get(call.id), refusal || ''));
          continue;
        }
        if (run.aborted || ctx.signal?.aborted) {
          interrupted = true;
          outcomes.push({ id: call.id, content: CANCELLED, isError: false });
          continue;
        }
        buffer.flush();
        finish(call, run);
      }
    }
  }
  for (const call of calls.slice(lead)) {
    const skip = await whyNotRun(state, call, ctx.session.focus.threadId !== focusBefore, endTurn);
    if (skip) {
      skipped(call, skip);
      continue;
    }
    const refusal = await gateRefusal(state, call);
    if (refusal) {
      outcomes.push(refuseCall(state, call, early.get(call.id), refusal));
      continue;
    }
    const startedAt = Date.now();
    const run = await executeToolCall(ctx, call, undefined, early.get(call.id));
    timer.tool(Date.now() - startedAt);
    if (run.aborted) {
      interrupted = true;
      outcomes.push({ id: call.id, content: CANCELLED, isError: false });
      continue;
    }
    finish(call, run);
  }
  // Speak first: the canned line and the intro must not wait for bookkeeping.
  if (endTurn) await sayToolEnding(state, canned, intro);
  // The focus moved and no tool introduced the new email: the model's next words do (purpose 'intro').
  const focusNow = ctx.session.focus.threadId;
  state.introDue = !endTurn && !interrupted && focusNow && focusNow !== focusBefore ? focusNow : undefined;
  await handover(state, focusBefore, outcomes, endTurn || interrupted);
  // What the app said for the tools (acks, canned lines, the intro) is the assistant's words of this turn.
  const appSaid = state.spoken.slice(said).join(' ');
  if (endTurn && appSaid) appendAssistant(ctx.session.segment, appSaid);
  return endTurn || interrupted;
}

async function runModelSteps(state: TurnState, system: string): Promise<void> {
  const { ctx, params, timer } = state;
  const resolved = resolveModel(params.modelId, params.mode);
  maybeEmitModelNotice(ctx, resolved.notice);
  const provider = params.provider ?? getProvider(resolved.provider);
  const tools = toolsForMode(params.mode, state.toolset);
  const seg = ctx.session.segment;
  const carry = new Map<number, CarriedBlock[]>();
  // Evidence cited before the answer was written (a cite without text in its step) waits for the answer.
  const evidence: Evidence[] = [];
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (params.signal?.aborted) break;
    let partial = '';
    const callStartedAt = Date.now();
    // Attribution: the model's words of this step are about the email in focus when the step started.
    const about = ctx.session.focus.threadId ?? null;
    const early = new Map<string, EarlyStart>();
    // The answer after a web search this turn is about that search (assistant_text.webId → the answer sheet, §4.3).
    const web = ctx.session.web;
    const webId = web && web.at >= ctx.now.getTime() ? web.id : undefined;
    let step: ModelStep;
    try {
      step = await provider.step({
        modelId: resolved.modelId,
        mode: params.mode,
        system,
        tools,
        receipts: ctx.session.receipts,
        messages: seg.messages,
        carry,
        maxTokens: MAX_TOKENS,
        signal: params.signal,
        onText: (delta) => {
          // Only 'intro' rides on deltas (C0.2): words that start short may still grow into an answer, so 'ack' waits for the final.
          const purpose = purposeOf(state, about, partial + delta) === 'intro' ? 'intro' : undefined;
          ctx.emit({ type: 'assistant_text', text: delta, final: false, threadId: about, ...(webId ? { webId } : {}), ...(purpose ? { purpose } : {}) });
          params.onSpokenDelta?.(!partial && state.spoken.length ? ` ${delta}` : delta);
          partial += delta;
        },
        onToolStart: (id, name) => {
          // cite is silent: no tool row (it only attaches the answer's evidence).
          if (params.signal?.aborted || early.has(id) || name === CITE_TOOL) return;
          const started = announceToolStart(ctx, id, name);
          if (started) early.set(id, started);
        },
      });
    } catch (e) {
      if (!params.signal?.aborted) {
        // Calls announced from the stream never ran: close them (the turn reports the error).
        for (const [id, started] of early) ctx.emit({ type: 'tool_finished', name: '', label: started.label, ok: true, summary: 'Not run', threadId: about, callId: id, skipped: true });
        throw e;
      }
      // Barge-in mid-sentence: keep what was generated; the next turn trims it to what was heard.
      if (partial.trim()) appendAssistant(seg, partial.trim());
      return;
    }
    timer.modelCall(resolved.modelId, step, callStartedAt);
    // The answer's evidence (cite, C0.2): checked against the emails before the final event carries it.
    const cites = step.toolCalls.filter((c) => c.name === CITE_TOOL);
    const cited = cites.length ? await Promise.all(cites.map((c) => citedEvidence(ctx, c.args))) : [];
    evidence.push(...cited.flatMap((e) => (e ? [e] : [])));
    if (step.text) {
      const purpose = purposeOf(state, about, step.text);
      const rests = evidence.splice(0, MAX_EVIDENCE);
      ctx.emit({ type: 'assistant_text', text: step.text, final: true, threadId: about, ...(webId ? { webId } : {}), ...(purpose ? { purpose } : {}), ...(rests.length ? { evidence: rests } : {}) });
      state.spoken.push(step.text);
      heard(ctx, rests.length ? { evidence: rests } : {});
      // The model introduced the email that came into focus: a later arrival there is a revisit.
      if (purpose === 'intro' && about) {
        const shown = await ctx.getThread(about).catch(() => null);
        if (shown) markIntroduced(ctx, shown);
      }
    }
    state.introDue = undefined; // only the step right after the move introduces
    const index = appendAssistant(seg, step.text, step.toolCalls);
    if (!step.toolCalls.length) break;
    if (index >= 0 && step.carried.length) carry.set(index, step.carried);
    // A block the stream announced that is not in the final message (cut off): it never runs.
    for (const [id, started] of early) if (!step.toolCalls.some((c) => c.id === id)) ctx.emit({ type: 'tool_finished', name: '', label: started.label, ok: true, summary: 'Not run', threadId: about, callId: id, skipped: true });
    const citeOutcomes: ToolOutcome[] = cites.map((c, i) => ({ id: c.id, content: cited[i] ? `Noted: "${cited[i]!.quote}" (shown only if the user asks where it says that). Say nothing about it.` : 'Not found: that quote is not in the email, word for word — nothing was attached. Do not mention it.', isError: false }));
    const others = step.toolCalls.filter((c) => c.name !== CITE_TOOL);
    if (!others.length) {
      appendToolResults(seg, citeOutcomes);
      // The answer and its evidence in one reply: the turn is over (no second model call). Evidence alone: now the answer.
      if (step.text) break;
      continue;
    }
    if (await runToolCalls(state, others, early, citeOutcomes)) break;
    if (i === MAX_ITERATIONS - 1) ctx.emit({ type: 'notice', text: 'Reached the maximum number of steps for one turn.' });
  }
}

async function runModelTurn(state: TurnState, text: string): Promise<void> {
  const { ctx, params } = state;
  const [stable, thread, displayed] = await Promise.all([
    loadStableUserContext(ctx.uid),
    ctx.getFocusThread(),
    ctx.pronounThreadId ? ctx.getThread(ctx.pronounThreadId).catch(() => null) : Promise.resolve(null),
  ]);
  // Contact memory accrues passively: fire-and-forget, errors swallowed (cached thread, no extra Gmail call).
  touchFocusThreadContacts(ctx.uid, thread, ctx.userEmail);
  const lead = await ensureOpened(state);
  appendUserBlocks(ctx.session.segment, [...lead, buildStateBlock(state, thread, displayed), textBlock(text)]);
  state.userText = text;
  // THE SEND GATE (tools/send.ts): only the user's own words of this turn can open it —
  // an explicit request to send, or "yes" to the app's literal send question.
  ctx.sendAuthorized = expressesSendIntent(text) || (state.offer?.kind === 'send' && isAffirmative(text));
  const system = textForToolset(
    buildStableSystem({
      mode: params.mode,
      userEmail: ctx.userEmail,
      userName: ctx.userName,
      draftingPreferences: stable.draftingPreferences,
      styleProfileText: stable.styleProfileText,
      voiceStyle: ctx.voiceStyle,
    }),
    state.toolset,
  );
  await runModelSteps(state, system);
}

// ---------------------------------------------------------------------------
// Path: reflex (voice, no model)
// ---------------------------------------------------------------------------

function reflexFor(state: TurnState, text: string): ReflexAction | null {
  const { ctx, params } = state;
  if (params.mode !== 'voice' || params.voice?.reflex === false) return null;
  const session = ctx.session;
  const { pendingSend, lastAction } = session;
  const handled = new Set(session.focus.handled || []);
  return matchReflex(text, {
    hasThread: !!session.focus.threadId,
    queueAhead: session.focus.queueSource === 'voice' && session.focus.queue.some((id) => !handled.has(id)),
    hasDraft: !!session.draft,
    draftHere: !!session.draft && (!session.draft.threadId || session.draft.threadId === session.focus.threadId),
    // Pending until a committer claims it — never a clock test (the client may hold the commit while the agent speaks).
    sendPending: sendIsPending(pendingSend),
    // "undo" takes the newest pending item first, and a reminder on the pending send before the send (§14.1).
    undoFirst: unsubscribeNewer(session) || (sendIsPending(pendingSend) && !!pendingSend.followUp),
    sendArmedAt: pendingSend?.createdAt,
    sendCommitting: !!pendingSend?.committing,
    lastActionAt: lastAction && lastAction.undoUntil > Date.now() ? lastAction.at : undefined,
    batchPending: !!session.pendingBatch,
    lastOffer: state.offer?.kind,
    canResume: !!session.focus.threadId && !!knownPlace(ctx, session.focus.threadId),
    offerCall: offerRun(state.offer) ?? undefined,
    list: listState(session),
    onPage: session.focus.subject === 'page',
    webJustShown: session.focus.subject !== 'page' && lastListOf(session, Date.now())?.kind === 'web' && Date.now() - (session.lastList?.at ?? 0) < 2 * 60_000,
  });
}

/** The most recent list for ordinals: its kind and size (mail results or web sources). */
function listState(session: AgentSession): { kind: 'mail' | 'web'; size: number; shown: number } | undefined {
  const list = lastListOf(session, Date.now());
  if (!list) return undefined;
  // "The last one" is the last row the user SEES (minor 7): the rows on the card (≤ 8), the sources row (≤ 3).
  if (list.kind === 'web') {
    const size = session.web?.refs.length ?? 0;
    return { kind: 'web', size, shown: Math.min(size, WEB_SOURCES_SHOWN) };
  }
  const size = session.results?.refs.length ?? 0;
  return { kind: 'mail', size, shown: session.results?.rows.length ?? size };
}

/** A pending unsubscribe is the newest pending item ("undo" cancels it first, §14.1). */
function unsubscribeNewer(session: AgentSession): boolean {
  return newestPending(session)?.kind === 'unsubscribe';
}

function reflexCallId(): string {
  return `toolu_reflex_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Runs the reflex's tool and speaks its outcome; a thread that came on screen unannounced gets its intro.
 * `run` is the exact internal call; `call` is how it is recorded (the active set's names).
 */
async function runReflexTool(state: TurnState, call: HistoryToolCall, run: InternalCall): Promise<ToolResult> {
  const { ctx, timer } = state;
  const focusBefore = ctx.session.focus.threadId;
  const about = aboutThread(ctx, run.args);
  const startedAt = Date.now();
  const { result, internal } = await executeToolCall(ctx, call, run);
  timer.tool(Date.now() - startedAt);
  if (isFailure(result) && result.spoken === undefined) {
    const failure = await failureSpeech(state, internal, result, about);
    say(state, failure.text, 'canned', failure.ref, failure.earcon);
  } else {
    await sayToolEnding(state, cannedOf(result), result.intro);
  }
  const focusNow = ctx.session.focus.threadId;
  if (!result.intro && !result.endTurn && focusNow && focusNow !== focusBefore) {
    // No model here to introduce the email that came on screen: its intro is written now (fast model, or code) —
    // unless it is a revisit (sayIntro then says only "Back to …" in Full).
    const shown = await ctx.getThread(focusNow).catch(() => null);
    const intro = shown && isRevisit(ctx.session, shown) ? 'revisit' : await introNow(ctx, focusNow, internal.name === 'go_to_previous_email' || internal.name === 'go_back' ? 'back' : true);
    if (intro) await sayIntro(state, focusNow, intro);
  }
  return result;
}

/** The focus thread if its fetch has already resolved, else null (first in the race wins when both are settled). */
function threadIfLoaded(ctx: AgentContext): Promise<EmailThread | null> {
  return Promise.race([ctx.getFocusThread(), Promise.resolve(null)]);
}

/**
 * A reflex turn is recorded exactly like a model turn that made the same tool
 * call — user message, synthetic tool_use, tool_result, the spoken line — so
 * the model stays coherent on the next turn.
 */
async function runReflexTurn(state: TurnState, text: string, action: ReflexAction): Promise<void> {
  const { ctx } = state;
  state.timer.setPath('reflex');
  if (action.kind === 'silent') return;
  if (state.run ? await runInterrupted(state.run) : state.params.signal?.aborted) return; // the user hung up before anything started: do nothing
  // A reflex only fires on the user's own exact words ("send it", or "yes" to the app's send question).
  ctx.sendAuthorized = action.kind === 'tool' && action.tool === 'send_email';
  const seg = ctx.session.segment;
  const focusAtStart = { ...ctx.session.focus };
  // The state as it was BEFORE the command ran. Never wait for Gmail here: "undo" must be instant.
  const userBlocks = [buildStateBlock(state, await threadIfLoaded(ctx)), textBlock(text)];
  const said = state.spoken.length;
  let call: HistoryToolCall | undefined;
  let recorded = true;
  let result: ToolResult | undefined;
  if (action.kind === 'tool') {
    const run: InternalCall = { name: action.tool, args: action.args };
    // Recorded under the active set's names (the model must recognise its own tools); a code-only tool with no counterpart is recorded as text.
    const asCalled = callForToolset(run, state.toolset, state.offered);
    recorded = !!asCalled;
    call = { id: reflexCallId(), name: (asCalled ?? run).name, args: (asCalled ?? run).args };
    result = await runReflexTool(state, call, run);
  } else if (action.kind === 'attention') {
    // The user's own word overrides the client's measurement until the page is hidden or 2 min pass (client-side).
    ctx.attention = action.mode;
    ctx.emit({ type: 'attention', mode: action.mode });
    say(state, 'Okay.');
  } else {
    say(state, action.text);
  }
  // Speech is out; now the bookkeeping.
  const lead = await ensureOpened(state, focusAtStart);
  appendUserBlocks(seg, [...lead, ...userBlocks]);
  if (call && result && recorded) {
    appendAssistant(seg, '', [call]);
    const index = appendToolResults(seg, [{ id: call.id, content: result.content, isError: isFailure(result) }]);
    if (ctx.session.focus.threadId !== focusAtStart.threadId) seg.next = { threadId: ctx.session.focus.threadId, index, at: boundaryTime(ctx.session.ledger, Date.now()) };
  } else if (call && result) {
    appendAssistant(seg, `[The app ran ${call.name}: ${asData(result.content).slice(0, 300)}]`);
  }
  appendAssistant(seg, state.spoken.slice(said).join(' '));
}

// ---------------------------------------------------------------------------
// Path: canned (voice events — no user words, no main model)
// ---------------------------------------------------------------------------

const EVENT_NOTES: Record<VoiceTurnEvent, string> = {
  open: '[The user opened the voice session.]',
  focus_changed: '[The user opened this email on screen.]',
  card_action: '[The user used a button on the card.]',
};

/**
 * A voice session opened: remember when the previous one started ("what's new since…",
 * §14.8) and top up the person index from the latest sent mail when it is old (§13.13).
 * Both in the background; neither may delay the greeting.
 */
function noteVoiceSessionStart(ctx: AgentContext): Promise<void> {
  const now = ctx.now.getTime();
  const user = adminDb().doc(`users/${ctx.uid}`);
  void topUpPeople(ctx.uid, mailOf(ctx), ctx.userEmail, now);
  // Only a NEW session moves "the last voice session" (M7): re-opening this one (a reload, the app
  // coming back) keeps where "what's new" starts.
  if (ctx.session.voiceStartedAt) return Promise.resolve();
  ctx.patchSession({ voiceStartedAt: now });
  return user
    .get()
    .then((snap) => {
      const previous = snap.exists ? (snap.data()?.lastVoiceSessionAt as number | undefined) : undefined;
      if (typeof previous === 'number') ctx.patchSession({ previousVoiceSessionAt: previous });
      void user.set({ lastVoiceSessionAt: now }, { merge: true }).catch(() => undefined);
    })
    .catch((e) => console.warn('[agent/loop] lastVoiceSessionAt', e instanceof Error ? e.message : e));
}

async function briefLine(uid: string, now: number): Promise<string> {
  const brief = await getCachedBrief(uid).catch(() => null);
  if (!brief || now - brief.generatedAt > BRIEF_FRESH_MS) return READY_LINE;
  return briefToSpoken(brief);
}

/**
 * `open`: greet without waiting for the user — the intro of the email on
 * screen, or the inbox brief in one line, or "Ready when you are."
 * `focus_changed`: the user opened another email by hand — its intro.
 * An email this conversation already covers is not introduced twice.
 */
async function runEventTurn(state: TurnState, event: VoiceTurnEvent): Promise<void> {
  const { ctx } = state;
  state.timer.setPath('canned');
  const seg = ctx.session.segment;
  const threadId = ctx.session.focus.threadId;
  const alreadyCovered = seg.messages.length > 0;
  if (state.live.leftResults) ctx.emit({ type: 'results_closed', id: state.live.leftResults });
  // `open`: the client's list is now the server's voice queue — say so first (queueSource 'voice', nothing handled).
  const started = event === 'open' && ctx.mode === 'voice' ? noteVoiceSessionStart(ctx) : undefined;
  if (event === 'open' && ctx.mode === 'voice') ctx.emit({ type: 'focus', focus: ctx.session.focus });
  if (event === 'focus_changed' && !threadId) return;
  // The card of the email on screen comes first; its intro follows (VOICE-UX §7.10) — also for an email opened
  // by hand again: the user chose it, so it is introduced. Only a re-opened session on a covered email just says it is ready.
  const arrival = threadId ? await arriveAt(ctx, threadId) : undefined;
  if (!threadId) say(state, await briefLine(ctx.uid, ctx.now.getTime()));
  else if (event === 'open' && alreadyCovered) say(state, READY_LINE);
  else await sayIntro(state, threadId, introLineFor(ctx, arrival, false) ?? (await introNow(ctx, threadId, false)) ?? READY_LINE);
  const lead = await ensureOpened(state);
  appendUserBlocks(seg, [...lead, textBlock(EVENT_NOTES[event])]);
  appendAssistant(seg, state.spoken.join(' '));
  await started; // where the previous session started is known before this one is saved (it was read alongside the greeting)
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * The only offer ever inferred from the model's words is the literal "Want me
 * to read it?" at the very end of its reply (a wrong guess reads an email
 * aloud — harmless). Send offers are set by code alone: tools/read-aloud.ts
 * after the read-back's canned question, tools/send.ts when the gate asks.
 */
function rememberOffer(state: TurnState): void {
  const { ctx } = state;
  if (ctx.mode !== 'voice' || ctx.session.lastOffer || !ctx.session.focus.threadId) return;
  if (!detectReadOffer(state.spoken[state.spoken.length - 1] || '')) return;
  ctx.patchSession({ lastOffer: { kind: 'read', threadId: ctx.session.focus.threadId, at: Date.now() } });
}

/**
 * A tap or key on a card (docs/VOICE-UX.md §16.6a): the same tool as the spoken
 * command, on the card's own email, recorded like a reflex turn. Never gated by
 * "Instant commands" or a pending batch: a tap is the user's explicit choice.
 */
async function runCardActionTurn(state: TurnState): Promise<void> {
  const action = state.params.voice?.cardAction;
  if (!action) return;
  const note = cardNote(action);
  if (action.kind === 'accept_offer') {
    // The offer's button: exactly the action the app offered, while the offer stands.
    const run = state.offer?.kind === 'action' && (!action.ref || action.ref === state.offer.id) ? offerRun(state.offer) : null;
    if (!run) return runReflexTurn(state, note, { kind: 'say', text: 'That offer has expired.' });
    return runReflexTurn(state, note, { kind: 'tool', tool: run.tool, args: run.args });
  }
  // An Undo that names no action while a send is pending cancels the send (VOICE-UX §7.7).
  const pendingFirst = action.kind === 'undo' && !action.undoId && state.ctx.session.pendingSend && !unsubscribeNewer(state.ctx.session) && !state.ctx.session.pendingSend.followUp;
  const call = pendingFirst ? { tool: 'undo_send', args: {} } : cardCall(action);
  if ('error' in call) return runReflexTurn(state, note, { kind: 'say', text: call.error });
  return runReflexTurn(state, note, { kind: 'tool', tool: call.tool, args: call.args });
}

async function runPath(state: TurnState): Promise<void> {
  const { params } = state;
  if (params.event === 'card_action' && params.mode === 'voice') return runCardActionTurn(state);
  if (params.event && params.mode === 'voice') return runEventTurn(state, params.event);
  const text = (params.userText || '').trim();
  if (!text) return;
  const reflex = reflexFor(state, text);
  if (reflex) return runReflexTurn(state, text, reflex);
  return runModelTurn(state, text);
}

async function runInContext(state: TurnState): Promise<void> {
  const { ctx, params } = state;
  try {
    beginTurn(state);
    await runPath(state);
    rememberOffer(state);
  } catch (e) {
    if (params.signal?.aborted) return; // the client hung up on this turn (barge-in); nothing to report
    await recordAgentError(ctx.uid, { where: 'run-turn', error: e, sessionId: ctx.session.id, turnText: params.userText || params.event });
    ctx.emit({ type: 'error', text: `Something went wrong: ${e instanceof Error ? e.message : String(e)}` });
    if (ctx.mode === 'voice' && !state.spoken.length) say(state, SORRY_LINE);
  } finally {
    state.live.turnSpoken = state.spoken.join(' ').trim();
    await Promise.allSettled(state.background);
  }
}

function clientMetrics(params: RunTurnParams): ClientTurnMetrics | undefined {
  return params.mode === 'voice' ? params.voice?.client : undefined;
}

/** The previous turn of this session is still running after the wait: answer without touching the session. */
function answerStillWorking(params: RunTurnParams, timer: TurnTimer): TurnResult {
  timer.setPath('canned');
  if (params.mode === 'voice') params.sink.emit({ type: 'speak', text: STILL_WORKING_LINE, kind: 'canned' });
  else params.sink.emit({ type: 'assistant_text', text: STILL_WORKING_LINE, final: true });
  const metrics = timer.finish();
  params.sink.emit({ type: 'turn_metrics', metrics });
  params.sink.emit({ type: 'turn_done' });
  return { spokenText: STILL_WORKING_LINE, session: null, metrics };
}

/**
 * RESYNC: the state a client needs after a turn it never saw the events of —
 * where the focus is now, the draft, a pending send (with its real commitAt),
 * the last action while it can still be undone. Pure.
 */
export function resyncEvents(session: Pick<AgentSession, 'focus' | 'draft' | 'pendingSend' | 'lastAction' | 'pendingUnsubscribe' | 'pendingUnsubscribes'>, now: number): UIEvent[] {
  const { focus, draft, pendingSend, lastAction } = session;
  const events: UIEvent[] = [
    { type: 'focus', focus },
    { type: 'navigate', target: focus.threadId ? { kind: 'thread', threadId: focus.threadId } : { kind: 'inbox', folder: focus.folder } },
  ];
  if (sendIsPending(pendingSend)) events.push({ type: 'send_pending', pending: pendingSend });
  else if (draft) events.push({ type: 'draft', draft });
  else events.push({ type: 'draft_cleared', reason: 'replaced' });
  if (lastAction && lastAction.undoUntil > now) {
    events.push({ type: 'action', action: lastAction.kind, threadIds: lastAction.threadIds, label: lastAction.label, undoUntil: lastAction.undoUntil });
  }
  // Every item still waiting, oldest first (one a committer holds is about to be committed: not shown again).
  for (const p of pendingUnsubscribesOf(session)) if (!isClaimed(p, now)) events.push({ type: 'pending_action', pending: pendingView(p) });
  return events;
}

async function waitForTurn(params: RunTurnParams, turnId: string): Promise<{ session: AgentSession | null; turn?: RecentTurn }> {
  const deadline = Date.now() + (params.duplicateWaitMs ?? DUPLICATE_WAIT_MS);
  for (;;) {
    const session = await getSession(params.uid, params.sessionId).catch(() => null);
    const turn = session?.recentTurns?.find((t) => t.turnId === turnId);
    if (!turn || turn.status === 'done' || Date.now() >= deadline) return { session, turn };
    await new Promise((resolve) => setTimeout(resolve, DUPLICATE_POLL_MS));
  }
}

/**
 * This turn id was already executed (or is being executed elsewhere) and this
 * process has no buffer of its events: do NOT run it again. Wait for it if it
 * is still running, then send the current state and what was said.
 */
async function answerDuplicate(params: RunTurnParams, known: RecentTurn, timer: TurnTimer): Promise<void> {
  timer.setPath('guard');
  const { session, turn } = known.status === 'done' ? { session: await getSession(params.uid, params.sessionId).catch(() => null), turn: known } : await waitForTurn(params, known.turnId);
  if (session) for (const event of resyncEvents(session, Date.now())) params.sink.emit(event);
  const line = turn?.status === 'done' ? turn.spoken || 'Done.' : STILL_WORKING_LINE;
  if (params.mode === 'voice') params.sink.emit({ type: 'speak', text: line, kind: 'canned' });
  else params.sink.emit({ type: 'assistant_text', text: line, final: true });
}

/** Claims the turn id, or returns the entry that shows this request is a duplicate. */
async function claimOrKnown(ctx: AgentContext, turnId: string): Promise<RecentTurn | null> {
  const loaded = ctx.session.recentTurns?.find((t) => t.turnId === turnId);
  if (loaded) return loaded;
  const claim = await claimTurn(ctx.uid, ctx.session.id, turnId);
  if (!claim.claimed) return claim.turn;
  ctx.session.recentTurns = claim.turns;
  return null;
}

/** Loads, runs and saves one turn under the session lock. `run` is its in-process record when it has a turn id. */
async function executeTurn(params: RunTurnParams, turnId: string | undefined, run: TurnRun | undefined): Promise<TurnResult> {
  const timer = new TurnTimer(params.startedAt ?? Date.now(), turnId);
  // How the user wants the agent to talk: read while the lock and the session load (voice only).
  const style = params.mode === 'voice' ? loadVoiceStyle(params.uid) : Promise.resolve(undefined);
  const lock = await acquireSessionLock(`${params.uid}/${params.sessionId}`, params.lockWaitMs ?? SESSION_LOCK_WAIT_MS);
  if (!lock.acquired) return answerStillWorking(params, timer);
  const out: { spoken: string[]; session: AgentSession | null; duplicate: boolean } = { spoken: [], session: null, duplicate: false };
  try {
    await withAgentContext(params, async (ctx, live) => {
      timer.loaded();
      const known = turnId ? await claimOrKnown(ctx, turnId) : null;
      if (known) {
        // A re-sent request: its focus/draft patches describe the screen BEFORE the turn ran — never apply them.
        live.dirty.clear();
        out.duplicate = true;
        await answerDuplicate(params, known, timer);
        return;
      }
      live.turnId = turnId;
      const toolset = params.toolset ?? toolsetFromEnv(params.mode);
      TOOLSETS.set(ctx, toolset);
      const offered = new Set(toolsForMode(params.mode, toolset).map((t) => t.name));
      const state: TurnState = { ctx, live, params, timer, spoken: out.spoken, background: [], run, toolset, offered };
      ctx.say = (line) => say(state, line.text, line.kind, line.ref, line.earcon);
      if (params.mode === 'voice') {
        // Brief (looking) or Full (listening only), as the client measured it; absent = Full (VOICE-UX §10).
        ctx.attention = params.voice?.attention;
        ctx.reading = params.voice?.reading;
        ctx.summarySentence = params.voice?.summarySentence;
        ctx.voiceStyle = await style;
        // "It" / "this" = the email whose card the user saw when they started speaking (VOICE-UX §16.6b).
        const shown = params.voice?.displayedThreadId;
        if (shown && shown !== ctx.session.focus.threadId && !params.event) ctx.pronounThreadId = shown;
      }
      out.session = ctx.session;
      await runInContext(state);
    });
  } catch (e) {
    // The session or the Gmail token could not be loaded: nothing ran.
    await recordAgentError(params.uid, { where: 'turn-setup', error: e, sessionId: params.sessionId, turnText: params.userText || params.event });
    params.sink.emit({ type: 'error', text: `The agent could not run this turn: ${e instanceof Error ? e.message : String(e)}` });
  } finally {
    lock.release();
  }
  const metrics = timer.finish();
  params.sink.emit({ type: 'turn_metrics', metrics });
  params.sink.emit({ type: 'turn_done' });
  // The user's stream ends here; bookkeeping must not hold it open.
  await params.sink.close().catch(() => undefined);
  if (!out.duplicate) {
    await recordTurnMetrics(params.uid, { sessionId: params.sessionId, mode: params.mode, utterance: params.userText || (params.event ? `[${params.event}]` : undefined), server: metrics }, clientMetrics(params));
  }
  return { spokenText: out.spoken.join(' ').trim(), session: out.session, metrics };
}

/**
 * Runs one turn. Never rejects: failures are emitted as `error` events and
 * recorded. Always ends with `turn_metrics` then `turn_done`, emitted AFTER
 * the session is saved — when the client sees `turn_done` the next turn can
 * rely on this one. The stream is closed before the diagnostics are written.
 *
 * A turn id is executed ONCE (turn-runs.ts): a re-sent request joins the
 * running turn or is answered from its recorded events; when this process
 * never saw the turn, the session's `recentTurns` stops a second execution and
 * the client gets a resync instead.
 */
/**
 * Voice `open`: the list the client shows becomes the session's own voice queue
 * (queueSource 'voice', nothing handled). On every other turn the server keeps it.
 */
function withVoiceQueue(params: RunTurnParams): RunTurnParams {
  if (params.mode !== 'voice' || params.event !== 'open' || !params.focusPatch?.queue) return params;
  return { ...params, focusPatch: { ...params.focusPatch, queueSource: 'voice' }, acceptQueue: true };
}

export async function runTurn(input: RunTurnParams): Promise<TurnResult> {
  const params = withVoiceQueue(input);
  const turnId = params.turnId ?? params.voice?.turnId;
  const sessionKey = `${params.uid}/${params.sessionId}`;
  if (!turnId) {
    supersedeOrphans(sessionKey);
    return executeTurn(params, undefined, undefined);
  }
  const key = runKey(params.uid, params.sessionId, turnId);
  const known = findRun(key);
  if (known && !known.overflow) {
    const startedAt = params.startedAt ?? Date.now();
    await replayRun(known, params.sink, params.signal);
    return { spokenText: '', session: null, metrics: { path: 'guard', turnId, totalMs: Date.now() - startedAt } };
  }
  // Known but not replayable (buffer overflowed): the session's turn list answers it — no new run.
  if (known) return executeTurn(params, turnId, undefined);
  supersedeOrphans(sessionKey, key);
  const run = startRun(key, sessionKey);
  joinRun(run, params.sink, params.signal);
  try {
    return await executeTurn({ ...params, sink: runSink(run), signal: run.controller.signal }, turnId, run);
  } finally {
    run.done = true;
    run.finish();
  }
}
