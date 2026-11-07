/**
 * Browser-side client for the v2 brain: authenticated fetch, SSE turn
 * streaming, Firestore event subscription (voice turns), session patching,
 * undo-send commit (+ sendBeacon) and the ONE reducer that turns UIEvents into
 * a view-model shared by text mode (useAgentTurn) and VoiceModeInterfaceV2.
 */
import { collection, onSnapshot, orderBy, query, where, type Unsubscribe } from 'firebase/firestore';
import type { EmailDraft } from '@/types';
import { authedBeacon, authedFetch as baseAuthedFetch, getIdToken } from '@/lib/api-client';
import { db } from '@/lib/firebase';
import type {
  AgentMode,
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

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

// Auth lives in ONE place (src/lib/api-client.ts: token cache, 401 retry, beacon).
export { authedBeacon, getIdToken };

/** api-client's authedFetch, plus the JSON Content-Type every agent route expects when a body is sent. */
export async function authedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || {});
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return baseAuthedFetch(input, { ...init, headers });
}

async function readError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    return data.error || res.statusText;
  } catch {
    return res.statusText;
  }
}

export interface TurnRequest {
  sessionId: string;
  mode: AgentMode;
  text: string;
  tz: string;
  modelId?: string;
  focus?: Partial<SessionFocus>;
  draft?: EmailDraft | null;
}

function parseSseLine(line: string): UIEvent | null {
  if (!line.startsWith('data: ')) return null;
  try {
    return JSON.parse(line.slice(6)) as UIEvent;
  } catch {
    return null;
  }
}

/** POST /api/agent/turn and yield UIEvents as they stream. */
export async function* streamTurn(body: TurnRequest, signal?: AbortSignal): AsyncGenerator<UIEvent> {
  const res = await authedFetch('/api/agent/turn', { method: 'POST', body: JSON.stringify(body), signal });
  if (!res.ok || !res.body) throw new Error(await readError(res));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const event = parseSseLine(line);
      if (event) yield event;
    }
  }
  const last = parseSseLine(buffer);
  if (last) yield last;
}

export interface StoredEventDoc {
  id: string;
  event: UIEvent;
  at: number;
  seq: number;
}

/** Subscribe to users/{uid}/agentSessions/{id}/events ordered by seq (voice turns). */
export function subscribeSessionEvents(
  uid: string,
  sessionId: string,
  sinceSeq: number,
  cb: (docs: StoredEventDoc[]) => void,
  onError?: (e: Error) => void,
): Unsubscribe {
  const col = collection(db, 'users', uid, 'agentSessions', sessionId, 'events');
  const q = query(col, where('seq', '>', sinceSeq), orderBy('seq', 'asc'));
  return onSnapshot(
    q,
    (snap) => {
      const added: StoredEventDoc[] = [];
      snap.docChanges().forEach((change) => {
        if (change.type !== 'added') return;
        const data = change.doc.data() as Omit<StoredEventDoc, 'id'>;
        if (data?.event && typeof data.seq === 'number') added.push({ id: change.doc.id, ...data });
      });
      if (added.length) cb(added.sort((a, b) => a.seq - b.seq));
    },
    (e) => onError?.(e),
  );
}

export interface SessionPatch {
  sessionId: string;
  mode?: AgentMode;
  focus?: Partial<SessionFocus>;
  draft?: EmailDraft | null;
  incognito?: boolean;
}

export async function patchSession(patch: SessionPatch): Promise<void> {
  const res = await authedFetch('/api/agent/session', { method: 'PATCH', body: JSON.stringify(patch) });
  if (!res.ok) throw new Error(await readError(res));
}

export async function fetchSession(sessionId: string): Promise<AgentSession | null> {
  const res = await authedFetch(`/api/agent/session?sessionId=${encodeURIComponent(sessionId)}`);
  if (!res.ok) throw new Error(await readError(res));
  const data = (await res.json()) as { session: AgentSession | null };
  return data.session;
}

export async function commitSend(sessionId: string): Promise<{ status: string }> {
  const res = await authedFetch('/api/agent/commit-send', { method: 'POST', body: JSON.stringify({ sessionId }) });
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json()) as { status: string };
}

/** Tab-close path: sendBeacon cannot set headers, so the ID token rides in the body. */
export function commitSendBeacon(sessionId: string, idToken: string): boolean {
  if (typeof navigator === 'undefined' || !navigator.sendBeacon) return false;
  try {
    const blob = new Blob([JSON.stringify({ sessionId, idToken })], { type: 'application/json' });
    return navigator.sendBeacon('/api/agent/commit-send', blob);
  } catch {
    return false;
  }
}

export type AgentActionKind = 'undo_send' | 'undo_last' | 'send' | 'discard_draft' | 'save_draft' | 'inject_context' | 'confirm_batch' | 'cancel_batch';

export interface AgentActionRequest {
  sessionId: string;
  kind: AgentActionKind;
  mode?: AgentMode;
  text?: string;
  draft?: EmailDraft | null;
  focus?: Partial<SessionFocus>;
  /** confirm_batch / cancel_batch: the preview id (from the batch_preview event). */
  batchId?: string;
  /** confirm_batch: subset the user kept checked (default = all selected). */
  threadIds?: string[];
}

export interface AgentActionResponse {
  ok: boolean;
  message: string;
  events: UIEvent[];
}

export async function agentAction(body: AgentActionRequest): Promise<AgentActionResponse> {
  const res = await authedFetch('/api/agent/action', { method: 'POST', body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json()) as AgentActionResponse;
}

export function userTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const VOICE_SESSION_KEY = 'flomail_v2_voice_session';

function randomId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** One voice session per tab (persisted in sessionStorage). */
export function voiceSessionId(fresh = false): string {
  try {
    const existing = fresh ? null : sessionStorage.getItem(VOICE_SESSION_KEY);
    if (existing) return existing;
    const id = `voice:${randomId()}`;
    sessionStorage.setItem(VOICE_SESSION_KEY, id);
    return id;
  } catch {
    return `voice:${randomId()}`;
  }
}

export function composeSessionId(): string {
  return `compose:${randomId()}`;
}

export function threadSessionId(threadId: string): string {
  return `thread:${threadId}`;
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
