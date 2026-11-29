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
  queueSource: 'folder' | 'priority' | 'voice' | 'results';
  /**
   * Voice queue only: ids in `queue` that were handled this session (archived,
   * snoozed). They stay in `queue` — flagged, not removed — so "previous" and
   * "undo" can find them; "next" skips them. "N to go" = unhandled entries after `index`.
   */
  handled?: string[];
  /**
   * What fills the card area (docs/VOICE-TOOLS.md §3.5, §4.3, §14.2). Absent = derived:
   * 'email' with a threadId, else 'inbox'. 'results' = a results card (`resultsId`);
   * 'page' = a page card opened from a web result. Server-owned: client focus
   * patches cannot set it (§14.16).
   */
  subject?: 'inbox' | 'email' | 'results' | 'page';
  /**
   * The results set this focus belongs to: the results card itself (subject
   * 'results'), or a result opened from it (queueSource 'results' — the queue is
   * that set's thread ids and the stepper reads "2 of 3 results").
   */
  resultsId?: string;
  /**
   * The levels "back" returns to, oldest first, at most FOCUS_STACK_MAX
   * (email → results → result → page). "Back" pops the last one; with an empty
   * stack "back" is the previous email. Server-owned (§14.16).
   */
  stack?: Array<Omit<SessionFocus, 'stack'>>;
}

/** Levels kept on SessionFocus.stack (docs/VOICE-TOOLS.md §14.2). */
export const FOCUS_STACK_MAX = 4;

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
  /**
   * "Remind me if no reply" said while the send is pending (docs/VOICE-TOOLS.md §13.18, §14.10):
   * the pending row reads "Sending to Parth · reminder Mon · Undo". The committer writes the
   * follow-up after the send succeeds; cancelling the send cancels it; "undo" removes it first.
   */
  followUp?: { dueAt: number; label: string; tz?: string };
}

export type UndoableActionKind =
  | 'archive'
  | 'move_to_inbox'
  | 'star'
  | 'unstar'
  | 'snooze'
  | 'unsnooze'
  | 'batch'
  | 'label'
  | 'unlabel'
  | 'follow_up'
  | 'mark_read'
  | 'mark_unread'
  | 'unsubscribe';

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
  /**
   * A web page or web results entered this segment (docs/VOICE-TOOLS.md §14.13): every
   * mail-changing call the model makes is held to the user's own words until the segment rolls over.
   */
  webTainted?: boolean;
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
  /**
   * 'send' / 'read': the app's literal questions. 'action': an offer recorded by
   * CODE when it was made (docs/VOICE-TOOLS.md §13.4) — "Also archive the other
   * 6 from Klarna?" — which a bare "yes" (or the offer's button) runs as `action`.
   * Never inferred from the model's prose.
   */
  kind: 'send' | 'read' | 'action';
  /** kind 'action': what "yes" runs (exactly what the `offer` event's button sends). */
  action?: CardAction;
  /** kind 'action': the `offer` event's id (an `accept_offer` card action names it). */
  id?: string;
  /** kind 'action': the offer's words ("Archive the other 6 from Klarna"). */
  label?: string;
  /** kind 'action': the internal call "yes" runs when `action` is only `accept_offer` (no card action of its own). */
  run?: { tool: string; args: Record<string, unknown> };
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
  /**
   * One-click unsubscribes waiting their 10 s (docs/VOICE-TOOLS.md §13.2, §14.9), by id — several
   * may wait at once (newsletter triage). Written ONLY by transaction, guarded by id
   * (pending-unsubscribes.ts); the client commits each (POST /api/agent/commit-pending with its
   * id), a cron job is the backstop, "undo" cancels the newest pending item first.
   */
  pendingUnsubscribes?: Record<string, import('./tools/unsubscribe').PendingUnsubscribe>;
  /** The earliest commitAt among pendingUnsubscribes (the cron job's collection-group query). */
  pendingUnsubscribeDueAt?: number;
  /** What became of recent pending ids (a late commit or undo is answered truthfully: committed / cancelled / failed). */
  unsubscribeOutcomes?: Record<string, { status: 'committed' | 'cancelled' | 'failed'; at: number }>;
  /** @deprecated before C0.2: ONE pending unsubscribe (read as a one-entry map; moved into the map on the next write). */
  pendingUnsubscribe?: import('./tools/unsubscribe').PendingUnsubscribe;
  /** When this voice session first opened (a re-open of the same session is not a new session, §14.8). */
  voiceStartedAt?: number;
  /** The most recent mail results (docs/VOICE-TOOLS.md §3.3): refs for "the second one", "more", "back". */
  results?: import('./tools/results').StoredResults;
  /** The most recent web results (docs/VOICE-TOOLS.md §14.15): refs w1… kept in the session, not only the instance cache. */
  web?: import('./tools/web').StoredWeb;
  /** The web page on the page card (read_aloud page reads it). */
  page?: import('./tools/web').StoredPage;
  /** The most recently shown list (§14.4): ordinals and "open" mean it. */
  lastList?: { kind: 'mail' | 'web'; id: string; at: number };
  /** When the previous voice session started (users/{uid}.lastVoiceSessionAt as found on `open`): where "what's new" starts. */
  previousVoiceSessionAt?: number;
  /** One-off notices already shown in this session (e.g. "v2 uses Claude"). */
  noticesShown?: string[];
  /** What the agent's last spoken line rests on: "where does it say that?" points there (§12.7.1, C0.2). */
  lastHeard?: LastHeard;
  /** Emails introduced in this session, with the message they were introduced at (newest last, ≤ 100): a later arrival is a revisit (C0.2). */
  introduced?: Array<{ threadId: string; messageId: string }>;
}

/** The last line the user heard from the agent and its evidence (none: nothing to point to). */
export interface LastHeard {
  at: number;
  /** An AI summary of this email (the intro speak's `summary`): its sentences as indexed there / in `voice.summarySentence`. */
  summary?: { threadId: string; messageId: string; sentences: SummarySentence[] };
  /** An answer's (or a read-out passage's) evidence. */
  evidence?: Evidence[];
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
  /**
   * A tool run began (docs/VOICE-TOOLS.md T1, §13.16, §14.11). Emitted as soon as the
   * model STARTS writing the call (content_block_start), before its arguments are
   * complete — `label` is then the tool's generic label; a `tool_status` may refine it.
   * `callId` matches every later event of this run (tool_status / tool_finished).
   */
  | {
      type: 'tool_started';
      name: string;
      label: string;
      threadId?: string | null;
      /** The tool_use id (reflex and card actions get a generated one). Always set by this server. */
      callId?: string;
      /** The tool's `action` argument when it has one (mail_act archive, navigate open …). */
      action?: string;
      /** Full mode: the status as a spoken line ("One sec — searching the web."); the client speaks it at 3 s if nothing is playing (§13.15). */
      spokenLabel?: string;
      /** Changes nothing: the client need not wait for it, and a new turn cancels it (§14.11). */
      readOnly?: boolean;
    }
  /** Optional refinement of a running tool's label from its streamed arguments (§14.12). */
  | { type: 'tool_status'; callId: string; label: string }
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
      callId?: string;
      action?: string;
      /** A failure in words: what was not done ("archive Parth's email"); the client's "Couldn't …" line. */
      what?: string;
      /** T8: the run in human words for the Done list / Transcript ("Searched all mail: from Maya Chen, about “lab” → 3 results"). */
      trace?: string;
      /**
       * The call never ran and that is no failure: an earlier call of the step ended the turn or moved
       * the focus ("Not run"), or the T5 gate held it for the user's OK (summary "Needs your OK";
       * the model asks). With `ok: true` — the client shows no "Couldn't …" line for it.
       */
      skipped?: true;
      /**
       * VOICE-UX-V2 §10.19: one short lane line for what the run did to a document ("Updated the draft ·
       * Tuesday → Wednesday", "Found 3 from Maya") — never its content. Unspoken.
       */
      note?: string;
    }
  /** `webId`: the answer is about that `web_results` set (the client shows it in the answer sheet with its sources). */
  /**
   * `purpose` (VOICE-UX-V2 §10.19, §11.4):
   * - 'intro': the model step that introduces a newly focused email (the lane's "AI summary").
   * - 'ack': model words in a turn that already ran an action (a receipt, a draft …) that are only a
   *   short acknowledgement (≤ 6 words, no "?") — the client tints the receipt line while they are
   *   spoken and adds no AI turn. Only the FINAL event carries 'ack' (C0.2: deltas never do — words
   *   that start short may grow into an answer); 'intro' may ride on deltas. The final decides.
   * `evidence` (C0.2, final only, VOICE-UX-V2 §12.7.1): the passages an answer rests on, each an exact
   * substring of that message's reader text (the server drops a quote that is not one) — of the email
   * on screen or another. "Where does it say that?" right after this answer points at them; an
   * answer without evidence has nothing to point to.
   */
  | { type: 'assistant_text'; text: string; final: boolean; threadId?: string | null; webId?: string; purpose?: 'intro' | 'ack'; evidence?: Evidence[] } // streamed spoken/written reply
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
  /**
   * `summary` (VOICE-UX-V2 §12.7.1–2), on an `intro` that speaks an email's AI summary: the
   * summary with, per sentence, its exact character range in `text` (`spans[i]` ↔ `sentences[i]`;
   * the "From Maya —" prefix is outside every span) — the client tints sentence by sentence and
   * knows which pointer belongs to the sentence being heard.
   * Revisits (C0.2): an email already introduced in this session and unchanged since (previous, back,
   * reopen, a queue tap, a reload) is never introduced again — Full speaks ONE `canned` line with
   * `ref.threadId` ("Back to Maya Chen’s email — Lab update."), Brief says nothing.
   */
  | { type: 'speak'; text: string; kind: SpeakKind; ref?: SpeakRef; label?: string; earcon?: Earcon; summary?: SpokenSummary }
  /**
   * "Where does it say that?" / a tap on a summary sentence answered by the server (§12.7.1):
   * show the email scrolled to `quote` (an exact substring of that message's reader text) and mark
   * it (white 14 %, not cyan). It points at the evidence of the LAST LINE HEARD (C0.2): a summary
   * sentence (`sentence`: the one it is the pointer of; from 'summary') or an answer's evidence
   * (from 'answer'; `threadId` may be another email than the one on screen — open it to show the
   * passage). Nothing heard has evidence: no event, the agent says there is nothing to point to.
   */
  | { type: 'passage'; threadId: string; messageId?: string; quote: string; sentence?: number; from?: 'summary' | 'answer' }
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
  /**
   * 'intro' (VOICE-UX-V2 §10.12, §11.2): a short email (≤ 60 words) introduced by being read — `lead`
   * ("From Maya —") is spoken first as part of the read; the email is tinted in place (no reading view).
   */
  | { type: 'reading'; plan: ReadPlan; startAt: ReadPlace; reason: 'tool' | 'resume' | 'intro'; lead?: string }
  /** Mail search results / a catch-up (docs/VOICE-TOOLS.md §3.5, §14.8): the results card, or a queue walked one email at a time. */
  | { type: 'results'; results: MailResults }
  /** The results card `id` closed ("✕ Close search", back past it, a new search replaced it). */
  | { type: 'results_closed'; id: string }
  /**
   * A web search (§4.3, §13.24, §14.14): `results` = the top 2–3 sources by rank (the
   * sources row). `aboutThreadId` = the email the question was about (a note in its
   * card), null = unrelated (the answer sheet). The answer follows as assistant_text with `webId: id`.
   */
  | { type: 'web_results'; id: string; query: string; aboutThreadId: string | null; results: WebSource[] }
  /** A web page opened from a source (focus subject 'page'): read it with the reader (`reading` with plan.source 'page'). */
  | { type: 'page'; page: PageView }
  /**
   * The offer primary (§13.4, §14.9): "Also archive 6 from Klarna". A tap sends
   * `cardAction` exactly as given; a bare "yes" next turn runs the same thing.
   * `null` withdraws the standing offer.
   */
  | { type: 'offer'; offer: { id: string; label: string; cardAction: CardAction } | null }
  /**
   * A delayed action shown pinned in the outcome slot like a pending send (§13.2, §14.9):
   * "Unsubscribing from Klarna · Undo" (+ "Also archive 6"). Undo = card_action
   * {kind:'undo', undoId: pending.id} (or voice "undo": pending items first, §14.1).
   * The send_* events stay as they are for sends.
   */
  /** A pending item, or the same id again with a new commitAt (a commit that will be retried); several may be pending at once. */
  | { type: 'pending_action'; pending: PendingActionView }
  /** It went through (silently: no speech, §14.9). */
  | { type: 'pending_committed'; id: string; kind: PendingActionKind }
  /** It was stopped (undo) — nothing happened. */
  | { type: 'pending_cancelled'; id: string; kind: PendingActionKind }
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
  /**
   * The AI summary of what is new in this thread for Greg (VOICE-UX-V2 §12.7.1–2), when one is
   * known (the cached intro). The same object the `intro` speak carries in `summary` when spoken.
   */
  summary?: EmailSummary;
  /** What Greg has seen of this thread (revisit, one-line intros; §12.3 G, §12.7.2, §12.7.5). */
  readState?: ThreadReadState;
}

/**
 * One sentence of an AI summary and the passage it rests on: `quote` is an exact substring of
 * message `messageId`'s reader text (the read plan's / the rendered body's words; the server
 * drops a pointer whose quote is not one, after normalizing whitespace, quotes and dashes).
 */
export interface SummarySentence {
  text: string;
  quote?: string;
  messageId?: string;
}

/** A passage an answer rests on (assistant_text.evidence, C0.2): `quote` is an exact substring of message `messageId`'s reader text. */
export interface Evidence {
  threadId: string;
  messageId?: string;
  quote: string;
}

/** An email's AI summary, triage first: what is asked of Greg and by when, then the facts. */
export interface EmailSummary {
  /** 1–3 sentences, spoken as written (≤ SUMMARY_MAX_WORDS together); numbers, dates and names copied verbatim. */
  sentences: SummarySentence[];
  /** One line: the ask (and its deadline) for the collapsed chip; absent for FYI / noise. */
  ask?: string;
  /** The summarizer's judgement (the summary block's label "AI summary · needs you"). */
  category?: 'needs_you' | 'fyi' | 'noise';
  /**
   * 'latest' — the latest message (a new thread, or nothing read before it); 'new' — only what is
   * new since Greg last read the thread (`newCount` messages since `since`); 'seen' — Greg has read
   * it all: a one-line intro (one sentence).
   */
  scope: 'latest' | 'new' | 'seen';
  newCount?: number;
  since?: number;
  /** The latest message it describes (a newer message makes it stale). */
  messageId: string;
}

/** `EmailSummary` as spoken in a `speak` event: `spans[i]` = `[start, end)` of `sentences[i].text` in the speak text. */
export interface SpokenSummary extends EmailSummary {
  spans: Array<[number, number]>;
}

/**
 * Read state (Gmail's per-message UNREAD labels; docs: intro-text.ts newSinceRead): `seen` — no
 * message is unread; `newCount` — unread messages from others after Greg's last read / reply;
 * `lastReadAt` — the newest message he has read or written (epoch ms).
 */
export interface ThreadReadState {
  seen: boolean;
  newCount: number;
  lastReadAt?: number;
}

// ---------------------------------------------------------------------------
// Tools layer (docs/VOICE-TOOLS.md §14 "Final contract")
// ---------------------------------------------------------------------------

/** `search_mail`'s input (structured: the model never writes Gmail syntax, §3.1). */
export interface MailQuery {
  /** A name or address as the user said it ("Maya", "the dean"); resolved by the server. */
  person?: string;
  direction?: 'from' | 'to' | 'any';
  /** Topic words ("the lab", "rubric"). */
  about?: string;
  /** A spoken span ("last month", "since Monday") or explicit dates (YYYY-MM-DD, the user's time zone). */
  when?: { phrase: string } | { after?: string; before?: string };
  where?: 'inbox' | 'all' | 'sent' | 'archive' | 'spam_trash' | `label:${string}`;
  has?: Array<'attachment' | 'pdf' | 'link'>;
  unread?: boolean;
  starred?: boolean;
  /** Only when the user dictates Gmail operators. */
  raw_query?: string;
  /** 'find' ends the turn with the code-written line; 'answer' lets the model answer over the rows (§13.12). */
  intent?: 'find' | 'answer';
}

/** Where a result lives; 'this' = it is the email on screen (§9.8). */
export type ResultBadge = 'inbox' | 'archived' | 'sent' | 'spam' | 'trash' | 'this';

export interface ResultRow {
  /** Short handle the model and the user use: 'r1', 'r2' … */
  ref: string;
  threadId: string;
  /** The matching message (what the row shows). */
  messageId: string;
  from: { name?: string; email: string };
  /** Epoch ms of the matching message. */
  date: number;
  subject: string;
  /** Code-written short label from the subject (Re:/Fwd:/[tags] stripped, ~5 words) — Full mode speaks it (§14.6). */
  label: string;
  snippet: string;
  messageCount: number;
  unread: boolean;
  hasAttachments: boolean;
  badges: ResultBadge[];
}

export interface MailResults {
  id: string;
  /** 'catch_up' = "what's new since …" (§14.8): same card, `since` set, needs-you first. */
  kind: 'search' | 'catch_up';
  /** kind 'catch_up': epoch ms of the start of the span. */
  since?: number;
  /** Human filter line: "Maya Chen · “lab” · all mail · 3". */
  filterLine: string;
  query: MailQuery;
  /** ≤ 8 rows on screen (≤ 20 refs kept for a queue). */
  rows: ResultRow[];
  /** Gmail's estimate of all matches ("About 40"). */
  total: number;
  hasMore: boolean;
  /** The top row is a clear winner (it was opened; the card's primary is Open). */
  confident: boolean;
  /** The one relaxation applied to find these, in words ("dropped “last month”"). */
  relaxed?: string;
  /** 'card' = the results card is shown; 'queue' = the rows are walked one email at a time (Full, ≥ 4 hits; catch-up). */
  mode: 'card' | 'queue';
  /** Epoch ms. */
  at: number;
}

export interface WebSource {
  /** 'w1', 'w2' … ("open the second one"). */
  ref: string;
  title: string;
  /** Display host ("nws.gov"). */
  host: string;
  url: string;
  /** Published / updated, ISO date when the provider gives one. */
  date?: string;
}

export interface PageView {
  /** The web source it was opened from ('w2'). */
  ref: string;
  url: string;
  host: string;
  title: string;
  date?: string;
  /** Reading time at normal speed. */
  minutes: number;
  /** The reader text (plan.source 'page'; plan.threadId is the page id `page:<ref>`). */
  plan: ReadPlan;
  /** The page could not be read (paywall, empty extract): the card shows the search snippet instead. */
  extractFailed?: boolean;
}

export type PendingActionKind = 'unsubscribe';

/** A delayed action as the outcome slot shows it. */
export interface PendingActionView {
  id: string;
  kind: PendingActionKind;
  /** The email it came from. */
  threadId: string;
  /** "Unsubscribing from Klarna". */
  label: string;
  /** Epoch ms when it commits (the client commits then; a cron job is the backstop). */
  commitAt: number;
  /** "Also archive 6": the other inbox emails from that sender (the offer made at command time). */
  alsoArchive?: number;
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
export type CardActionKind =
  | 'archive'
  | 'snooze'
  | 'star'
  | 'unstar'
  | 'move_to_inbox'
  | 'skip'
  | 'previous'
  | 'read'
  | 'read_draft'
  | 'undo'
  | 'send'
  | 'discard_draft'
  /** A results row (`resultsId` + `ref`), or a web source (`ref` 'w2': opens the page). */
  | 'open_result'
  /** "More" on the results card (`resultsId`). */
  | 'results_more'
  /** "✕ Close search" (`resultsId`): back to where the user was. */
  | 'close_results'
  /** The card's Unsubscribe (a tap passes the word gate: it is the user's own decision). */
  | 'unsubscribe'
  /** "Remind me if no reply" (`option` / `customDate` = when). */
  | 'follow_up'
  /** The offer primary when it has no card action of its own (`ref` = the offer id). */
  | 'accept_offer'
  /** Up one level (the focus stack), else the previous email. */
  | 'back'
  /**
   * Archive these rows of a results set at once (`resultsId` + `refs`): the catch-up's FYI row
   * "Archive all". The tap is the user's decision (the rows on screen are the preview): one
   * batch on the undo stack, one receipt ("✓ Archived 4 · Undo").
   */
  | 'archive_rows';

export interface SpeakRef {
  threadId?: string;
  messageId?: string;
  /** 0-based paragraph index within the message/draft, and the total. */
  part?: number;
  parts?: number;
  /**
   * The results set this line speaks about (docs/VOICE-TOOLS.md §3.5): the count line ("Three
   * from Maya about the lab.", "best match first", "Since 9: …") carries it alone; a line about
   * one row (a Full label, the intro of the result opened or walked to) also carries `row`.
   */
  resultsId?: string;
  /** That row's ref ('r2'): the client moves the T1 bar to it while the line plays. */
  row?: string;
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
  /** The mail backend tools use (mail-backend.ts mailOf): REST by default; tests inject a fake. */
  mail?: import('./mail-backend').MailBackend;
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
  /** Voice: the summary sentence the user last heard or tapped (`voice.summarySentence`). */
  summarySentence?: { threadId: string; sentence: number };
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
  /** The `spoken` line is about a results set or one of its rows (SpeakRef.resultsId / row). */
  spokenRef?: SpeakRef;
  /** The passages the `spoken` line rests on (it reads one out): "where does it say that?" points there again. */
  spokenEvidence?: Evidence[];
  /** More canned lines after `spoken`, each its own speak segment with its own ref (one per row spoken about). */
  lines?: Array<{ text: string; ref?: SpeakRef }>;
  /** A failure that may pass on a second try (Gmail refused or timed out); the client may re-send it. */
  retryable?: boolean;
  /** A failure in words: what was not done ("archive Parth's email") — tool_finished.what. */
  what?: string;
  /** T8: the run in human words for the Done list ("Searched all mail: from Maya Chen → 3 results") — tool_finished.trace. */
  trace?: string;
  /** The lane note of what the run did to a document ("Updated the draft · Tuesday → Wednesday") — tool_finished.note (notes.ts). */
  note?: string;
}

export interface AgentTool<Args = Record<string, unknown>> {
  name: string;
  description: string;
  input_schema: JSONSchema;
  /** Shown on screen while running, e.g. "Searching emails…" */
  statusLabel: string | ((args: Args) => string);
  /** The label while the arguments are still being written (tool_started from the stream); default: a string statusLabel, else "Working…". */
  startLabel?: string;
  /** Modes in which the tool is offered (default: both). */
  modes?: AgentMode[];
  execute: (ctx: AgentContext, args: Args) => Promise<ToolResult>;
  /**
   * Changes nothing (docs/VOICE-TOOLS.md T3, §14.11): leading read-only calls of a step
   * run together, a new turn cancels them, and the client need not wait for them.
   */
  readOnly?: boolean;
  /** Changes mail: offered with `strict: true` (the arguments always match the schema). */
  strict?: boolean;
  /** Full mode: the status as a line the client may speak at 3 s ("One sec — searching the web."). */
  spokenLabel?: string | ((args: Args) => string);
  /**
   * A v2 facade (tools/v2.ts): the internal call this call stands for. The loop runs
   * that call; code keyed by tool names uses the internal name.
   */
  route?: (args: Args, ctx?: { session?: AgentSession; tz?: string }) => { name: string; args: Record<string, unknown> };
  /** Code-only: run by reflexes, card actions and offers, never offered to the model. */
  internal?: boolean;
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
/** How long a pending unsubscribe waits before it commits (VOICE-TOOLS §13.2). */
export const UNSUBSCRIBE_UNDO_WINDOW_MS = 10_000;
/** Text mode's undo window for archive / star / snooze / move / batch (the banner). Voice uses the undo stack below. */
export const ACTION_UNDO_WINDOW_MS = 5_000;
/** Voice undo stack (docs/VOICE-UX.md §11): at most this many reversible actions … */
export const UNDO_STACK_MAX = 10;
/** … each at most this old. */
export const UNDO_STACK_MAX_AGE_MS = 600_000;
