/**
 * The ONE view-model reducer shared by text mode (useAgentTurn → ChatInterface)
 * and voice mode (VoiceMode), plus pure helpers around sends and the live voice
 * transcript. No Firebase, no DOM: scripts/test-brain.mjs and
 * scripts/test-voice.mjs import this directly.
 */
import type { EmailDraft } from '@/types';
import type {
  ActionKind,
  AgentMode,
  MailResults,
  PageView,
  PendingActionView,
  WebSource,
  AgentSession,
  BatchPreviewItem,
  CardActionKind,
  InboxBrief,
  ItemHeader,
  LedgerEntry,
  PendingSend,
  SessionFocus,
  SpeakRef,
  SpokenSummary,
  UIEvent,
  UndoableActionKind,
  VoiceStyle,
  WaitingOnItem,
} from '@/lib/agent/types';
import { UNSUBSCRIBE_UNDO_WINDOW_MS } from '@/lib/agent/types';
import type { ReadPlace, ReadPlan } from '@/lib/agent/read-plan';
import { RECEIPT_MS, type CardAction, type ServerTurnMetrics } from '@/lib/voice/contract';
import { applyLane, laneSpokenLine, laneUserDropped, laneUserStarted, type LaneItem } from './lane';

export type CommitStatus = 'sent' | 'already_gone' | 'none' | 'not_due' | 'in_progress' | 'retrying' | 'failed';

/**
 * The commit endpoint answered 'none' (no pendingSend on the server): decide
 * from the live session what happened. drafts.send deletes the session draft
 * with the pendingSend, so a surviving draft for the same Gmail draft id means
 * the send was cancelled elsewhere; no draft means it went out.
 */
export function resolveCommitFromSession(session: Pick<AgentSession, 'draft'> | null, pending: Pick<PendingSend, 'draftId'>): 'sent' | 'cancelled' | 'unknown' {
  if (!session) return 'unknown';
  const draft = session.draft;
  if (!draft) return 'sent';
  if (!draft.gmailDraftId || draft.gmailDraftId === pending.draftId) return 'cancelled';
  return 'sent';
}

// ---------------------------------------------------------------------------
// View-model reducer (shared by text and voice)
// ---------------------------------------------------------------------------

export type TranscriptItem =
  /** `interim`: voice — the words are still streaming in (dim); the same item turns final in place. */
  | { kind: 'user'; id: string; text: string; at: number; interim?: boolean }
  | { kind: 'assistant'; id: string; text: string; at: number; streaming: boolean }
  /** Voice: verbatim read-aloud of an email / draft (`speak` events), one paragraph per part. */
  | { kind: 'reading'; id: string; source: 'email' | 'draft'; label?: string; ref?: SpeakRef; parts: string[]; total?: number; /** ref.part of parts[0]: > 0 for a "keep reading" batch. */ firstPart?: number; at: number }
  /**
   * `cancelled`: the turn was interrupted before the tool reported back (it may still have finished), or the
   * call never ran (`skipped`). `callId` matches the run's later events (docs/VOICE-TOOLS.md §13.16);
   * `trace`: the run in human words (T8).
   */
  | { kind: 'tool'; id: string; name: string; label: string; status: 'running' | 'done' | 'failed' | 'cancelled'; summary?: string; at: number; callId?: string; action?: string; readOnly?: boolean; spokenLabel?: string; skipped?: boolean; trace?: string }
  | { kind: 'action'; id: string; action: UndoableActionKind | 'unsubscribe'; label: string; threadIds: string[]; undoUntil?: number; undone?: boolean; at: number }
  | { kind: 'summary'; id: string; text: string; sourceMessageIds: string[]; threadId: string; at: number }
  | { kind: 'sent'; id: string; to: string[]; at: number }
  | { kind: 'notice'; id: string; text: string; level: 'info' | 'error'; at: number }
  | { kind: 'context'; id: string; text: string; at: number }
  // Inbox-level intelligence cards, kept in transcript order (docs/UX-INTENT.md "Open app, no thread" / "Waiting-on").
  | { kind: 'brief'; id: string; brief: InboxBrief; at: number }
  | { kind: 'waiting_on'; id: string; items: WaitingOnItem[]; at: number };

export type NavigateTarget = Extract<UIEvent, { type: 'navigate' }>['target'];

/** Which transcript text the latest `assistant_text` / `speak` event wrote to (the speech queue keys on it). */
export interface CaptionRef {
  itemId: string;
  /** Paragraph index inside a `reading` item. */
  part?: number;
  key: string;
}

export function captionKey(itemId: string, part?: number): string {
  return part === undefined ? itemId : `${itemId}#${part}`;
}

export interface AgentViewState {
  /** Voice shows read-aloud blocks; text mode ignores `speak {email|draft}`. */
  mode: AgentMode;
  transcript: TranscriptItem[];
  draft: EmailDraft | null;
  draftCleared: Extract<UIEvent, { type: 'draft_cleared' }>['reason'] | null;
  pendingSend: PendingSend | null;
  /** What the agent is doing right now ("Searching emails…"); null when idle. */
  status: string | null;
  busy: boolean;
  lastAction: { label: string; threadIds: string[]; undoUntil: number } | null;
  lastActionUndoUntil: number | null;
  brief: InboxBrief | null;
  batchPreview: { batchId: string; action: UndoableActionKind | 'unsubscribe'; items: BatchPreviewItem[] } | null;
  navigateRequest: { seq: number; target: NavigateTarget } | null;
  focus: SessionFocus | null;
  ledger: LedgerEntry[];
  /** Id of the assistant item currently receiving streamed text. */
  streamingId: string | null;
  /** Set by `assistant_text` and `speak`: the caption the event just wrote to. */
  lastCaption: CaptionRef | null;
  /** Voice: id of the user item that is still receiving interim text. */
  liveUserId: string | null;
  /** Server timings of the last turn (`turn_metrics`). */
  lastMetrics: ServerTurnMetrics | null;
  /** Voice: the item-centric view (cards by email, outcome slot, Done list). Text mode leaves it empty. */
  voice: VoiceItems;
  counter: number;
}

export function initialAgentView(mode: AgentMode = 'text'): AgentViewState {
  return {
    mode,
    transcript: [],
    draft: null,
    draftCleared: null,
    pendingSend: null,
    status: null,
    busy: false,
    lastAction: null,
    lastActionUndoUntil: null,
    brief: null,
    batchPreview: null,
    navigateRequest: null,
    focus: null,
    ledger: [],
    streamingId: null,
    lastCaption: null,
    liveUserId: null,
    lastMetrics: null,
    voice: initialVoiceItems(),
    counter: 0,
  };
}

function nextId(state: AgentViewState, prefix: string): [string, AgentViewState] {
  const counter = state.counter + 1;
  return [`${prefix}-${Date.now().toString(36)}-${counter}`, { ...state, counter }];
}

function push(state: AgentViewState, item: TranscriptItem): AgentViewState {
  return { ...state, transcript: [...state.transcript, item] };
}

function replaceItem(state: AgentViewState, id: string, update: (item: TranscriptItem) => TranscriptItem): AgentViewState {
  return { ...state, transcript: state.transcript.map((it) => (it.id === id ? update(it) : it)) };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewTranscriptItem = DistributiveOmit<TranscriptItem, 'id' | 'at'> & { at?: number };

/** Client-added items (user speech, "Now viewing" dividers). */
export function addTranscriptItem(state: AgentViewState, item: NewTranscriptItem): AgentViewState {
  const [id, next] = nextId(state, item.kind);
  return push(next, { ...item, id, at: item.at ?? Date.now() } as TranscriptItem);
}

function applyAssistantText(state: AgentViewState, text: string, final: boolean): AgentViewState {
  const now = Date.now();
  if (state.streamingId) {
    const id = state.streamingId;
    const updated = replaceItem(state, id, (it) =>
      it.kind === 'assistant' ? { ...it, text: final ? text : it.text + text, streaming: !final } : it,
    );
    return { ...updated, streamingId: final ? null : id, busy: true, lastCaption: { itemId: id, key: captionKey(id) } };
  }
  const [id, next] = nextId(state, 'assistant');
  return {
    ...push(next, { kind: 'assistant', id, text, at: now, streaming: !final }),
    streamingId: final ? null : id,
    busy: true,
    lastCaption: { itemId: id, key: captionKey(id) },
  };
}

function sameReadingTarget(a: SpeakRef | undefined, b: SpeakRef | undefined): boolean {
  return (a?.threadId ?? '') === (b?.threadId ?? '') && (a?.messageId ?? '') === (b?.messageId ?? '');
}

/**
 * `speak`: text the model did not generate. `intro`/`canned` are the agent's own
 * caption (both modes). `email`/`draft` are verbatim paragraphs: voice collects
 * them into one "Reading" block per message; text mode shows the mail itself.
 */
function applySpeak(state: AgentViewState, event: Extract<UIEvent, { type: 'speak' }>): AgentViewState {
  // An ack of '' is sound only (its earcon): nothing to caption. Where the words go on screen is
  // decided by the item-centric layer (applyVoiceItems, §8.4); the transcript keeps them all (History).
  if (event.kind === 'ack' && !event.text.trim()) return state;
  if (event.kind === 'intro' || event.kind === 'canned' || event.kind === 'ack') {
    const [id, next] = nextId(finishStreaming(state), 'assistant');
    return {
      ...push(next, { kind: 'assistant', id, text: event.text, at: Date.now(), streaming: false }),
      busy: true,
      lastCaption: { itemId: id, key: captionKey(id) },
    };
  }
  if (state.mode !== 'voice') return state;
  const closed = finishStreaming(state);
  const last = closed.transcript[closed.transcript.length - 1];
  if (last?.kind === 'reading' && last.source === event.kind && sameReadingTarget(last.ref, event.ref)) {
    const part = last.parts.length;
    const updated = replaceItem(closed, last.id, (it) => (it.kind === 'reading' ? { ...it, parts: [...it.parts, event.text], total: event.ref?.parts ?? it.total } : it));
    return { ...updated, busy: true, lastCaption: { itemId: last.id, part, key: captionKey(last.id, part) } };
  }
  const [id, next] = nextId(closed, 'reading');
  return {
    ...push(next, { kind: 'reading', id, source: event.kind, label: event.label, ref: event.ref, parts: [event.text], total: event.ref?.parts, firstPart: event.ref?.part ?? 0, at: Date.now() }),
    busy: true,
    lastCaption: { itemId: id, part: 0, key: captionKey(id, 0) },
  };
}

function finishStreaming(state: AgentViewState): AgentViewState {
  if (!state.streamingId) return state;
  const id = state.streamingId;
  return { ...replaceItem(state, id, (it) => (it.kind === 'assistant' ? { ...it, streaming: false } : it)), streamingId: null };
}

type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

/** The tool item of a run: by callId when the server gives one (§13.16), else the latest running one of that name. */
function toolItemOf(state: AgentViewState, event: { name?: string; callId?: string }): ToolItem | undefined {
  const tools = state.transcript.filter((it): it is ToolItem => it.kind === 'tool');
  if (event.callId) return [...tools].reverse().find((it) => it.callId === event.callId);
  return [...tools].reverse().find((it) => it.name === event.name && it.status === 'running');
}

/** A tool_finished that arrives for a run the client already let go (the turn was aborted, §14.11): ignored whole. */
export function isLateToolFinish(state: AgentViewState, event: UIEvent): boolean {
  if (event.type !== 'tool_finished' || !event.callId) return false;
  const item = toolItemOf(state, event);
  return !!item && item.status === 'cancelled';
}

/** What the status line says while tools run: the latest running tool's label. */
function runningStatus(state: AgentViewState): string | null {
  const running = [...state.transcript].reverse().find((it): it is ToolItem => it.kind === 'tool' && it.status === 'running');
  return running?.label ?? null;
}

function applyToolFinished(state: AgentViewState, event: Extract<UIEvent, { type: 'tool_finished' }>): AgentViewState {
  const running = toolItemOf(state, event);
  if (!running || running.status !== 'running') return { ...state, status: runningStatus(state) };
  const next = replaceItem(state, running.id, (it) =>
    it.kind === 'tool'
      ? {
          ...it,
          status: event.skipped ? 'cancelled' : event.ok ? 'done' : 'failed',
          summary: event.summary,
          label: event.label || it.label,
          ...(event.skipped ? { skipped: true } : {}),
          ...(event.trace ? { trace: event.trace } : {}),
        }
      : it,
  );
  return { ...next, status: runningStatus(next) };
}

function markSendCommitted(state: AgentViewState, to: string[]): AgentViewState {
  const [id, next] = nextId(state, 'sent');
  return { ...push(next, { kind: 'sent', id, to, at: Date.now() }), pendingSend: null, draft: null, draftCleared: 'sent' };
}

/** THE reducer: one UIEvent → next view state. Pure. */
export function applyUIEvent(state: AgentViewState, event: UIEvent): AgentViewState {
  // A run the client let go (aborted turn) never reports back (§14.11).
  if (isLateToolFinish(state, event)) return state;
  const next = applyBaseEvent(state, event);
  return next.mode === 'voice' ? applyVoiceItems(state, next, event) : next;
}

function applyBaseEvent(state: AgentViewState, event: UIEvent): AgentViewState {
  switch (event.type) {
    case 'status':
      return { ...state, status: event.text, busy: true };
    case 'tool_started': {
      // One item per run: a repeated tool_started for a known callId only refreshes its label.
      const known = event.callId ? toolItemOf(state, event) : undefined;
      if (known) return { ...replaceItem(state, known.id, (it) => (it.kind === 'tool' ? { ...it, label: event.label || it.label } : it)), status: event.label || state.status, busy: true };
      const finished = finishStreaming(state);
      const [id, next] = nextId(finished, 'tool');
      const item: TranscriptItem = {
        kind: 'tool',
        id,
        name: event.name,
        label: event.label,
        status: 'running',
        at: Date.now(),
        ...(event.callId ? { callId: event.callId } : {}),
        ...(event.action ? { action: event.action } : {}),
        ...(event.readOnly ? { readOnly: true } : {}),
        ...(event.spokenLabel ? { spokenLabel: event.spokenLabel } : {}),
      };
      return { ...push(next, item), status: event.label, busy: true };
    }
    case 'tool_status': {
      // A refinement of a running tool's label from its arguments (§14.12).
      const item = toolItemOf(state, event);
      if (!item || item.status !== 'running') return state;
      const next = replaceItem(state, item.id, (it) => (it.kind === 'tool' ? { ...it, label: event.label } : it));
      return { ...next, status: runningStatus(next) };
    }
    case 'tool_finished':
      return applyToolFinished(state, event);
    case 'assistant_text':
      return applyAssistantText(state, event.text, event.final);
    case 'draft':
      return { ...state, draft: event.draft, draftCleared: null };
    case 'draft_cleared':
      return { ...state, draft: null, draftCleared: event.reason };
    case 'send_pending':
      return { ...state, pendingSend: event.pending, draft: null, draftCleared: null };
    case 'send_committed':
      return markSendCommitted(state, event.to);
    case 'send_cancelled':
      return { ...state, pendingSend: null };
    case 'action': {
      const [id, next] = nextId(state, 'action');
      const item: TranscriptItem = { kind: 'action', id, action: event.action, label: event.label, threadIds: event.threadIds, undoUntil: event.undoUntil, at: Date.now() };
      return {
        ...push(next, item),
        lastAction: event.undoUntil ? { label: event.label, threadIds: event.threadIds, undoUntil: event.undoUntil } : null,
        lastActionUndoUntil: event.undoUntil ?? null,
      };
    }
    case 'undone': {
      const withMark = {
        ...state,
        transcript: state.transcript.map((it) => (it.kind === 'action' && it.label === event.label ? { ...it, undone: true } : it)),
      };
      return addTranscriptItem({ ...withMark, lastAction: null, lastActionUndoUntil: null }, { kind: 'notice', text: `Undone: ${event.label}`, level: 'info' });
    }
    case 'navigate':
      return { ...state, navigateRequest: { seq: state.counter + 1, target: event.target }, counter: state.counter + 1 };
    case 'focus':
      return { ...state, focus: event.focus };
    case 'summary': {
      const [id, next] = nextId(state, 'summary');
      return push(next, { kind: 'summary', id, text: event.text, sourceMessageIds: event.sourceMessageIds, threadId: event.threadId, at: Date.now() });
    }
    case 'brief':
      return addTranscriptItem({ ...state, brief: event.brief }, { kind: 'brief', brief: event.brief });
    case 'batch_preview':
      return { ...state, batchPreview: { batchId: event.batchId, action: event.action, items: event.items } };
    case 'batch_done':
      // The `action` event that follows (confirm_batch) adds the marker + undo banner; here just drop the preview.
      return { ...state, batchPreview: null, lastActionUndoUntil: event.undoUntil ?? null };
    case 'batch_cancelled':
      return { ...state, batchPreview: null };
    case 'waiting_on':
      return addTranscriptItem(state, { kind: 'waiting_on', items: event.items });
    case 'ledger':
      return { ...state, ledger: event.entries };
    case 'notice':
      return addTranscriptItem(state, { kind: 'notice', text: event.text, level: 'info' });
    case 'error':
      return addTranscriptItem({ ...state, status: null }, { kind: 'notice', text: event.text, level: 'error' });
    case 'speak':
      return applySpeak(state, event);
    case 'turn_metrics':
      return { ...state, lastMetrics: event.metrics };
    case 'turn_done': {
      // A run that never reported (its turn was aborted on the server, §14.11) is over with the turn.
      const finished = finishStreaming(state);
      const open = finished.transcript.some((it) => it.kind === 'tool' && it.status === 'running');
      const transcript = open ? finished.transcript.map((it) => (it.kind === 'tool' && it.status === 'running' ? { ...it, status: 'cancelled' as const } : it)) : finished.transcript;
      return { ...finished, transcript, status: null, busy: false };
    }
    default:
      return state;
  }
}

export function applyUIEvents(state: AgentViewState, events: UIEvent[]): AgentViewState {
  return events.reduce(applyUIEvent, state);
}

// ---------------------------------------------------------------------------
// Voice: the live user bubble and interrupted turns (client-side, no UIEvent)
// ---------------------------------------------------------------------------

/**
 * A line the CLIENT speaks in the conversation (VOICE-UX-V2 §5, §10.11: everything spoken is on
 * screen) — "Back to the email —" before a read goes on after an answer: an AI status line in the
 * lane whose caption key is the audio's own key, so it is tinted while heard.
 */
export function addSpokenLine(state: AgentViewState, key: string, text: string, threadId: string | null): AgentViewState {
  if (state.mode !== 'voice' || state.transcript.some((it) => it.id === key)) return state;
  const next = { ...state, transcript: [...state.transcript, { kind: 'assistant' as const, id: key, text, at: Date.now(), streaming: false }] };
  return { ...next, voice: laneSpokenLine(next.voice, key, threadId, Date.now()) };
}

/** Interim speech: create the live user item, or update its text in place. */
export function setLiveUser(state: AgentViewState, text: string): AgentViewState {
  if (state.liveUserId) {
    const id = state.liveUserId;
    return replaceItem(state, id, (it) => (it.kind === 'user' ? { ...it, text } : it));
  }
  const [id, next] = nextId(state, 'user');
  const started = { ...push(next, { kind: 'user', id, text, at: Date.now(), interim: true }), liveUserId: id };
  // Your live words are in the lane, where the reply will appear (VOICE-UX-V2 P3).
  return started.mode === 'voice' ? { ...started, voice: laneUserStarted(started.voice, id, null, Date.now()) } : started;
}

/**
 * The utterance is final: the same item turns solid with exactly `text` (what is sent to the brain).
 * `threadId`: the email whose card was on screen when the user started speaking — the answer's
 * note goes there, with these words as its request line (VOICE-UX §7.8, §16.6b).
 */
export function commitLiveUser(state: AgentViewState, text: string, threadId?: string | null): AgentViewState {
  const withRequest =
    state.mode === 'voice'
      ? { ...state, voice: { ...closeSheet(state.voice), request: { text, threadId: threadId ?? state.voice.focusThreadId }, turn: { acted: [], failed: false, refocused: false } } }
      : state;
  if (!withRequest.liveUserId) {
    const added = addTranscriptItem(withRequest, { kind: 'user', text });
    const item = added.transcript[added.transcript.length - 1];
    return added.mode === 'voice' ? { ...added, voice: laneUserStarted(added.voice, item.id, threadId, Date.now()) } : added;
  }
  const id = withRequest.liveUserId;
  const updated = replaceItem(withRequest, id, (it) => (it.kind === 'user' ? { kind: 'user', id: it.id, text, at: it.at } : it));
  return { ...updated, liveUserId: null };
}

/** Nothing usable was heard (echo, noise): the live item disappears. */
export function dropLiveUser(state: AgentViewState): AgentViewState {
  if (!state.liveUserId) return state;
  const id = state.liveUserId;
  return { ...state, transcript: state.transcript.filter((it) => it.id !== id), liveUserId: null, voice: laneUserDropped(state.voice, id) };
}

/** The turn was interrupted: nothing is streaming any more and tools that never reported are marked. */
export function settleInterruptedTurn(state: AgentViewState): AgentViewState {
  const finished = finishStreaming(state);
  return {
    ...finished,
    voice: { ...finished.voice, turn: { acted: [], failed: false, refocused: false } },
    status: null,
    busy: false,
    transcript: finished.transcript.map((it) => (it.kind === 'tool' && it.status === 'running' ? { ...it, status: 'cancelled' as const } : it)),
  };
}

/** Clears a consumed navigate request. */
export function consumeNavigate(state: AgentViewState): AgentViewState {
  return state.navigateRequest ? { ...state, navigateRequest: null } : state;
}

// ---------------------------------------------------------------------------
// Voice: the item-centric view (docs/VOICE-UX.md §2, §4, §7, §8.4, §11)
//
// One card per email, keyed by threadId; everything the agent says about an
// email lands IN its card (gist, notes, draft, read-aloud) or, when it is only
// a confirmation, in the dock as an ephemeral line. The outcome slot shows one
// thing by priority (failure > pending send > receipt / saved preference);
// failures persist across navigation. Pure: the receipt timer is the screen's
// (RECEIPT_MS, `outcomeSlot(state, now)`).
// ---------------------------------------------------------------------------

/** Card key of the inbox (nothing open). */
export const INBOX_CARD = '__inbox__';
/** "★ Starred" under the header this long, then it becomes the badge (§4.7). */
export const FLASH_MS = 1000;
/** A receipt is at full salience this long, then 70 % (L9). */
export const RECEIPT_FULL_MS = 1000;
/** A non-action error is the dock's caption this long (M7); action failures stay in the outcome slot. */
export const DOCK_ALERT_MS = 6000;
/** The latest message is longer than this: the card has a gist line and the intro speaks it (§4.2). */
export const GIST_MIN_WORDS = 60;
const MAX_DONE = 50;
const MAX_TRACES = 60;
const MAX_ROUTES = 200;

export type VoiceActionKind = UndoableActionKind | 'unsubscribe';

export interface VoiceNote {
  id: string;
  /** Caption key of the answer: its words are revealed at speech pace. */
  key: string;
  /** The user's words that asked for it ("You · who is Dana?"). */
  request?: string;
  text: string;
  /** Characters of the caption before this note's text (a model intro whose first sentence is the gist). */
  from?: number;
  /** A web answer about this email: its sources row (docs/VOICE-TOOLS.md §4.3). */
  webId?: string;
  /** Mail hits shown beside a read (§14.3): chips that open them, and the total. */
  hits?: { resultsId: string; refs: string[]; total: number };
  at: number;
}

/** The answer sheet (docs/VOICE-TOOLS.md §13.7): an unrelated web answer over the card body. */
export interface VoiceSheet {
  webId: string;
  /** Caption key of the answer (revealed as spoken). */
  key: string;
  request?: string;
  text: string;
  at: number;
}

/** A delayed action pinned in the outcome slot (§13.2, §14.9): "Unsubscribing from Klarna · Undo". */
export interface VoicePending extends PendingActionView {
  at: number;
  /** When the server created it (server clock): its first commitAt − the undo window; kept when commitAt moves. */
  createdAt: number;
  /** The offer made with it ("Also archive 2"): the row carries it instead of the action bar. */
  offerId?: string;
}

/** The offer primary (§13.4): what a tap (or a bare "yes") runs. */
export interface VoiceOffer {
  id: string;
  label: string;
  cardAction: CardAction;
  at: number;
}

/** Card refs that are not emails: the results card and the page card (VoiceItems.focusCard). */
export const RESULTS_REF = 'results:';
export const PAGE_REF = 'page:';
export function isEmailRef(ref: string | null | undefined): ref is string {
  return !!ref && !ref.startsWith(RESULTS_REF) && !ref.startsWith(PAGE_REF);
}

export interface VoiceGist {
  text: string;
  /** Caption key it is spoken under (T1 while spoken); absent = from the header, not spoken yet. */
  key?: string;
  /** Characters of the caption before the gist ("From Maya Chen — "). */
  from?: number;
}

export interface VoiceReading {
  plan: ReadPlan;
  startAt: ReadPlace;
  reason: 'tool' | 'resume' | 'intro';
  /** 'intro': "From Maya —", spoken first as part of the read. */
  lead?: string;
  /** Bumped by every `reading` event (a resume of the same plan is a new start). */
  seq: number;
  at: number;
}

export interface VoiceCard {
  threadId: string;
  header: ItemHeader | null;
  gist: VoiceGist | null;
  /** Caption key of the last intro (a short email's body is read under it, §4.2). */
  introKey?: string;
  /** Characters of that intro before the body ("From Parth Nikumbh — "). */
  introPrefix?: number;
  notes: VoiceNote[];
  /** Left the inbox in this session (shown again: "Archived · Move to inbox"). */
  handled?: { action: VoiceActionKind; at: number };
  /** Inline state under the header for FLASH_MS ("★ Starred"). */
  flash?: { text: string; at: number };
  reading?: VoiceReading;
  /** A reply to it was sent in this session (VOICE-UX-V2 §3: the email comes back with a "Replied" mark). */
  replied?: number;
  /**
   * The AI summary as spoken by the last intro (`speak.summary`, VOICE-UX-V2 §12.7.1): its
   * sentences, pointers and each sentence's range in the intro's words (caption `introKey`).
   */
  spoken?: SpokenSummary;
}

export interface VoiceFailure {
  id: string;
  threadId?: string;
  /** "Couldn't archive" */
  what: string;
  /** 'send': a send that failed or could not be confirmed — stays until dismissed (✕), whatever else happens. */
  kind?: 'action' | 'send';
  /** The run that failed ("mail_act:archive"): an ok run of the same tool on the same email ends it. */
  tool?: string;
  who?: string;
  /** The card action that repeats it (Retry; once automatically after 3 s). */
  retry?: CardAction;
  /** Failures in a row of this action on this email. */
  attempts: number;
  at: number;
}

export interface VoiceReceipt {
  id: string;
  kind: 'action' | 'undone' | 'sent' | 'preference';
  action?: VoiceActionKind;
  /** "Archived" · "Snoozed till Mon 8 AM" · "Back in inbox" · "Sent" · "Saved" */
  what: string;
  /** "Parth Nikumbh" · "to Parth" · "no titles in confirmations" */
  who?: string;
  threadIds: string[];
  /** Undo-stack entry (receipt's Undo → card_action {kind:'undo', undoId}). */
  undo?: { id: string; expiresAt: number };
  at: number;
}

export interface VoiceTrace {
  id: string;
  text: string;
  /** The run failed or was cancelled: the line is muted further. */
  ok: boolean;
  at: number;
}

export interface VoiceDoneEntry {
  id: string;
  threadId: string;
  action: VoiceActionKind | 'sent';
  what: string;
  who?: string;
  subject?: string;
  undo?: { id: string; expiresAt: number };
  undone: boolean;
  at: number;
}

export type VoiceRoute = 'ephemeral' | 'note' | 'gist' | 'silent' | 'sheet';

export interface VoiceItems {
  cards: Record<string, VoiceCard>;
  /** The app's focus (the server's): updates at once. The DISPLAYED card is the choreographer's (§2). */
  focusThreadId: string | null;
  /** Persist until retried, dismissed, replaced or the email is handled (L7). */
  failures: VoiceFailure[];
  /** The latest receipt / sent / saved preference (shown RECEIPT_MS). */
  receipt: VoiceReceipt | null;
  /** This session's handled emails, newest last (Done list: Undo / Reopen). */
  done: VoiceDoneEntry[];
  /** The dock's ephemeral agent line: ack, canned, words of a turn that acted (§8.4). */
  ephemeral: { key: string; text: string; at: number } | null;
  /** The user's final words, waiting to become the request line of the answer's note. */
  request: { text: string; threadId: string | null } | null;
  /** Caption key → where its words went. */
  routes: Record<string, VoiceRoute>;
  /** The turn in progress: emails acted on, a tool failed, an undo brought the email just left back, the focus moved, a results set came. */
  turn: { acted: string[]; failed: boolean; refocused: boolean; moved?: boolean; results?: string; /** Emails other than the focus whose content the brain read in this turn (mail source chips, VOICE-UX-V2 §11.3). */ read?: string[] };
  /** An error that is not an action's (the turn failed, a request was refused): the dock's caption for DOCK_ALERT_MS. */
  alert: { id: string; text: string; at: number } | null;
  /** One line for the status line (provider fallback, auto-pause …). */
  notice: { text: string; at: number } | null;
  /** T8: every tool run in human words, newest last (the Done list shows them between the handled emails). */
  traces: VoiceTrace[];
  /**
   * The card the app's focus shows (the choreographer's target): an email's threadId, the results
   * card `results:<id>`, the page card `page:<ref>`, or null (the inbox). `focusThreadId` stays the email.
   */
  focusCard: string | null;
  /** The standing offer (offer event; null when withdrawn). */
  offer: VoiceOffer | null;
  /** Pending unsubscribes (pinned rows), newest last. */
  pending: VoicePending[];
  /** Mail results sets by id (the newest few); `closed` once results_closed came. */
  results: Record<string, MailResults & { closed?: boolean }>;
  /** Web result sets by id. */
  web: Record<string, { id: string; query: string; aboutThreadId: string | null; results: WebSource[]; at: number }>;
  /** The most recently shown list (ordinals and Open mean it, §14.4). */
  lastList: { kind: 'mail' | 'web'; id: string } | null;
  /** Web pages by ref (the page card). */
  pages: Record<string, PageView>;
  lastPageRef: string | null;
  /** The answer sheet, while open. */
  sheet: VoiceSheet | null;
  /** When (client clock) the pending send in force was armed: "newest pending first" compares it with pending items' `at` (§14.1). */
  sendAt: number | null;
  /** Caption keys of lines about one results row ({resultsId, row}): the T1 bar follows them as they are heard (C0.1). */
  rowLines: Record<string, { resultsId: string; row: string }>;
  /** The style saved last (preference_saved). */
  style: VoiceStyle | null;
  readingSeq: number;
  seq: number;
  /** The conversation lane (VOICE-UX-V2 §4): every line said or done, in time order, grouped by subject (lane.ts). */
  lane: LaneItem[];
  /** Turns seen by the lane (bumped at turn_done): a line's `turn`. */
  laneTurn: number;
  /**
   * The draft being sent (VOICE-UX-V2 §10.4 / M6): the base reducer lets the draft go at send_pending; the
   * draft document stays on screen, dimmed, with "Sending to Maya · Undo" until the send commits or is undone.
   */
  sending: { draft: EmailDraft; pending: PendingSend } | null;
  /**
   * "Where does it say that?" (VOICE-UX-V2 §12.7.1): the passage to show — from the server's
   * `passage` event or a tap on a summary sentence; `seq` changes with every request.
   */
  passage: VoicePassage | null;
}

/** A passage of an email to show and mark (white 14 %): `quote` is an exact substring of the message's reader text. */
export interface VoicePassage {
  threadId: string;
  messageId?: string;
  quote: string;
  sentence?: number;
  seq: number;
  at: number;
}

export function initialVoiceItems(): VoiceItems {
  return { cards: {}, focusThreadId: null, failures: [], receipt: null, done: [], ephemeral: null, request: null, routes: {}, turn: { acted: [], failed: false, refocused: false }, alert: null, notice: null, traces: [], focusCard: null, offer: null, pending: [], results: {}, web: {}, lastList: null, pages: {}, lastPageRef: null, sheet: null, sendAt: null, rowLines: {}, style: null, readingSeq: 0, seq: 0, lane: [], laneTurn: 0, sending: null, passage: null };
}

/** "Parth Nikumbh" (or the address). */
export function whoOf(header: Pick<ItemHeader, 'from'> | null | undefined): string | undefined {
  if (!header) return undefined;
  return header.from.name?.trim() || header.from.email || undefined;
}

/**
 * Length of an intro's "From <who> — " / "Next, from <who> — " prefix (0 when
 * there is none): the rest is the gist, or for a short email its body verbatim.
 */
export function introPrefixLength(text: string): number {
  const m = /^\s*(?:next,?\s+)?from\s+[^—–:]{1,80}?\s*(?:—|–|:)\s*/i.exec(text);
  return m ? m[0].length : 0;
}

/** End (exclusive) of the first sentence of `text` from `from`. */
export function firstSentenceEnd(text: string, from = 0): number {
  const m = /[.!?…](?=["'”’)\]]*(\s|$))/.exec(text.slice(from));
  return m ? from + m.index + 1 : text.length;
}

const ACTION_VERB: Record<VoiceActionKind, string> = {
  archive: 'Archived',
  move_to_inbox: 'Moved to inbox',
  star: 'Starred',
  unstar: 'Unstarred',
  snooze: 'Snoozed',
  unsnooze: 'Unsnoozed',
  batch: 'Done',
  unsubscribe: 'Unsubscribed',
  label: 'Filed',
  unlabel: 'Label removed',
  follow_up: 'Reminder set',
  mark_read: 'Marked read',
  mark_unread: 'Marked unread',
};

/** The emails that leave the inbox (Done list, "Archived · Move to inbox"). */
const LEAVES: ReadonlySet<VoiceActionKind> = new Set(['archive', 'snooze', 'batch', 'unsubscribe']);

/** "…until Mon, Nov 30, 8:00 AM" → "till Mon 8 AM". */
export function snoozeWhen(label: string): string | undefined {
  const m = /\buntil\s+(.+)$/i.exec(label);
  if (!m) return undefined;
  const raw = m[1].trim();
  const day = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*/i.exec(raw)?.[1];
  const time = /(\d{1,2})(?::(\d{2}))?\s*([AP]M)/i.exec(raw);
  if (!time) return `till ${raw}`;
  const clock = `${time[1]}${time[2] && time[2] !== '00' ? `:${time[2]}` : ''} ${time[3].toUpperCase()}`;
  return `till ${day ? `${day} ` : ''}${clock}`;
}

/** "Archived 'Subject' from Parth Nikumbh until …" → "Parth Nikumbh". */
function whoFromLabel(label: string): string | undefined {
  const m = /\bfrom\s+(.+?)(?:\s+until\b.*)?$/i.exec(label);
  return m ? m[1].trim() : undefined;
}

/** The tools whose failure is shown in the outcome slot (exact names: `start_triage` is not a star). */
const TOOL_VERB: Readonly<Record<string, string>> = {
  archive_email: 'archive',
  star_email: 'star',
  unstar_email: 'unstar',
  move_to_inbox: 'move to inbox',
  snooze_email: 'snooze',
  unsnooze_email: 'unsnooze',
  undo_last_action: 'undo',
  send_email: 'send',
  discard_draft: 'discard the draft',
};
const KIND_VERB: Readonly<Partial<Record<CardActionKind, string>>> = {
  archive: 'archive',
  star: 'star',
  unstar: 'unstar',
  move_to_inbox: 'move to inbox',
  snooze: 'snooze',
  undo: 'undo',
  send: 'send',
  discard_draft: 'discard the draft',
};

/** "Couldn't archive" for a failed card-able tool (or the card action that repeats it); null for any other tool. */
export function failureWhat(toolName: string, retry?: CardAction): string | null {
  const verb = (retry ? KIND_VERB[retry.kind] : undefined) ?? (Object.prototype.hasOwnProperty.call(TOOL_VERB, toolName) ? TOOL_VERB[toolName] : undefined);
  if (verb) return `Couldn't ${verb}`;
  return retry ? `Couldn't ${retry.kind.replace(/_/g, ' ')}` : null;
}

/** A run's key for failures: "mail_act:archive", "archive_email". */
function toolKey(name: string, action?: string): string {
  return action ? `${name}:${action}` : name;
}

/** The client's words for a send it could not confirm (useAgentTurn); the outcome slot keeps it until dismissed. */
export function sendUncertainNotice(to: string[]): string {
  return `Couldn't confirm whether the email to ${to.join(', ')} went out — check Sent in Gmail.`;
}
/** The client's words for a send Gmail refused (useAgentTurn); an action failure, kept like one. */
export function sendFailedError(to: string[]): string {
  return `Couldn't send to ${to.join(', ')} — it is still saved as a draft.`;
}
const SEND_UNCERTAIN_RE = /^Couldn't confirm whether the email to (.+?) went out\b/;
const SEND_FAILED_RE = /^Couldn't send to (.+?) — it is still saved as a draft/;

/** "to Parth" for addresses, with the names the cards know. */
function recipients(v: VoiceItems, to: string[]): string {
  const names = Object.values(v.cards).flatMap((c) => (c.header ? [c.header.from] : []));
  return to.map((a) => names.find((n) => n.email.toLowerCase() === a.toLowerCase() && n.name)?.name ?? a.split('@')[0]).join(', ');
}

/** What an undo reversed, as the receipt says it (m1). */
const UNDONE_WHAT: Readonly<Record<ActionKind, string>> = {
  archive: 'Back in inbox',
  snooze: 'Back in inbox',
  batch: 'Back in inbox',
  unsubscribe: 'Unsubscribe stopped',
  unsnooze: 'Snoozed again',
  move_to_inbox: 'Moved back',
  star: 'Unstarred',
  unstar: 'Starred again',
  label: 'Label removed',
  unlabel: 'Label back',
  follow_up: 'Reminder removed',
  mark_read: 'Unread again',
  mark_unread: 'Read again',
};

function nextVoiceId(v: VoiceItems, prefix: string): [string, VoiceItems] {
  const seq = v.seq + 1;
  return [`${prefix}-${seq}`, { ...v, seq }];
}

function blankCard(threadId: string): VoiceCard {
  return { threadId, header: null, gist: null, notes: [] };
}

function updateCard(v: VoiceItems, threadId: string, fn: (card: VoiceCard) => VoiceCard): VoiceItems {
  const card = v.cards[threadId] ?? blankCard(threadId);
  const next = fn(card);
  return next === card ? v : { ...v, cards: { ...v.cards, [threadId]: next } };
}

function route(v: VoiceItems, key: string, where: VoiceRoute): VoiceItems {
  const routes = { ...v.routes, [key]: where };
  const keys = Object.keys(routes);
  if (keys.length > MAX_ROUTES) for (const k of keys.slice(0, keys.length - MAX_ROUTES)) delete routes[k];
  return { ...v, routes };
}

function captionText(state: AgentViewState, itemId: string): string {
  const item = state.transcript.find((it) => it.id === itemId);
  return item && (item.kind === 'assistant' || item.kind === 'summary') ? item.text : '';
}

/** Where do these words go (§8.4)? Notes for answers; the dock for confirmations; a model intro becomes the gist. */
function routeModelText(v: VoiceItems, threadId: string | null | undefined): { where: VoiceRoute; card: string } {
  const target = threadId ?? undefined;
  // An uncached intro: about the email that came into focus in this turn, which has no spoken gist yet (§7.1).
  const intro = !!target && target === v.focusThreadId && !v.cards[target]?.gist?.key && !v.turn.acted.includes(target);
  if (v.turn.acted.length) return intro ? { where: 'gist', card: target as string } : { where: 'ephemeral', card: '' };
  // "Next one" / "go back" with no action: the model's intro of the email it moved to is its gist, not a note (m3).
  if (v.turn.moved && intro) return { where: 'gist', card: target as string };
  const card = threadId === null ? INBOX_CARD : threadId ?? v.request?.threadId ?? v.focusThreadId ?? INBOX_CARD;
  return { where: 'note', card };
}

/** Puts (or refreshes) the words of caption `key` where they were routed. */
function placeModelText(v: VoiceItems, key: string, text: string, where: VoiceRoute, cardId: string, now: number, webId?: string): VoiceItems {
  if (where === 'ephemeral') return { ...v, ephemeral: { key, text, at: v.ephemeral?.key === key ? v.ephemeral.at : now } };
  if (where === 'gist') {
    const from = introPrefixLength(text);
    const end = firstSentenceEnd(text, from);
    const rest = text.slice(end).trim();
    return updateCard(v, cardId, (c) => {
      const notes = c.notes.filter((n) => n.key !== key);
      if (rest) notes.push({ id: `${key}~rest`, key, text: rest, from: text.length - rest.length, at: c.notes.find((n) => n.key === key)?.at ?? now });
      return { ...c, gist: { text: text.slice(from, end).trim(), key, from }, notes };
    });
  }
  if (where === 'note') {
    return updateCard(v, cardId, (c) => {
      const existing = c.notes.find((n) => n.key === key);
      if (existing) return { ...c, notes: c.notes.map((n) => (n.key === key ? { ...n, text } : n)) };
      return { ...c, notes: [...c.notes, { id: key, key, text, request: v.request?.text, at: now, ...(webId ? { webId } : {}) }] };
    });
  }
  return v;
}

function addDone(v: VoiceItems, entry: Omit<VoiceDoneEntry, 'id' | 'undone'>): VoiceItems {
  const [id, w] = nextVoiceId(v, 'done');
  const done = [...w.done.filter((d) => !(d.threadId === entry.threadId && !d.undone && d.action === entry.action)), { ...entry, id, undone: false }];
  return { ...w, done: done.slice(-MAX_DONE) };
}

function applyVoiceItems(prev: AgentViewState, next: AgentViewState, event: UIEvent): AgentViewState {
  const now = Date.now();
  let v = next.voice;
  const caption = next.lastCaption !== prev.lastCaption ? next.lastCaption : null;
  switch (event.type) {
    case 'item': {
      const header = event.header;
      v = updateCard(v, header.threadId, (c) => ({
        ...c,
        header,
        // The header's gist (cached intro) shows at once; a spoken intro keeps its caption key.
        gist: header.gist ? { ...(c.gist ?? {}), text: c.gist?.key ? c.gist.text : header.gist } : c.gist,
      }));
      break;
    }
    case 'focus':
    case 'navigate': {
      const card = event.type === 'focus' ? focusCardOf(v, event.focus) : event.target.kind === 'thread' ? event.target.threadId : event.target.kind === 'inbox' ? null : v.focusCard;
      const to = isEmailRef(card) ? card : null;
      if (to !== v.focusThreadId) v = { ...v, focusThreadId: to, turn: { ...v.turn, moved: true } };
      if (card !== v.focusCard) v = { ...closeSheet(v), focusCard: card, turn: { ...v.turn, moved: true } };
      break;
    }
    case 'offer':
      v = attachOffer({ ...v, offer: event.offer ? { ...event.offer, at: now } : null });
      break;
    case 'send_pending': {
      // A new send is armed now; the same send re-sent (a reminder added or removed) keeps its time.
      if (!prev.pendingSend || prev.pendingSend.draftId !== event.pending.draftId || v.sendAt === null) v = { ...v, sendAt: now };
      // The draft document stays on screen while it is being sent (the base reducer let it go).
      const draft = prev.draft ?? v.sending?.draft ?? null;
      v = { ...v, sending: draft ? { draft, pending: event.pending } : null };
      break;
    }
    case 'send_cancelled':
      v = { ...v, sendAt: null, sending: null };
      break;
    case 'pending_action': {
      const p = event.pending;
      const known = v.pending.find((x) => x.id === p.id);
      v = { ...v, pending: [...v.pending.filter((x) => x.id !== p.id), { ...p, at: known?.at ?? now, createdAt: known?.createdAt ?? p.commitAt - UNSUBSCRIBE_UNDO_WINDOW_MS, ...(known?.offerId ? { offerId: known.offerId } : {}) }], turn: { ...v.turn, acted: [...v.turn.acted, p.threadId] } };
      if (!known) {
        // The card leaves at once, like an archive (§13.2); the Done list has it while it is pending.
        v = updateCard(v, p.threadId, (c) => ({ ...c, header: c.header ? { ...c.header, inInbox: false } : c.header, handled: { action: 'unsubscribe', at: now } }));
        const card = v.cards[p.threadId];
        v = addDone(v, { threadId: p.threadId, action: 'unsubscribe', what: 'Unsubscribing', who: whoOf(card?.header) ?? p.label.replace(/^Unsubscribing from\s+/i, ''), subject: card?.header?.subject, undo: { id: p.id, expiresAt: p.commitAt }, at: now });
        v = attachOffer(v);
      }
      break;
    }
    case 'pending_committed':
    case 'pending_cancelled': {
      const gone = v.pending.find((x) => x.id === event.id);
      v = { ...v, pending: v.pending.filter((x) => x.id !== event.id) };
      if (gone?.offerId && v.offer?.id === gone.offerId && event.type === 'pending_cancelled') v = { ...v, offer: null };
      // Silent (§14.9): the Done entry just says it happened (or is undone).
      v = { ...v, done: v.done.map((d) => (d.undo?.id === event.id ? (event.type === 'pending_committed' ? { ...d, what: 'Unsubscribed', undo: undefined } : { ...d, undone: true }) : d)) };
      break;
    }
    case 'results': {
      const r = event.results;
      const ids = Object.keys(v.results).filter((id) => id !== r.id);
      const results = { ...v.results, [r.id]: r };
      for (const old of ids.slice(0, Math.max(0, ids.length - (MAX_RESULTS - 1)))) delete results[old];
      v = { ...v, results, lastList: { kind: 'mail', id: r.id }, turn: { ...v.turn, results: r.id } };
      break;
    }
    case 'results_closed':
      if (v.results[event.id]) v = { ...v, results: { ...v.results, [event.id]: { ...v.results[event.id], closed: true } } };
      break;
    case 'web_results':
      v = { ...v, web: { ...v.web, [event.id]: { id: event.id, query: event.query, aboutThreadId: event.aboutThreadId, results: event.results, at: now } }, lastList: { kind: 'web', id: event.id } };
      break;
    case 'page':
      v = { ...v, pages: { ...v.pages, [event.page.ref]: event.page }, lastPageRef: event.page.ref };
      break;
    case 'speak': {
      const key = caption?.key;
      if (!key) break;
      const threadId = event.ref?.threadId;
      if (event.ref?.row && event.ref.resultsId) {
        // A line about one row: its caption key moves the row's T1 bar while it is heard.
        const lines = { ...v.rowLines, [key]: { resultsId: event.ref.resultsId, row: event.ref.row } };
        const keys = Object.keys(lines);
        for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ROW_LINES))) delete lines[old];
        v = { ...v, rowLines: lines };
      }
      if (event.kind === 'intro' && threadId) {
        const prefix = introPrefixLength(event.text);
        v = updateCard(v, threadId, (c) => {
          const short = c.header?.wordCount !== undefined && c.header.wordCount <= GIST_MIN_WORDS;
          const gist: VoiceGist | null = short ? c.gist : { text: c.header?.gist ?? event.text.slice(prefix).trim(), key, from: prefix };
          return { ...c, introKey: key, introPrefix: event.summary?.spans[0]?.[0] ?? prefix, gist, spoken: event.summary };
        });
        v = route(v, key, 'gist');
      } else if (event.kind === 'ack' || event.kind === 'canned' || event.kind === 'intro') {
        // A failure is on screen already: its spoken line is not captioned again (§8.4).
        if (event.earcon === 'error' && v.turn.failed) v = route(v, key, 'silent');
        else v = route({ ...v, ephemeral: { key, text: event.text, at: now } }, key, 'ephemeral');
      }
      break;
    }
    case 'assistant_text': {
      const ref = next.lastCaption;
      if (!ref) break;
      const text = captionText(next, ref.itemId);
      const known = v.routes[ref.key];
      if (!known) {
        const web = event.webId ? v.web[event.webId] : undefined;
        if (web && web.aboutThreadId === null) {
          // An unrelated web answer: the answer sheet over the card (§13.7).
          v = { ...route(v, ref.key, 'sheet'), sheet: { webId: web.id, key: ref.key, request: v.request?.text, text, at: now }, request: null };
          break;
        }
        const { where, card } = web?.aboutThreadId ? { where: 'note' as const, card: web.aboutThreadId } : routeModelText(v, event.threadId);
        v = placeModelText(route(v, ref.key, where), ref.key, text, where, card, now, web?.id);
        // The answer's note took the user's words as its request line.
        if (where === 'note') v = { ...v, request: null };
      } else if (known === 'sheet') {
        if (v.sheet?.key === ref.key) v = { ...v, sheet: { ...v.sheet, text } };
      } else if (known !== 'silent') {
        const card = Object.values(v.cards).find((c) => c.gist?.key === ref.key || c.notes.some((n) => n.key === ref.key))?.threadId ?? '';
        v = placeModelText(v, ref.key, text, known, card, now);
      }
      break;
    }
    case 'summary': {
      const id = next.transcript[next.transcript.length - 1]?.id ?? `summary-${now}`;
      v = updateCard(v, event.threadId, (c) => ({ ...c, notes: [...c.notes, { id, key: id, text: event.text, request: v.request?.text, at: now }] }));
      v = { ...v, request: null };
      break;
    }
    case 'action': {
      v = closeSheet(v);
      const threadIds = event.threadIds;
      const first = threadIds[0];
      const header = first ? v.cards[first]?.header : null;
      const who = threadIds.length === 1 ? whoOf(header) ?? whoFromLabel(event.label) : undefined;
      let what = ACTION_VERB[event.action] ?? 'Done';
      if (event.action === 'snooze') what = ['Snoozed', snoozeWhen(event.label)].filter(Boolean).join(' ');
      if (event.action === 'batch') what = event.label.replace(/\s*[—–-].*$/, '') || `Done ${threadIds.length}`;
      if (event.action === 'label') what = filedWhat(event.label);
      if (event.action === 'follow_up') what = reminderWhat(event.label);
      const [id, w] = nextVoiceId(v, 'receipt');
      v = { ...w, receipt: { id, kind: 'action', action: event.action, what, who, threadIds, undo: event.undo, at: now }, turn: { ...w.turn, acted: [...w.turn.acted, ...threadIds] } };
      // The action happened: a failure of it (or any failure on these emails) is over.
      v = { ...v, failures: v.failures.filter((f) => f.kind === 'send' || !f.threadId || !threadIds.includes(f.threadId)) };
      for (const threadId of threadIds) {
        v = updateCard(v, threadId, (c) => {
          const h = c.header;
          if (event.action === 'star' || event.action === 'unstar') {
            return { ...c, header: h ? { ...h, starred: event.action === 'star' } : h, flash: event.action === 'star' ? { text: '★ Starred', at: now } : undefined };
          }
          if (event.action === 'move_to_inbox' || event.action === 'unsnooze') return { ...c, header: h ? { ...h, inInbox: true } : h, handled: undefined };
          if (LEAVES.has(event.action)) return { ...c, header: h ? { ...h, inInbox: false } : h, handled: { action: event.action, at: now } };
          return c;
        });
        if (LEAVES.has(event.action)) {
          const card = v.cards[threadId];
          v = addDone(v, { threadId, action: event.action, what, who: whoOf(card?.header) ?? who, subject: card?.header?.subject, undo: event.undo, at: now });
        }
      }
      break;
    }
    case 'undone': {
      const kind: ActionKind = event.kind ?? 'archive';
      const threadIds = event.threadIds ?? v.done.filter((d) => d.undo?.id === event.undoId).map((d) => d.threadId);
      const matches = (undo?: { id: string }): boolean => !!event.undoId && undo?.id === event.undoId;
      // Only the Done entries of what was undone (an undone star leaves the archive of the same email alone).
      v = { ...v, done: v.done.map((d) => (matches(d.undo) || (!event.undoId && !d.undone && d.action === kind && threadIds.includes(d.threadId)) ? { ...d, undone: true } : d)) };
      for (const threadId of threadIds) {
        v = updateCard(v, threadId, (c) => {
          const h = c.header;
          if (kind === 'star' || kind === 'unstar') return { ...c, header: h ? { ...h, starred: kind === 'unstar' } : h, flash: undefined };
          if (kind === 'move_to_inbox' || kind === 'unsnooze') {
            const action: VoiceActionKind = kind === 'unsnooze' ? 'snooze' : 'archive';
            return { ...c, header: h ? { ...h, inInbox: false } : h, handled: { action, at: now } };
          }
          // Labels, reminders, read / unread change nothing about where the email is.
          if (!LEAVES.has(kind)) return c;
          return { ...c, handled: undefined, header: h ? { ...h, inInbox: true } : h };
        });
      }
      const who = threadIds.length === 1 ? whoOf(v.cards[threadIds[0]]?.header) ?? whoFromLabel(event.label) : undefined;
      if (event.refocused) {
        // The email itself comes back on screen: that is the confirmation.
        v = { ...v, receipt: v.receipt && (matches(v.receipt.undo) || v.receipt.threadIds.some((t) => threadIds.includes(t))) ? null : v.receipt };
      } else {
        const [id, w] = nextVoiceId(v, 'receipt');
        v = { ...w, receipt: { id, kind: 'undone', action: kind, what: UNDONE_WHAT[kind] ?? 'Undone', who, threadIds, at: now } };
      }
      v = { ...v, turn: { ...v.turn, acted: [...v.turn.acted, ...threadIds], refocused: v.turn.refocused || !!event.refocused } };
      break;
    }
    case 'tool_finished': {
      if (event.trace) {
        // T8: the run in human words (Done list).
        const [id, w] = nextVoiceId(v, 'trace');
        v = { ...w, traces: [...w.traces, { id, text: event.trace, ok: event.ok, at: now }].slice(-MAX_TRACES) };
      }
      if (event.skipped) break;
      const tool = toolKey(event.name, event.action);
      if (event.ok) {
        // It worked after all (a retry, or "already archived"): its failure on this email is over (M1).
        const what = failureWhat(event.name);
        const threadId = event.threadId ?? undefined;
        const over = (f: VoiceFailure): boolean => f.kind !== 'send' && f.threadId === threadId && (f.tool === tool || (!!what && f.what === what));
        if (v.failures.some(over)) v = { ...v, failures: v.failures.filter((f) => !over(f)) };
        // Content of another email entered the brain's context: it is a source of this turn's answer (§11.3).
        if (/^get_email(_content)?$/.test(event.name) && threadId && threadId !== v.focusThreadId && !(v.turn.read ?? []).includes(threadId)) v = { ...v, turn: { ...v.turn, read: [...(v.turn.read ?? []), threadId] } };
        break;
      }
      // Only a failure the server names (`what`, §13.16) or offers to retry is shown; a refusal (the T5 gate
      // holding a run) is neither, and nothing is inferred from the tool's name or its words.
      const what = event.what ? `Couldn't ${event.what}` : event.retry ? failureWhat(event.name, event.retry) : null;
      v = { ...v, turn: { ...v.turn, failed: true } };
      if (!what) break;
      const threadId = event.retry?.threadId ?? event.threadId ?? undefined;
      const same = v.failures.find((f) => f.kind !== 'send' && f.threadId === threadId && (f.tool === tool || f.what === what));
      const [id, w] = nextVoiceId(v, 'failure');
      const who = event.what ? undefined : threadId ? whoOf(w.cards[threadId]?.header) : undefined;
      const failure: VoiceFailure = { id, threadId, what, kind: 'action', tool, who, retry: event.retry, attempts: (same?.attempts ?? 0) + 1, at: now };
      v = { ...w, failures: [...w.failures.filter((f) => f !== same), failure] };
      break;
    }
    case 'error': {
      // A send Gmail refused is an action failure (it stays); anything else is the dock's caption for a while (M7).
      const failed = SEND_FAILED_RE.exec(event.text);
      if (failed) {
        const [id, w] = nextVoiceId(v, 'failure');
        v = { ...w, failures: [...w.failures, { id, kind: 'send', what: "Couldn't send", who: `to ${recipients(w, failed[1].split(', '))} · still a draft`, attempts: 1, at: now }] };
      } else {
        const [id, w] = nextVoiceId(v, 'alert');
        v = { ...w, alert: { id, text: event.text, at: now } };
      }
      break;
    }
    case 'send_committed': {
      const replied = v.sending?.draft.threadId ?? prev.pendingSend?.threadId;
      v = { ...v, sendAt: null, sending: null };
      // The email answered shows "Replied" (VOICE-UX-V2 §3).
      if (replied) v = updateCard(v, replied, (c) => ({ ...c, replied: now }));
      const who = recipients(v, event.to);
      const [id, w] = nextVoiceId(v, 'receipt');
      v = { ...w, receipt: { id, kind: 'sent', what: 'Sent', who: `to ${who}`, threadIds: [], at: now } };
      break;
    }
    case 'preference_saved': {
      const [id, w] = nextVoiceId(v, 'receipt');
      v = { ...w, receipt: { id, kind: 'preference', what: 'Saved', who: event.label, threadIds: [], at: now }, style: event.style };
      break;
    }
    case 'reading': {
      const seq = v.readingSeq + 1;
      v = updateCard({ ...v, readingSeq: seq }, event.plan.threadId, (c) => ({ ...c, reading: { plan: event.plan, startAt: event.startAt, reason: event.reason, ...(event.lead ? { lead: event.lead } : {}), seq, at: now } }));
      break;
    }
    case 'passage': {
      const seq = (v.passage?.seq ?? 0) + 1;
      v = { ...v, passage: { threadId: event.threadId, ...(event.messageId ? { messageId: event.messageId } : {}), quote: event.quote, ...(event.sentence !== undefined ? { sentence: event.sentence } : {}), seq, at: now } };
      break;
    }
    case 'notice': {
      const uncertain = SEND_UNCERTAIN_RE.exec(event.text);
      if (uncertain) {
        // Whether an email went out is never a passing line: it stays in the outcome slot until dismissed (M7).
        const [id, w] = nextVoiceId(v, 'failure');
        v = { ...w, failures: [...w.failures, { id, kind: 'send', what: 'Not sure it was sent', who: `to ${recipients(w, uncertain[1].split(', '))} · check Sent`, attempts: 1, at: now }] };
      } else if (/^Saved: .+/.test(event.text)) {
        // A VIP (§13.20) and other saved facts: the outcome slot, like a saved preference ("Saved · Maya is a VIP · Edit").
        const [id, w] = nextVoiceId(v, 'receipt');
        v = { ...w, receipt: { id, kind: 'preference', what: 'Saved', who: event.text.replace(/^Saved:\s*/, ''), threadIds: [], at: now } };
      } else v = { ...v, notice: { text: event.text, at: now } };
      break;
    }
    case 'turn_done': {
      const shown = v.turn.results ? v.results[v.turn.results] : undefined;
      // Hits that did not take the focus (a read in progress, §14.3): beside the email, with chips that open them.
      if (shown && !shown.closed && shown.rows.length > 0 && !v.turn.moved && isEmailRef(v.focusCard)) {
        const id = `hits-${shown.id}`;
        const request = v.request?.text;
        v = updateCard(v, v.focusCard, (c) => (c.notes.some((n) => n.id === id) ? c : { ...c, notes: [...c.notes, { id, key: id, text: shown.filterLine, request, hits: { resultsId: shown.id, refs: shown.rows.slice(0, 3).map((r) => r.ref), total: shown.total }, at: now }] }));
      }
      v = { ...v, turn: { acted: [], failed: false, refocused: false }, request: null };
      break;
    }
    default:
      break;
  }
  v = applyLane(prev, next, event, v, now);
  return v === next.voice ? next : { ...next, voice: v };
}

const MAX_RESULTS = 6;
const MAX_ROW_LINES = 40;

/**
 * The newest pending item, if it is newer than the pending send (§14.1: "undo" takes the newest
 * pending item first). The send guard stands down then, and the screen's undo names the item.
 */
export function newerPending(state: Pick<AgentViewState, 'voice' | 'pendingSend'>): VoicePending | null {
  // Server-clock order over every row (arrival order lies after a resync): the newest pending item…
  let p: VoicePending | null = null;
  for (const x of state.voice.pending) if (!p || x.createdAt > p.createdAt || (x.createdAt === p.createdAt && x.at >= p.at)) p = x;
  if (!p) return null;
  // …counts only if it is newer than the pending send (both stamped by the server).
  if (!state.pendingSend) return p;
  return p.createdAt >= state.pendingSend.createdAt ? p : null;
}

/**
 * The client's commit of a pending item came back without events for it: 'gone' (nothing pending on
 * the server any more — committed by the cron job or stopped elsewhere) drops the row and its Undo;
 * a new `commitAt` ('retrying') moves it.
 */
export function settlePending(state: AgentViewState, id: string, outcome: { gone: true } | { commitAt: number }): AgentViewState {
  const v = state.voice;
  if (!v.pending.some((p) => p.id === id)) return state;
  if ('gone' in outcome) {
    const done = v.done.map((d) => (d.undo?.id === id ? { ...d, undo: undefined } : d));
    return { ...state, voice: { ...v, pending: v.pending.filter((p) => p.id !== id), done } };
  }
  return {
    ...state,
    voice: {
      ...v,
      pending: v.pending.map((p) => (p.id === id ? { ...p, commitAt: outcome.commitAt } : p)),
      done: v.done.map((d) => (d.undo?.id === id ? { ...d, undo: { id, expiresAt: outcome.commitAt } } : d)),
    },
  };
}

/** The card a focus shows: the results card, the page card, an email, or the inbox (null). */
function focusCardOf(v: VoiceItems, focus: SessionFocus): string | null {
  if (focus.subject === 'results') {
    const id = focus.resultsId ?? (v.lastList?.kind === 'mail' ? v.lastList.id : undefined);
    return id ? `${RESULTS_REF}${id}` : null;
  }
  if (focus.subject === 'page') return v.lastPageRef ? `${PAGE_REF}${v.lastPageRef}` : null;
  return focus.threadId ?? null;
}

/** The answer sheet folds away (an email command, the focus moved, the next turn, its ✕, "never mind"). */
function closeSheet(v: VoiceItems): VoiceItems {
  return v.sheet ? { ...v, sheet: null } : v;
}

/** The sheet's ✕ / "never mind" (the reducer's own copy of closeSheet for the screen and the engine). */
export function dismissSheet(state: AgentViewState): AgentViewState {
  return state.voice.sheet ? { ...state, voice: { ...state.voice, sheet: null } } : state;
}

/**
 * A web answer that arrived while the email (or page) `cardId` is being read: it goes beside
 * the read, not over it (§13.8) — the sheet becomes a note of that card, its words still revealed as spoken.
 */
export function sheetToNote(state: AgentViewState, cardId: string): AgentViewState {
  const sheet = state.voice.sheet;
  if (!sheet) return state;
  const v = updateCard(route({ ...state.voice, sheet: null }, sheet.key, 'note'), cardId, (c) =>
    c.notes.some((n) => n.key === sheet.key) ? c : { ...c, notes: [...c.notes, { id: sheet.key, key: sheet.key, text: sheet.text, request: sheet.request, webId: sheet.webId, at: sheet.at }] },
  );
  return { ...state, voice: v };
}

/** "No thanks": the offer primary goes away (the server's offer expires on its own). */
export function declineOffer(state: AgentViewState): AgentViewState {
  return state.voice.offer ? { ...state, voice: { ...state.voice, offer: null } } : state;
}

/** An offer that came with a pending unsubscribe ("Also archive 2") rides on its row, not the action bar (§14.9). */
function attachOffer(v: VoiceItems): VoiceItems {
  const offer = v.offer;
  if (!offer) return v;
  const row = [...v.pending].reverse().find((p) => p.alsoArchive && !p.offerId && Math.abs(offer.at - p.at) < 60_000);
  if (!row) return v;
  return { ...v, pending: v.pending.map((p) => (p === row ? { ...p, offerId: offer.id } : p)) };
}

/** "Filed 'Lab…' under Physics 101" → "Filed under Physics 101". */
function filedWhat(label: string): string {
  const m = /\bunder\s+(.+)$/i.exec(label);
  return m ? `Filed under ${m[1].trim()}` : 'Filed';
}

/** "Reminder Monday 11 AM if no reply" → "Reminder Mon 11 AM if no reply". */
function reminderWhat(label: string): string {
  const short = label.replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*day\b/g, '$1').replace(/\b(Tues|Wednes|Thurs|Satur)day\b/g, (d) => d.slice(0, 3));
  return /^reminder\b/i.test(short) ? short : `Reminder · ${short}`;
}

/** The offer the action bar shows (not one riding on a pending row). */
export function offerPrimary(state: Pick<AgentViewState, 'voice'>, now: number): VoiceOffer | null {
  const o = state.voice.offer;
  if (!o || now - o.at > OFFER_MS) return null;
  return state.voice.pending.some((p) => p.offerId === o.id) ? null : o;
}

/** A standing offer lasts this long on screen (the server's LastOffer: a minute). */
export const OFFER_MS = 60_000;

// ── selectors and client-side changes (no UIEvent) ───────────────────────────

export type OutcomeView =
  | { type: 'failure'; failure: VoiceFailure }
  | { type: 'sending'; pending: PendingSend }
  | { type: 'pending'; pending: VoicePending; offer: VoiceOffer | null }
  | { type: 'receipt'; receipt: VoiceReceipt; dim: boolean; expiresAt: number };

/**
 * What the outcome slot shows at `now` (failure > pending send > receipt / saved preference).
 * Only action failures are in it: any other error is the dock's caption (`alert`), so a pending
 * send is never hidden by one (M7).
 */
export function outcomeSlot(state: Pick<AgentViewState, 'voice' | 'pendingSend'>, now: number): OutcomeView | null {
  const failure = state.voice.failures[state.voice.failures.length - 1];
  if (failure) return { type: 'failure', failure };
  // Pending items are pinned like a send (§13.2); the newest one shows.
  const pending = newerPending(state);
  if (pending) {
    const offer = state.voice.offer && state.voice.offer.id === pending.offerId ? state.voice.offer : null;
    return { type: 'pending', pending, offer };
  }
  if (state.pendingSend) return { type: 'sending', pending: state.pendingSend };
  const receipt = state.voice.receipt;
  if (receipt && now - receipt.at < RECEIPT_MS) return { type: 'receipt', receipt, dim: now - receipt.at >= RECEIPT_FULL_MS, expiresAt: receipt.at + RECEIPT_MS };
  return null;
}

/** "N to go": unhandled emails after the one in focus (the whole queue when on the inbox). */
export function toGo(focus: Pick<SessionFocus, 'queue' | 'index' | 'handled'> | null | undefined): number {
  if (!focus) return 0;
  const handled = new Set(focus.handled ?? []);
  return focus.queue.slice(Math.max(0, focus.index + 1)).filter((id) => !handled.has(id)).length;
}

/** The ✕ on a failure. */
export function dismissFailure(state: AgentViewState, id: string): AgentViewState {
  const failures = state.voice.failures.filter((f) => f.id !== id);
  return failures.length === state.voice.failures.length ? state : { ...state, voice: { ...state.voice, failures } };
}

/** A card the reducer has not seen yet (header from the client's list). */
export function voiceCard(state: Pick<AgentViewState, 'voice'>, threadId: string | null | undefined): VoiceCard | null {
  if (!threadId) return null;
  return state.voice.cards[threadId] ?? null;
}

/** Notes beyond the latest 3 collapse ("2 earlier notes", §4.5). */
export function visibleNotes(card: Pick<VoiceCard, 'notes'>, max = 3): { hidden: number; notes: VoiceNote[] } {
  const hidden = Math.max(0, card.notes.length - max);
  return { hidden, notes: card.notes.slice(hidden) };
}
