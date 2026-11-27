/**
 * Agent diagnostics: a per-user ring buffer of structured errors
 * (users/{uid}/diagnostics/errors, last 50) so a failed voice turn — which
 * ElevenLabs only reports as "custom_llm generation failed" — leaves a record
 * we can read back, plus a snapshot of recent sessions for the settings panel
 * (GET /api/agent/diagnostics).
 */
import 'server-only';
import { adminDb } from '@/lib/server/firebase-admin';
import type { AgentSession, LedgerEntry, PendingSend, SessionFocus } from './types';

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
  historyLength: number;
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
      historyLength: (data.history || []).length,
    };
  });
}
