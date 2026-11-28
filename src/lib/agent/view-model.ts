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
  AgentSession,
  BatchPreviewItem,
  CardActionKind,
  InboxBrief,
  ItemHeader,
  LedgerEntry,
  PendingSend,
  SessionFocus,
  SpeakRef,
  UIEvent,
  UndoableActionKind,
  VoiceStyle,
  WaitingOnItem,
} from '@/lib/agent/types';
import type { ReadPlace, ReadPlan } from '@/lib/agent/read-plan';
import { RECEIPT_MS, type CardAction, type ServerTurnMetrics } from '@/lib/voice/contract';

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
  /** `cancelled`: the turn was interrupted before the tool reported back (it may still have finished). */
  | { kind: 'tool'; id: string; name: string; label: string; status: 'running' | 'done' | 'failed' | 'cancelled'; summary?: string; at: number }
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

function applyToolFinished(state: AgentViewState, event: Extract<UIEvent, { type: 'tool_finished' }>): AgentViewState {
  const running = [...state.transcript].reverse().find((it) => it.kind === 'tool' && it.name === event.name && it.status === 'running');
  const base = { ...state, status: null };
  if (!running) return base;
  return replaceItem(base, running.id, (it) =>
    it.kind === 'tool' ? { ...it, status: event.ok ? 'done' : 'failed', summary: event.summary, label: event.label } : it,
  );
}

function markSendCommitted(state: AgentViewState, to: string[]): AgentViewState {
  const [id, next] = nextId(state, 'sent');
  return { ...push(next, { kind: 'sent', id, to, at: Date.now() }), pendingSend: null, draft: null, draftCleared: 'sent' };
}

/** THE reducer: one UIEvent → next view state. Pure. */
export function applyUIEvent(state: AgentViewState, event: UIEvent): AgentViewState {
  const next = applyBaseEvent(state, event);
  return next.mode === 'voice' ? applyVoiceItems(state, next, event) : next;
}

function applyBaseEvent(state: AgentViewState, event: UIEvent): AgentViewState {
  switch (event.type) {
    case 'status':
      return { ...state, status: event.text, busy: true };
    case 'tool_started': {
      const finished = finishStreaming(state);
      const [id, next] = nextId(finished, 'tool');
      return { ...push(next, { kind: 'tool', id, name: event.name, label: event.label, status: 'running', at: Date.now() }), status: event.label, busy: true };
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
    case 'turn_done':
      return { ...finishStreaming(state), status: null, busy: false };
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

/** Interim speech: create the live user item, or update its text in place. */
export function setLiveUser(state: AgentViewState, text: string): AgentViewState {
  if (state.liveUserId) {
    const id = state.liveUserId;
    return replaceItem(state, id, (it) => (it.kind === 'user' ? { ...it, text } : it));
  }
  const [id, next] = nextId(state, 'user');
  return { ...push(next, { kind: 'user', id, text, at: Date.now(), interim: true }), liveUserId: id };
}

/**
 * The utterance is final: the same item turns solid with exactly `text` (what is sent to the brain).
 * `threadId`: the email whose card was on screen when the user started speaking — the answer's
 * note goes there, with these words as its request line (VOICE-UX §7.8, §16.6b).
 */
export function commitLiveUser(state: AgentViewState, text: string, threadId?: string | null): AgentViewState {
  const withRequest =
    state.mode === 'voice'
      ? { ...state, voice: { ...state.voice, request: { text, threadId: threadId ?? state.voice.focusThreadId }, turn: { acted: [], failed: false, refocused: false } } }
      : state;
  if (!withRequest.liveUserId) return addTranscriptItem(withRequest, { kind: 'user', text });
  const id = withRequest.liveUserId;
  const updated = replaceItem(withRequest, id, (it) => (it.kind === 'user' ? { kind: 'user', id: it.id, text, at: it.at } : it));
  return { ...updated, liveUserId: null };
}

/** Nothing usable was heard (echo, noise): the live item disappears. */
export function dropLiveUser(state: AgentViewState): AgentViewState {
  if (!state.liveUserId) return state;
  const id = state.liveUserId;
  return { ...state, transcript: state.transcript.filter((it) => it.id !== id), liveUserId: null };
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
  at: number;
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
  reason: 'tool' | 'resume';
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
}

export interface VoiceFailure {
  id: string;
  threadId?: string;
  /** "Couldn't archive" */
  what: string;
  /** 'send': a send that failed or could not be confirmed — stays until dismissed (✕), whatever else happens. */
  kind?: 'action' | 'send';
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

export type VoiceRoute = 'ephemeral' | 'note' | 'gist' | 'silent';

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
  /** The turn in progress: emails acted on, a tool failed, an undo brought the email just left back, the focus moved. */
  turn: { acted: string[]; failed: boolean; refocused: boolean; moved?: boolean };
  /** An error that is not an action's (the turn failed, a request was refused): the dock's caption for DOCK_ALERT_MS. */
  alert: { id: string; text: string; at: number } | null;
  /** One line for the status line (provider fallback, auto-pause …). */
  notice: { text: string; at: number } | null;
  /** The style saved last (preference_saved). */
  style: VoiceStyle | null;
  readingSeq: number;
  seq: number;
}

export function initialVoiceItems(): VoiceItems {
  return { cards: {}, focusThreadId: null, failures: [], receipt: null, done: [], ephemeral: null, request: null, routes: {}, turn: { acted: [], failed: false, refocused: false }, alert: null, notice: null, style: null, readingSeq: 0, seq: 0 };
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
  unsubscribe: 'Back in inbox',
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
function placeModelText(v: VoiceItems, key: string, text: string, where: VoiceRoute, cardId: string, now: number): VoiceItems {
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
      return { ...c, notes: [...c.notes, { id: key, key, text, request: v.request?.text, at: now }] };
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
      const to = event.type === 'focus' ? event.focus.threadId ?? null : event.target.kind === 'thread' ? event.target.threadId : event.target.kind === 'inbox' ? null : v.focusThreadId;
      if (to !== v.focusThreadId) v = { ...v, focusThreadId: to, turn: { ...v.turn, moved: true } };
      break;
    }
    case 'speak': {
      const key = caption?.key;
      if (!key) break;
      const threadId = event.ref?.threadId;
      if (event.kind === 'intro' && threadId) {
        const prefix = introPrefixLength(event.text);
        v = updateCard(v, threadId, (c) => {
          const short = c.header?.wordCount !== undefined && c.header.wordCount <= GIST_MIN_WORDS;
          const gist: VoiceGist | null = short ? c.gist : { text: c.header?.gist ?? event.text.slice(prefix).trim(), key, from: prefix };
          return { ...c, introKey: key, introPrefix: prefix, gist };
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
        const { where, card } = routeModelText(v, event.threadId);
        v = placeModelText(route(v, ref.key, where), ref.key, text, where, card, now);
        // The answer's note took the user's words as its request line.
        if (where === 'note') v = { ...v, request: null };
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
      const threadIds = event.threadIds;
      const first = threadIds[0];
      const header = first ? v.cards[first]?.header : null;
      const who = threadIds.length === 1 ? whoOf(header) ?? whoFromLabel(event.label) : undefined;
      let what = ACTION_VERB[event.action] ?? 'Done';
      if (event.action === 'snooze') what = ['Snoozed', snoozeWhen(event.label)].filter(Boolean).join(' ');
      if (event.action === 'batch') what = event.label.replace(/\s*[—–-].*$/, '') || `Done ${threadIds.length}`;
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
      if (event.ok) {
        // It worked after all (a retry, or "already archived"): its failure on this email is over (M1).
        const what = failureWhat(event.name);
        const threadId = event.threadId ?? undefined;
        if (what && v.failures.some((f) => f.kind !== 'send' && f.what === what && f.threadId === threadId)) v = { ...v, failures: v.failures.filter((f) => f.kind === 'send' || f.what !== what || f.threadId !== threadId) };
        break;
      }
      const what = failureWhat(event.name, event.retry);
      v = { ...v, turn: { ...v.turn, failed: true } };
      if (!what) break;
      const threadId = event.retry?.threadId ?? event.threadId ?? undefined;
      const same = v.failures.find((f) => f.threadId === threadId && f.what === what);
      const [id, w] = nextVoiceId(v, 'failure');
      const failure: VoiceFailure = { id, threadId, what, kind: 'action', who: threadId ? whoOf(w.cards[threadId]?.header) : undefined, retry: event.retry, attempts: (same?.attempts ?? 0) + 1, at: now };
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
      v = updateCard({ ...v, readingSeq: seq }, event.plan.threadId, (c) => ({ ...c, reading: { plan: event.plan, startAt: event.startAt, reason: event.reason, seq, at: now } }));
      break;
    }
    case 'notice': {
      const uncertain = SEND_UNCERTAIN_RE.exec(event.text);
      if (uncertain) {
        // Whether an email went out is never a passing line: it stays in the outcome slot until dismissed (M7).
        const [id, w] = nextVoiceId(v, 'failure');
        v = { ...w, failures: [...w.failures, { id, kind: 'send', what: 'Not sure it was sent', who: `to ${recipients(w, uncertain[1].split(', '))} · check Sent`, attempts: 1, at: now }] };
      } else v = { ...v, notice: { text: event.text, at: now } };
      break;
    }
    case 'turn_done':
      v = { ...v, turn: { acted: [], failed: false, refocused: false }, request: null };
      break;
    default:
      break;
  }
  return v === next.voice ? next : { ...next, voice: v };
}

// ── selectors and client-side changes (no UIEvent) ───────────────────────────

export type OutcomeView =
  | { type: 'failure'; failure: VoiceFailure }
  | { type: 'sending'; pending: PendingSend }
  | { type: 'receipt'; receipt: VoiceReceipt; dim: boolean; expiresAt: number };

/**
 * What the outcome slot shows at `now` (failure > pending send > receipt / saved preference).
 * Only action failures are in it: any other error is the dock's caption (`alert`), so a pending
 * send is never hidden by one (M7).
 */
export function outcomeSlot(state: Pick<AgentViewState, 'voice' | 'pendingSend'>, now: number): OutcomeView | null {
  const failure = state.voice.failures[state.voice.failures.length - 1];
  if (failure) return { type: 'failure', failure };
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
