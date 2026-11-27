/**
 * FloMail v2 agent contract — shared by the brain (lib/agent/loop.ts), the tool
 * modules (lib/agent/tools/*, lib/intelligence/*), the API routes and the client
 * event reducer. See docs/ARCHITECTURE-V2.md and docs/UX-INTENT.md.
 *
 * Server-only types live here too (no React, no browser globals) so that the
 * client can import the UIEvent/AgentSession types without pulling server code.
 */

import type { EmailDraft, EmailThread } from '@/types';
import type { ServerTurnMetrics } from '@/lib/voice/contract';

export type AgentMode = 'voice' | 'text';

export type MailFolderId =
  | 'inbox'
  | 'sent'
  | 'drafts'
  | 'snoozed'
  | 'starred'
  | 'spam'
  | 'all'
  | 'archive';

// ---------------------------------------------------------------------------
// Session (persisted at users/{uid}/agentSessions/{sessionId})
// ---------------------------------------------------------------------------

export interface SessionFocus {
  folder: MailFolderId;
  /** Thread currently open on screen (undefined = inbox / no thread). */
  threadId?: string;
  /** Ordered thread ids the user is moving through (folder order or priority queue). */
  queue: string[];
  /** Index of `threadId` in `queue` (-1 when not in queue). */
  index: number;
  /** 'folder' = list order as shown; 'priority' = Phase 3 triage order. */
  queueSource: 'folder' | 'priority';
}

export interface PendingSend {
  draftId: string; // Gmail draft id
  threadId?: string;
  to: string[];
  subject: string;
  /** Epoch ms after which the send is committed (client first, cron sweeper as backstop). */
  commitAt: number;
  createdAt: number;
  /** Set (in a transaction) by whoever is calling drafts.send right now; undo refuses once this is set. */
  committing?: boolean;
  committingAt?: number;
  /** Failed commit attempts so far; the sweeper retries up to a cap before giving up. */
  attempts?: number;
  lastError?: string;
}

export type UndoableActionKind =
  | 'archive'
  | 'move_to_inbox'
  | 'star'
  | 'unstar'
  | 'snooze'
  | 'unsnooze'
  | 'batch';

export interface LastAction {
  kind: UndoableActionKind;
  threadIds: string[];
  label: string;
  /** Opaque data the tool needs to reverse itself (e.g. previous labels, snooze record). */
  undoData?: Record<string, unknown>;
  at: number;
  /** Undo allowed until this epoch ms (UI shows a countdown). */
  undoUntil: number;
}

export interface LedgerEntry {
  at: number;
  kind: string; // 'archive' | 'send' | 'snooze' | 'draft' | 'batch' | 'navigate' | ...
  label: string; // human sentence: "Archived 'Re: budget' from Sarah"
  threadId?: string;
}

/** Model-agnostic history item (converted to Anthropic/OpenAI shapes by the loop). */
export type HistoryMessage =
  | { role: 'user'; content: string; at: number }
  | { role: 'assistant'; content: string; at: number; toolCalls?: HistoryToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; at: number };

export interface HistoryToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface AgentSession {
  id: string;
  uid: string;
  mode: AgentMode;
  createdAt: number;
  updatedAt: number;
  focus: SessionFocus;
  draft?: EmailDraft;
  pendingSend?: PendingSend;
  lastAction?: LastAction;
  ledger: LedgerEntry[];
  history: HistoryMessage[];
  incognito?: boolean;
  /** Short notes the client or background jobs inject before the next turn ("new mail from X"). */
  pendingContext?: string[];
  /** One-off notices already shown in this session (e.g. "v2 uses Claude"). */
  noticesShown?: string[];
}

// ---------------------------------------------------------------------------
// UI events (server → screen). Both modes: the SSE response of /api/agent/turn
// (voice v3 no longer relays turn events through Firestore — docs/VOICE-V3.md).
// ---------------------------------------------------------------------------

export interface BriefItem {
  threadId: string;
  from: string;
  subject: string;
  reason: string; // one line, why it matters / why it's noise
  category: 'needs_you' | 'fyi' | 'noise';
  priority: number; // 0..100, higher first
  receivedAt: number;
}

export interface InboxBrief {
  generatedAt: number;
  counts: { needs_you: number; fyi: number; noise: number };
  items: BriefItem[]; // sorted by priority desc
  waitingOn?: WaitingOnItem[];
}

export interface WaitingOnItem {
  threadId: string;
  to: string;
  subject: string;
  sentAt: number;
  daysWaiting: number;
}

export interface BatchPreviewItem {
  threadId: string;
  from: string;
  subject: string;
  selected: boolean;
}

export type UIEvent =
  | { type: 'status'; text: string } // "Searching emails… (2/3)"
  | { type: 'tool_started'; name: string; label: string }
  | { type: 'tool_finished'; name: string; label: string; summary?: string; ok: boolean }
  | { type: 'assistant_text'; text: string; final: boolean } // streamed spoken/written reply
  | { type: 'draft'; draft: EmailDraft } // show/update the draft card
  | { type: 'draft_cleared'; reason: 'discarded' | 'sent' | 'replaced' | 'deleted' }
  | { type: 'send_pending'; pending: PendingSend }
  | { type: 'send_committed'; draftId: string; to: string[] }
  | { type: 'send_cancelled'; draftId: string }
  | { type: 'action'; action: UndoableActionKind | 'unsubscribe'; threadIds: string[]; label: string; undoUntil?: number }
  | { type: 'undone'; label: string }
  | {
      type: 'navigate';
      target:
        | { kind: 'thread'; threadId: string }
        | { kind: 'inbox'; folder?: MailFolderId }
        /** Relative navigation when the server has no queue (client resolves from its own list). */
        | { kind: 'next' }
        | { kind: 'previous' };
    }
  | { type: 'focus'; focus: SessionFocus }
  | { type: 'summary'; text: string; sourceMessageIds: string[]; threadId: string }
  | { type: 'brief'; brief: InboxBrief }
  | { type: 'batch_preview'; batchId: string; action: UndoableActionKind | 'unsubscribe'; items: BatchPreviewItem[] }
  | { type: 'batch_done'; batchId: string; count: number; undoUntil?: number }
  | { type: 'batch_cancelled'; batchId?: string } // preview dismissed (cancel_batch) — screen drops the list
  | { type: 'waiting_on'; items: WaitingOnItem[] }
  | { type: 'ledger'; entries: LedgerEntry[] }
  | { type: 'notice'; text: string } // non-error information ("Restored unsent draft")
  | { type: 'error'; text: string }
  /**
   * Voice v3: text to SPEAK that the model did not generate (docs/VOICE-V3.md §5).
   * `intro`/`canned` are also the agent's caption; `email`/`draft` are verbatim
   * read-aloud segments (one paragraph per event) and highlight `ref` on screen.
   * Text mode renders `intro`/`canned` as assistant text and ignores the rest.
   */
  | { type: 'speak'; text: string; kind: SpeakKind; ref?: SpeakRef; label?: string }
  /** Server timings of this turn (Settings → Agent activity; the client adds its own). */
  | { type: 'turn_metrics'; metrics: ServerTurnMetrics }
  | { type: 'turn_done' };

export type SpeakKind = 'email' | 'draft' | 'intro' | 'canned';

export interface SpeakRef {
  threadId?: string;
  messageId?: string;
  /** 0-based paragraph index within the message/draft, and the total. */
  part?: number;
  parts?: number;
}

// ---------------------------------------------------------------------------
// Tools (executed on the server)
// ---------------------------------------------------------------------------

export interface JSONSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface AgentContext {
  uid: string;
  userEmail: string;
  userName?: string;
  mode: AgentMode;
  session: AgentSession;
  /** Gmail access token minted server-side for this user. */
  accessToken: string;
  now: Date;
  /** IANA timezone of the user (from the client); used for snooze times and dates. */
  tz?: string;
  /** Emit a UI event to the screen (SSE and/or Firestore). */
  emit: (event: UIEvent) => void;
  /** Fetch the thread currently in focus (cached per turn). */
  getFocusThread: () => Promise<EmailThread | null>;
  /** Fetch an arbitrary thread (cached per turn). */
  getThread: (threadId: string) => Promise<EmailThread | null>;
  /** Append to the session ledger (persisted at end of turn). */
  log: (entry: Omit<LedgerEntry, 'at'>) => void;
  /** Patch the session (merged and persisted at end of turn). */
  patchSession: (patch: Partial<AgentSession>) => void;
  /** Abort signal for the whole turn. */
  signal?: AbortSignal;
}

export interface ToolResult {
  /** Text returned to the model as the tool result. Keep it short and factual. */
  content: string;
  /** If true the loop stops calling the model after this tool (e.g. navigation handled). */
  endTurn?: boolean;
  /**
   * Canned line that finishes the turn without another model call (docs/VOICE-V3.md §6.2),
   * e.g. "Archived — Klarna promo. Next: …". Only honoured together with `endTurn`; the loop
   * emits it as `speak {kind:'canned'}` and records it in history as the assistant's words.
   */
  spoken?: string;
}

export interface AgentTool<Args = Record<string, unknown>> {
  name: string;
  description: string;
  input_schema: JSONSchema;
  /** Shown on screen while running, e.g. "Searching emails…" */
  statusLabel: string | ((args: Args) => string);
  /** Modes in which the tool is offered (default: both). */
  modes?: AgentMode[];
  execute: (ctx: AgentContext, args: Args) => Promise<ToolResult>;
}

export const SEND_UNDO_WINDOW_MS = 5_000;
export const ACTION_UNDO_WINDOW_MS = 5_000;
