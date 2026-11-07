/**
 * The ONE view-model reducer shared by text mode (useAgentTurn) and
 * VoiceModeInterfaceV2, plus pure helpers around sends. No Firebase, no DOM:
 * scripts/test-brain.mjs imports this directly.
 */
import type { EmailDraft } from '@/types';
import type {
  AgentSession,
  BatchPreviewItem,
  InboxBrief,
  LedgerEntry,
  PendingSend,
  SessionFocus,
  UIEvent,
  UndoableActionKind,
  WaitingOnItem,
} from '@/lib/agent/types';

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
  | { kind: 'user'; id: string; text: string; at: number }
  | { kind: 'assistant'; id: string; text: string; at: number; streaming: boolean }
  | { kind: 'tool'; id: string; name: string; label: string; status: 'running' | 'done' | 'failed'; summary?: string; at: number }
  | { kind: 'action'; id: string; action: UndoableActionKind | 'unsubscribe'; label: string; threadIds: string[]; undoUntil?: number; undone?: boolean; at: number }
  | { kind: 'summary'; id: string; text: string; sourceMessageIds: string[]; threadId: string; at: number }
  | { kind: 'sent'; id: string; to: string[]; at: number }
  | { kind: 'notice'; id: string; text: string; level: 'info' | 'error'; at: number }
  | { kind: 'context'; id: string; text: string; at: number }
  // Inbox-level intelligence cards, kept in transcript order (docs/UX-INTENT.md "Open app, no thread" / "Waiting-on").
  | { kind: 'brief'; id: string; brief: InboxBrief; at: number }
  | { kind: 'waiting_on'; id: string; items: WaitingOnItem[]; at: number };

export type NavigateTarget = Extract<UIEvent, { type: 'navigate' }>['target'];

export interface AgentViewState {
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
  counter: number;
}

export function initialAgentView(): AgentViewState {
  return {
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
    return { ...updated, streamingId: final ? null : id, busy: true };
  }
  const [id, next] = nextId(state, 'assistant');
  return { ...push(next, { kind: 'assistant', id, text, at: now, streaming: !final }), streamingId: final ? null : id, busy: true };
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
    case 'turn_done':
      return { ...finishStreaming(state), status: null, busy: false };
    default:
      return state;
  }
}

export function applyUIEvents(state: AgentViewState, events: UIEvent[]): AgentViewState {
  return events.reduce(applyUIEvent, state);
}

/** Clears a consumed navigate request. */
export function consumeNavigate(state: AgentViewState): AgentViewState {
  return state.navigateRequest ? { ...state, navigateRequest: null } : state;
}
