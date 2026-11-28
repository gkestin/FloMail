/**
 * FloMail v2 agent contract — shared by the brain (lib/agent/loop.ts), the tool
 * modules (lib/agent/tools/*, lib/intelligence/*), the API routes and the client
 * event reducer. See docs/ARCHITECTURE-V2.md and docs/UX-INTENT.md.
 *
 * Server-only types live here too (no React, no browser globals) so that the
 * client can import the UIEvent/AgentSession types without pulling server code.
 */

import type { EmailDraft, EmailThread } from '@/types';
import type { CardAction, ReadingReport, ServerTurnMetrics } from '@/lib/voice/contract';
import type { ReadPlace, ReadPlan } from './read-plan';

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
  /**
   * 'folder' = list order as shown; 'priority' = Phase 3 triage order;
   * 'voice' = the voice session's own queue (docs/VOICE-UX.md §16.6c): taken
   * from the client's list once, on the `open` event, then owned by the server.
   */
  queueSource: 'folder' | 'priority' | 'voice';
  /**
   * Voice queue only: ids in `queue` that were handled this session (archived,
   * snoozed). They stay in `queue` — flagged, not removed — so "previous" and
   * "undo" can find them; "next" skips them. "N to go" = unhandled entries after `index`.
   */
  handled?: string[];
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

/**
 * One reversible action on the voice session's undo stack (docs/VOICE-UX.md §11):
 * at most UNDO_STACK_MAX entries, each at most UNDO_STACK_MAX_AGE_MS old, newest
 * last. Written through (like lastAction) the moment it changes.
 */
export interface UndoEntry {
  id: string;
  kind: UndoableActionKind;
  threadIds: string[];
  label: string;
  undoData?: Record<string, unknown>;
  at: number;
  /** The email in focus when the action was taken (the refocus rule starts from it). */
  focusFrom?: string;
}

export interface LedgerEntry {
  at: number;
  kind: string; // 'archive' | 'send' | 'snooze' | 'draft' | 'batch' | 'navigate' | 'read' | ...
  label: string; // human sentence: "Archived 'Re: budget' from Sarah"
  threadId?: string;
  /** Verbatim payload a receipt must keep (the exact body of a queued send, clipped). */
  detail?: string;
}

/**
 * v2 history item. Kept only so sessions written before voice v3 can be migrated
 * on load (memory.ts migrateHistory); new turns live in `segment`.
 */
export type HistoryMessage =
  | { role: 'user'; content: string; at: number }
  | { role: 'assistant'; content: string; at: number; toolCalls?: HistoryToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; at: number };

export interface HistoryToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Conversation memory (docs/VOICE-V3.md §6.6): receipts + the open segment.
// ---------------------------------------------------------------------------

/** Code-written record of one closed thread segment (never model-written). */
export interface SessionReceipt {
  threadId?: string;
  /** When the segment was closed. */
  at: number;
  text: string;
}

/** A content block exactly as it is sent to the model (and stored). */
export type SegmentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

export interface SegmentMessage {
  role: 'user' | 'assistant';
  content: SegmentBlock[];
}

/** The focus moved mid-turn: messages after `index` belong to `threadId` (split at the next turn start). */
export interface SegmentHandover {
  threadId?: string;
  index: number;
  at: number;
  from?: string;
  subject?: string;
}

/** The turns of the thread currently in focus, append-only, stored exactly as sent. */
export interface SessionSegment {
  threadId?: string;
  openedAt: number;
  /** Sender and subject for the receipt header (captured when the thread block was added). */
  from?: string;
  subject?: string;
  messages: SegmentMessage[];
  next?: SegmentHandover;
  /** Signature of the draft as last shown to the model (state block repeats the body only when it changed). */
  draftSig?: string;
}

/**
 * A yes/no question the APP put to the user in a fixed, literal form, which a
 * bare "yes" may answer without the model. Only code sets it (the draft
 * read-back's "Send it, or change something?", the send gate's "Send it to …?"),
 * never a guess about what the model said. It stands for the very next turn
 * only, and only if nothing changed: same thread, same draft, not interrupted,
 * not older than a minute (loop.ts standingOffer).
 */
export interface LastOffer {
  kind: 'send' | 'read';
  threadId?: string;
  /** Signature of the draft the question was about (memory.ts draftSignature). */
  draftSig?: string;
  /** When the user can be expected to have heard the question (epoch ms). */
  at: number;
  /** A "yes" before this moment cannot be an answer to the question (it was not out yet). */
  notBefore?: number;
}

export interface RecentTurn {
  turnId: string;
  at: number;
  status: 'running' | 'done';
  /** What the agent said in that turn (for a duplicate that can only be answered from the session). */
  spoken?: string;
}

/**
 * Where the listener is in a read of an email (tools/read-aloud.ts): set when a
 * read starts, moved by the client's `voice.reading` reports, used by "keep
 * reading" and the model's state block.
 */
export interface ReadCursor {
  threadId: string;
  /** The plan's selection ('first' only in sessions written before the reading plan). */
  which: 'latest' | 'all' | 'message' | 'first';
  /** The message read ('latest' / 'message'): pinned, so a newer reply does not change what "go on" continues. */
  messageId?: string;
  /** planHash of the plan read. */
  hash: string;
  place: ReadPlace;
  state?: 'reading' | 'paused' | 'ended';
  /** When the place was last current (epoch ms). */
  at: number;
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
  /** Voice: the reversible actions "undo" walks back through, newest last (written through). */
  undoStack?: UndoEntry[];
  ledger: LedgerEntry[];
  /** Closed threads of this session, oldest first. */
  receipts: SessionReceipt[];
  segment: SessionSegment;
  /** @deprecated v2 window; migrated into `segment` on load and then always empty. */
  history: HistoryMessage[];
  lastOffer?: LastOffer;
  readCursor?: ReadCursor;
  /**
   * Bumped by every end-of-request save. A save that finds a different value
   * than it loaded knows another request wrote in between and rebases its
   * conversation onto that newer state instead of overwriting it (loop.ts).
   */
  rev?: number;
  /**
   * The last five turn ids this session executed (claimed in a transaction when
   * a turn starts): a re-sent request with a known id is answered, not run again.
   */
  recentTurns?: RecentTurn[];
  /** A batch preview awaiting confirmation (reflex commands stay off while it is open). */
  pendingBatch?: { id: string; at: number };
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

/** What an `action` did, and what an `undone` reversed. */
export type ActionKind = UndoableActionKind | 'unsubscribe';

export type UIEvent =
  | { type: 'status'; text: string } // "Searching emails… (2/3)"
  /**
   * Item attribution (docs/VOICE-V3.md §9): `threadId` = the email this event is ABOUT
   * (the focus thread when the tool call / model step started); `null` = inbox level;
   * absent = unknown (legacy) — the client attaches it to the current card.
   */
  | { type: 'tool_started'; name: string; label: string; threadId?: string | null }
  | {
      type: 'tool_finished';
      name: string;
      label: string;
      summary?: string;
      ok: boolean;
      threadId?: string | null;
      /**
       * Voice, failed card-able action only: the card action that repeats it. The
       * outcome slot shows "Couldn't archive <who> · Retry"; the client re-sends it
       * (with `retry: true`) once automatically after 3 s and on a Retry tap.
       */
      retry?: CardAction;
    }
  | { type: 'assistant_text'; text: string; final: boolean; threadId?: string | null } // streamed spoken/written reply
  | { type: 'draft'; draft: EmailDraft } // show/update the draft card
  | { type: 'draft_cleared'; reason: 'discarded' | 'sent' | 'replaced' | 'deleted' }
  | { type: 'send_pending'; pending: PendingSend }
  | { type: 'send_committed'; draftId: string; to: string[] }
  | { type: 'send_cancelled'; draftId: string }
  | {
      type: 'action';
      action: ActionKind;
      threadIds: string[];
      label: string;
      /** Text mode's undo banner: until when undo_last_action reverses it (ACTION_UNDO_WINDOW_MS). Meaning unchanged. */
      undoUntil?: number;
      /**
       * Voice: the action's entry on the session's undo stack (docs/VOICE-UX.md §11).
       * The receipt's Undo sends card_action {kind:'undo', undoId: id}; voice "undo"
       * pops the latest entry. Valid until `expiresAt` (at + UNDO_STACK_MAX_AGE_MS)
       * unless pushed out by UNDO_STACK_MAX newer entries.
       */
      undo?: { id: string; expiresAt: number };
    }
  | {
      type: 'undone';
      label: string;
      /** What was undone (archive, snooze, star, move_to_inbox, batch …): the receipt says "Back in inbox" / "Unstarred" accordingly. */
      kind: ActionKind;
      /** Voice: the undo-stack entry that was reversed. */
      undoId?: string;
      /** The emails that came back. */
      threadIds?: string[];
      /**
       * true: it was the email just left, and it is in focus again (focus / navigate /
       * item follow; the card re-enters from the top). false: it went back into the
       * queue right after the current email; the focus did not move.
       */
      refocused?: boolean;
    }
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
  | { type: 'speak'; text: string; kind: SpeakKind; ref?: SpeakRef; label?: string; earcon?: Earcon }
  /**
   * The card for the email that is (now) in focus — emitted with every focus change,
   * BEFORE that email's intro, so the screen can show sender/subject at once (§9).
   */
  | { type: 'item'; header: ItemHeader }
  /** A standing voice preference was saved (set_voice_preference / settings); show "Saved: … · Edit". */
  | { type: 'preference_saved'; label: string; style: VoiceStyle }
  /** The user said "I'm not looking" / "I'm looking": switch the client's attention mode (§9.4). */
  | { type: 'attention'; mode: AttentionMode }
  /**
   * Start reading (docs/VOICE-UX.md §9, §16.5): the client plays `plan` from
   * `startAt` and owns playback from here (pause, resume, repeat, skip, speed),
   * reporting its place in `voice.reading` on every turn. 'tool' = a new read;
   * 'resume' = continue from a reported place. Nothing about the read is ever
   * a `speak` event, and read audio is never the agent's interrupted reply.
   */
  | { type: 'reading'; plan: ReadPlan; startAt: ReadPlace; reason: 'tool' | 'resume' }
  /** Server timings of this turn (Settings → Agent activity; the client adds its own). */
  | { type: 'turn_metrics'; metrics: ServerTurnMetrics }
  | { type: 'turn_done' };

/**
 * `ack`: the confirmation of a completed action, ABOUT the thread acted on (ref.threadId),
 * emitted right after the action is recorded. Its text may be '' when `earcon` is set
 * (sound only — Brief mode). Always its own segment: never shares a caption or a TTS
 * utterance with the next email's `intro` (§9.2). Ephemeral (dock caption), like `canned`.
 * `intro`: the line that introduces the email in ref.threadId ("From Maya Chen — …");
 * for a latest message of ≤ 60 words the text after the first " — " is its body verbatim.
 * `email`: legacy read-aloud paragraphs (voice reads now arrive as a `reading` plan).
 */
export type SpeakKind = 'email' | 'draft' | 'intro' | 'canned' | 'ack';

/** Short non-speech sounds (≤ 250 ms, distinguishable, always paired with a visual). */
export type Earcon = 'done' | 'snooze' | 'sent' | 'undo' | 'error';

/** Is the user looking at the screen, or listening only (screen off / app in background)? */
export type AttentionMode = 'screen' | 'eyes-free';

/** What a card needs to render an email before (or without) the full thread. */
export interface ItemHeader {
  threadId: string;
  /** Sender of the latest sent/received message (drafts excluded). */
  from: { name?: string; email: string };
  subject: string;
  /** Epoch ms of the latest message. */
  date: number;
  snippet: string;
  /** Sent/received messages (unsent drafts not counted). */
  messageCount: number;
  unread: boolean;
  starred: boolean;
  hasAttachments: boolean;
  /** Position in the queue being walked (1-based index), when there is one. */
  position?: { index: number; total: number };
  /** Id of the latest sent/received message (what "read it" reads; what the intro is about). */
  latestMessageId: string;
  /** Has the INBOX label (false: archived or snoozed → "Archived · Move to inbox"). */
  inInbox: boolean;
  /** Words of the latest message as reader text. ≤ 60: no gist line, the intro reads it verbatim. */
  wordCount?: number;
  /** One-line gist of the latest message (cached intro without its "From …" prefix), when known. */
  gist?: string;
  /** Inbox brief category, when the brief covers this thread. */
  category?: 'needs_you' | 'fyi' | 'noise';
  /** The latest message has a List-Unsubscribe header. */
  hasUnsubscribe?: boolean;
  /** An unsent draft exists for this thread (in Gmail or on screen). */
  hasDraft?: boolean;
  /** Images in the latest message; with wordCount 0 the card shows "N images · Original" instead of Read. */
  imageCount?: number;
}

/**
 * Standing preferences about how the voice agent talks (users/{uid}/settings/voiceStyle).
 * Written by the `set_voice_preference` tool or the settings UI; read by the code that
 * speaks canned lines AND by the prompt, so "don't say the title" is obeyed everywhere.
 */
export interface VoiceStyle {
  /**
   * auto  — screen: sound only for the email in focus; listening: one word ("Archived.");
   *         name the email only when it is not the one being discussed.
   * silent — sound only (still says snooze times, batch counts, errors and disambiguation).
   * short — one word always ("Archived.").
   * named — name the email ("Archived Parth's email.").
   */
  confirmations: 'auto' | 'silent' | 'short' | 'named';
  /** auto — screen: who + gist; listening: "Next, from …" + gist. short — gist only. full — adds the subject. */
  intros: 'auto' | 'short' | 'full';
  /** Free-form standing instructions in the user's words (≤ 12 × ≤ 200 chars). */
  instructions: string[];
  updatedAt?: number;
}

export const DEFAULT_VOICE_STYLE: VoiceStyle = { confirmations: 'auto', intros: 'auto', instructions: [] };

/**
 * Buttons and keys on a voice card — deterministic, the same tools as the brain. They
 * arrive as `card_action` event turns through /api/agent/turn under the session lock
 * (docs/VOICE-UX.md §16.6a), each with its explicit threadId; `undo` reverses the
 * undo-stack entry `undoId` (the latest when absent — while a send is pending, the
 * send); `send` / `discard_draft` are the draft's Send / Discard buttons (a tap is the
 * user's own decision: the send gate is open). undo_send keeps its fast path
 * (/api/agent/action).
 */
export type CardActionKind = 'archive' | 'snooze' | 'star' | 'unstar' | 'move_to_inbox' | 'skip' | 'previous' | 'read' | 'read_draft' | 'undo' | 'send' | 'discard_draft';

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
  /** Emit a UI event to the screen (the SSE stream of the turn). */
  emit: (event: UIEvent) => void;
  /**
   * Speak a line the model did not write (voice: a `speak` event; text: assistant
   * text) and record it as what the agent said this turn. An `ack` may have text ''
   * when it has an earcon (sound only). Set by the turn loop; absent for button
   * actions outside a turn (/api/agent/action), which then say nothing.
   */
  say?: (line: { text: string; kind: SpeakKind; ref?: SpeakRef; earcon?: Earcon }) => void;
  /** Voice: looking at the screen (Brief) or listening only (Full), as the client reported it for this turn. */
  attention?: AttentionMode;
  /** Voice: the user's standing preferences about how the agent talks (speech-policy.ts reads them). */
  voiceStyle?: VoiceStyle;
  /**
   * Voice: the email whose card was on screen when the user started speaking, when it is
   * not the focus ("it" / "this" mean that one — docs/VOICE-UX.md §16.6b). Cleared as soon
   * as a tool moves the focus in this turn.
   */
  pronounThreadId?: string;
  /** Voice: the client reader's place, as reported with this turn (`voice.reading`). */
  reading?: ReadingReport;
  /** Set by update_draft in this turn: the draft before the edit (read_draft_aloud then says only what changed). */
  draftRevision?: { before: EmailDraft };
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
  /**
   * The SEND GATE (set by code, never by the model): true only when the user's
   * own words in THIS turn ask to send — an explicit "send it", or "yes" to the
   * app's literal send question — or the user pressed Send. send_email arms
   * nothing without it.
   */
  sendAuthorized?: boolean;
}

export interface ToolResult {
  /** Text returned to the model as the tool result. Keep it short and factual. */
  content: string;
  /** If true the loop stops calling the model after this tool (e.g. navigation handled). */
  endTurn?: boolean;
  /**
   * Canned line that finishes the turn without another model call (docs/VOICE-V3.md §6.2),
   * e.g. "Archived — Klarna promo. Next: …". The model loop honours it only together with
   * `endTurn`: it emits `speak {kind:'canned'}` and records it as the assistant's words.
   * The reflex layer (no model) always speaks it.
   */
  spoken?: string;
  /**
   * Voice: the email that came into focus and the line that introduces it. Spoken
   * as its own `speak {kind:'intro'}` segment after tool_finished (never joined to
   * the ack or to `spoken`). Honoured with `endTurn`, like `spoken`.
   */
  intro?: { threadId: string; text: string };
  /** A failure that may pass on a second try (Gmail refused or timed out); the client may re-send it. */
  retryable?: boolean;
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

/**
 * A send can be undone until a committer has claimed it. The clock is NOT the
 * authority: the client may hold the commit past `commitAt` while the agent is
 * still speaking, and only the commit transaction knows when it is too late.
 */
export function sendIsPending(pending: PendingSend | undefined | null): pending is PendingSend {
  return !!pending && !pending.committing;
}

export const SEND_UNDO_WINDOW_MS = 5_000;
/** Text mode's undo window for archive / star / snooze / move / batch (the banner). Voice uses the undo stack below. */
export const ACTION_UNDO_WINDOW_MS = 5_000;
/** Voice undo stack (docs/VOICE-UX.md §11): at most this many reversible actions … */
export const UNDO_STACK_MAX = 10;
/** … each at most this old. */
export const UNDO_STACK_MAX_AGE_MS = 600_000;
