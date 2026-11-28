/**
 * Agent diagnostics (GET /api/agent/diagnostics, Settings → Agent activity):
 *  - users/{uid}/diagnostics/errors — ring buffer of the last 50 structured errors;
 *  - users/{uid}/diagnostics/turns  — ring buffer of the last 50 turn timings
 *    (server metrics of every turn + the client's own timings of a voice turn,
 *    which arrive with the NEXT turn) — "measured, not guessed" (VOICE-V3 §3.13);
 *  - a snapshot of recent sessions.
 */
import 'server-only';
import type { ClientTurnMetrics, ServerTurnMetrics } from '@/lib/voice/contract';
import { adminDb } from '@/lib/server/firebase-admin';
import type { AgentMode, AgentSession, LedgerEntry, PendingSend, SessionFocus } from './types';

export const MAX_DIAGNOSTIC_ERRORS = 50;
const STACK_CHARS = 1500;
const TURN_TEXT_CHARS = 200;

export interface AgentErrorRecord {
  at: number;
  /** Where it happened: 'llm-route' | 'turn-route' | 'run-turn' | 'action-route' | 'commit-send' … */
  where: string;
  message: string;
  stack?: string;
  sessionId?: string;
  turnText?: string;
}

export interface RecordErrorInput {
  where: string;
  error: unknown;
  sessionId?: string;
  turnText?: string;
}

function toRecord(input: RecordErrorInput, at: number): AgentErrorRecord {
  const e = input.error;
  const message = e instanceof Error ? e.message : typeof e === 'string' ? e : JSON.stringify(e).slice(0, 500);
  const stack = e instanceof Error && e.stack ? e.stack.slice(0, STACK_CHARS) : undefined;
  const rec: AgentErrorRecord = { at, where: input.where, message: message.slice(0, 1000) };
  if (stack) rec.stack = stack;
  if (input.sessionId) rec.sessionId = input.sessionId;
  if (input.turnText) rec.turnText = input.turnText.slice(0, TURN_TEXT_CHARS);
  return rec;
}

/** Appends to the ring buffer. Never throws (diagnostics must not break the turn). */
export async function recordAgentError(uid: string, input: RecordErrorInput): Promise<void> {
  const ref = adminDb().doc(`users/${uid}/diagnostics/errors`);
  const rec = toRecord(input, Date.now());
  console.error(`[agent/${input.where}]`, rec.message, rec.sessionId || '', rec.stack ? `\n${rec.stack.split('\n').slice(0, 3).join('\n')}` : '');
  try {
    await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const entries = ((snap.get('entries') as AgentErrorRecord[] | undefined) || []).slice(-(MAX_DIAGNOSTIC_ERRORS - 1));
      tx.set(ref, { entries: [...entries, rec], updatedAt: Date.now() });
    });
  } catch (e) {
    console.error('[agent/diagnostics] could not record error', e instanceof Error ? e.message : e);
  }
}

export async function listAgentErrors(uid: string): Promise<AgentErrorRecord[]> {
  const snap = await adminDb().doc(`users/${uid}/diagnostics/errors`).get();
  const entries = (snap.get('entries') as AgentErrorRecord[] | undefined) || [];
  return [...entries].reverse();
}

export interface SessionSnapshot {
  id: string;
  mode: AgentSession['mode'];
  updatedAt: number;
  focus: SessionFocus;
  pendingSend?: PendingSend;
  lastAction?: AgentSession['lastAction'];
  ledger: LedgerEntry[];
  hasDraft: boolean;
  /** Messages in the open segment (kept under its v2 name for the settings panel). */
  historyLength: number;
  receipts: number;
}

/** Messages in the stored segment (JSON string) or, for a session not yet migrated, in the v2 history. */
function storedMessageCount(data: Partial<AgentSession>): number {
  const json = (data.segment as { messagesJson?: unknown } | undefined)?.messagesJson;
  if (typeof json !== 'string') return (data.history || []).length;
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

/** The most recent sessions (any mode), newest first, with their last 10 ledger lines. */
export async function listRecentSessions(uid: string, limit = 5): Promise<SessionSnapshot[]> {
  const snap = await adminDb().collection(`users/${uid}/agentSessions`).orderBy('updatedAt', 'desc').limit(limit).get();
  return snap.docs.map((d) => {
    const data = d.data() as Partial<AgentSession>;
    return {
      id: d.id,
      mode: data.mode || 'text',
      updatedAt: data.updatedAt || 0,
      focus: data.focus || { folder: 'inbox', queue: [], index: -1, queueSource: 'folder' },
      pendingSend: data.pendingSend,
      lastAction: data.lastAction,
      ledger: (data.ledger || []).slice(-10),
      hasDraft: !!data.draft,
      historyLength: storedMessageCount(data),
      receipts: (data.receipts || []).length,
    };
  });
}

// ---------------------------------------------------------------------------
// Turn metrics
// ---------------------------------------------------------------------------

export const MAX_TURN_RECORDS = 50;
const UTTERANCE_CHARS = 80;

export interface TurnRecord {
  at: number;
  sessionId: string;
  mode: AgentMode;
  /** First characters of what the user said (or the event name), to tell turns apart. */
  utterance?: string;
  server: ServerTurnMetrics;
  /** Filled in when the client reports its timings of this turn with its next request. */
  client?: ClientTurnMetrics;
}

export interface TurnRecordInput {
  sessionId: string;
  mode: AgentMode;
  utterance?: string;
  server: ServerTurnMetrics;
}

/**
 * Pure ring-buffer update: attach the client's timings to the turn they
 * belong to (matched by turnId), append the new record, keep the last 50.
 */
export function appendTurnRecord(entries: TurnRecord[], record: TurnRecord | null, client?: ClientTurnMetrics): TurnRecord[] {
  const withClient = client ? entries.map((e) => (e.server.turnId && e.server.turnId === client.turnId ? { ...e, client } : e)) : entries;
  const next = record ? [...withClient, record] : withClient;
  return next.slice(-MAX_TURN_RECORDS);
}

function turnsRef(uid: string) {
  return adminDb().doc(`users/${uid}/diagnostics/turns`);
}

/** Stores a turn's server metrics and/or the client's timings of an earlier turn. Never throws. */
export async function recordTurnMetrics(uid: string, input: TurnRecordInput | null, client?: ClientTurnMetrics): Promise<void> {
  if (!input && !client) return;
  const record: TurnRecord | null = input
    ? { at: Date.now(), sessionId: input.sessionId, mode: input.mode, server: input.server, ...(input.utterance ? { utterance: input.utterance.slice(0, UTTERANCE_CHARS) } : {}) }
    : null;
  try {
    await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(turnsRef(uid));
      const entries = (snap.get('entries') as TurnRecord[] | undefined) || [];
      tx.set(turnsRef(uid), { entries: JSON.parse(JSON.stringify(appendTurnRecord(entries, record, client))), updatedAt: Date.now() });
    });
  } catch (e) {
    console.error('[agent/diagnostics] could not record turn metrics', e instanceof Error ? e.message : e);
  }
}

/** Newest first. */
export async function listTurnMetrics(uid: string): Promise<TurnRecord[]> {
  const snap = await turnsRef(uid).get();
  const entries = (snap.get('entries') as TurnRecord[] | undefined) || [];
  return [...entries].reverse();
}

export interface CacheSummary {
  /** Turns that called the model and reported usage. */
  modelTurns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** cacheRead / (input + cacheRead + cacheWrite); null when no model turn was recorded. */
  hitRatio: number | null;
}

/** Pure: how much of the prompt the recorded model turns read from the cache. */
export function summarizeCache(turns: TurnRecord[]): CacheSummary {
  const model = turns.filter((t) => t.server.path === 'model' && (t.server.modelCalls || 0) > 0);
  const sum = (pick: (m: ServerTurnMetrics) => number | undefined): number => model.reduce((n, t) => n + (pick(t.server) || 0), 0);
  const inputTokens = sum((m) => m.inputTokens);
  const cacheReadTokens = sum((m) => m.cacheReadTokens);
  const cacheWriteTokens = sum((m) => m.cacheWriteTokens);
  const total = inputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    modelTurns: model.length,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: sum((m) => m.outputTokens),
    hitRatio: total ? Math.round((cacheReadTokens / total) * 1000) / 1000 : null,
  };
}
