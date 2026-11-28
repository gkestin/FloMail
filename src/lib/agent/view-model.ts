/**
 * The ONE view-model reducer shared by text mode (useAgentTurn → ChatInterface)
 * and voice mode (VoiceMode), plus pure helpers around sends and the live voice
 * transcript. No Firebase, no DOM: scripts/test-brain.mjs and
 * scripts/test-voice.mjs import this directly.
 */
import type { EmailDraft } from '@/types';
import type {
  AgentMode,
  AgentSession,
  BatchPreviewItem,
  InboxBrief,
  LedgerEntry,
  PendingSend,
  SessionFocus,
  SpeakRef,
  UIEvent,
  UndoableActionKind,
  WaitingOnItem,
} from '@/lib/agent/types';
import type { ServerTurnMetrics } from '@/lib/voice/contract';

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
  // Placeholder until the item-centric reducer lands (docs/VOICE-V3.md §9): an `ack` is an agent caption.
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

/** The utterance is final: the same item turns solid with exactly `text` (what is sent to the brain). */
export function commitLiveUser(state: AgentViewState, text: string): AgentViewState {
  if (!state.liveUserId) return addTranscriptItem(state, { kind: 'user', text });
  const id = state.liveUserId;
  const updated = replaceItem(state, id, (it) => (it.kind === 'user' ? { kind: 'user', id: it.id, text, at: it.at } : it));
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
    status: null,
    busy: false,
    transcript: finished.transcript.map((it) => (it.kind === 'tool' && it.status === 'running' ? { ...it, status: 'cancelled' as const } : it)),
  };
}

/** Clears a consumed navigate request. */
export function consumeNavigate(state: AgentViewState): AgentViewState {
  return state.navigateRequest ? { ...state, navigateRequest: null } : state;
}
