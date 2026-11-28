/**
 * Browser-side client for the brain: authenticated fetch, SSE turn streaming
 * (text AND voice — voice v3 has no Firestore relay, docs/VOICE-V3.md), voice
 * grants, session patching, undo-send commit (+ sendBeacon). The ONE reducer
 * that turns UIEvents into a view-model (shared by useAgentTurn, ChatInterface
 * and VoiceMode) lives in lib/agent/view-model.ts and is re-exported here.
 */
import type { EmailDraft } from '@/types';
import { authedBeacon, authedFetch as baseAuthedFetch, getIdToken } from '@/lib/api-client';
import type { CommitStatus } from '@/lib/agent/view-model';
import type { AgentMode, AgentSession, SessionFocus, UIEvent } from '@/lib/agent/types';
import type { VoiceGrants, VoiceTokenRequest, VoiceTurnEvent, VoiceTurnExtras } from '@/lib/voice/contract';
import { withTimeout } from '@/lib/voice/timeout';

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
  /** The utterance exactly as displayed. Absent for voice session events (`event`). */
  text?: string;
  tz: string;
  modelId?: string;
  focus?: Partial<SessionFocus>;
  draft?: EmailDraft | null;
  /** Voice: no user text — the session opened / the user navigated by hand. */
  event?: VoiceTurnEvent;
  /** Voice: what was heard of an interrupted reply, the previous turn's client timings, turn id, reflex toggle. */
  voice?: VoiceTurnExtras;
}

function parseSseLine(line: string): UIEvent | null {
  if (!line.startsWith('data: ')) return null;
  try {
    return JSON.parse(line.slice(6)) as UIEvent;
  } catch {
    return null;
  }
}

/** POST /api/agent/turn and yield UIEvents as they stream. `onActivity` fires on every chunk received. */
export async function* streamTurn(body: TurnRequest, signal?: AbortSignal, onActivity?: () => void): AsyncGenerator<UIEvent> {
  const res = await authedFetch('/api/agent/turn', { method: 'POST', body: JSON.stringify(body), signal });
  if (!res.ok || !res.body) throw new Error(await readError(res));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    // Any bytes prove the stream is alive — including the server's `: keep-alive` comments,
    // which never become UIEvents (the voice watchdog re-arms on this).
    onActivity?.();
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

/** A token request that has not answered by now never will (the session falls back instead of hanging on "Connecting…"). */
export const VOICE_TOKEN_TIMEOUT_MS = 8_000;

/**
 * POST /api/voice/token: short-lived STT/TTS grants (asked again on every reconnect).
 * `attempt` > 0 is a retry (lib/voice/providers.ts): it starts from a fresh ID token.
 */
export async function fetchVoiceGrants(request: VoiceTokenRequest, attempt = 0): Promise<VoiceGrants> {
  return withTimeout(
    async (signal) => {
      if (attempt > 0) await getIdToken(true).catch(() => undefined);
      const res = await authedFetch('/api/voice/token', { method: 'POST', body: JSON.stringify(request), signal });
      if (!res.ok) throw new Error(await readError(res));
      return (await res.json()) as VoiceGrants;
    },
    VOICE_TOKEN_TIMEOUT_MS,
    'The voice service did not answer in time.',
  );
}

/** POST /api/agent/prefetch: warm the intros of the next queued threads (fire-and-forget). */
export function prefetchVoiceIntros(sessionId: string, threadIds?: string[]): void {
  authedFetch('/api/agent/prefetch', { method: 'POST', body: JSON.stringify({ sessionId, threadIds }) }).catch(() => undefined);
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

export async function commitSend(sessionId: string): Promise<{ status: CommitStatus; attempts?: number; error?: string }> {
  const res = await authedFetch('/api/agent/commit-send', { method: 'POST', body: JSON.stringify({ sessionId }) });
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json()) as { status: CommitStatus; attempts?: number; error?: string };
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

/**
 * What POST /api/agent/commit-pending answers (docs/VOICE-TOOLS.md §13.2): events for the reducer;
 * `spoken` only on a failure; `commitAt` when it is due again ('retrying').
 */
export interface CommitPendingResult {
  status: string;
  events: UIEvent[];
  spoken?: string;
  commitAt?: number;
}

/** Commits the session's pending item `id` now (the client calls it at its commitAt; a cron job is the backstop). Idempotent. */
export async function commitPending(sessionId: string, kind: 'unsubscribe', id: string): Promise<CommitPendingResult> {
  const res = await authedFetch('/api/agent/commit-pending', { method: 'POST', body: JSON.stringify({ sessionId, kind, id }) });
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as Partial<CommitPendingResult>;
  return {
    status: body.status ?? 'unknown',
    events: Array.isArray(body.events) ? body.events : [],
    ...(body.spoken ? { spoken: body.spoken } : {}),
    ...(typeof body.commitAt === 'number' ? { commitAt: body.commitAt } : {}),
  };
}

/** Tab-close path for a pending item (the ID token rides in the body). */
export function commitPendingBeacon(sessionId: string, kind: 'unsubscribe', id: string, idToken: string): boolean {
  if (typeof navigator === 'undefined' || !navigator.sendBeacon) return false;
  try {
    return navigator.sendBeacon('/api/agent/commit-pending', new Blob([JSON.stringify({ sessionId, kind, id, idToken })], { type: 'application/json' }));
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
  /** Voice: a short line to say for this action ("Okay — not sent."), when the server has one. */
  spoken?: string;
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

export * from '@/lib/agent/view-model';
