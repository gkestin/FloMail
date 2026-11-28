/**
 * Conversation memory for the brain (docs/VOICE-V3.md §6.6). Pure: no I/O.
 *
 * A session keeps
 *  - `receipts`: one code-written text block per closed thread (append-only), and
 *  - `segment`:  the turns of the thread in focus, stored exactly as they are
 *                sent to the model, so the request prefix is byte-identical
 *                from turn to turn and the prompt cache keeps hitting.
 *
 * Nothing here ever rewrites what was already sent, except at a turn start:
 * `rollSegment` folds a closed thread into its receipt (+ transcript text for
 * the session log) and `maskOldToolResults` / `trimSegment` are the budget
 * valve for a segment that grew too large.
 */
import type { EmailDraft } from '@/types';
import type {
  AgentSession,
  HistoryMessage,
  HistoryToolCall,
  LedgerEntry,
  SegmentBlock,
  SegmentMessage,
  SessionReceipt,
  SessionSegment,
} from './types';
import { asData, clipText } from './text';

/** First words of the block that carries a thread's content. */
export const OPENED_PREFIX = 'THREAD OPENED';
/** First characters of the per-turn state block. */
export const STATE_PREFIX = '<state>';
export const MAX_RECEIPTS_IN_PROMPT = 80;
/** Receipts beyond the cap are dropped in steps, so the cached prefix survives most compactions. */
const RECEIPT_DROP_STEP = 20;
export const SEGMENT_TOKEN_BUDGET = 8_000;
/** Above this the oldest exchanges of the open thread are folded into a receipt as well. */
export const SEGMENT_HARD_TOKEN_CAP = 24_000;
const CHARS_PER_TOKEN = 3.5;
const MASK_MIN_CHARS = 1_000;
const KEEP_EXCHANGES = 2;
export const SENT_TEXT_MAX_CHARS = 600;
const LOG_CHUNK_CHARS = 4_000;
const INTERRUPTED_MARK = ' [interrupted]';

export function textBlock(text: string): SegmentBlock {
  return { type: 'text', text };
}

export function emptySegment(threadId: string | undefined, now: number): SessionSegment {
  return { threadId, openedAt: now, messages: [] };
}

// ---------------------------------------------------------------------------
// Appending (the only way a segment grows)
// ---------------------------------------------------------------------------

function lastMessage(segment: SessionSegment): SegmentMessage | undefined {
  return segment.messages[segment.messages.length - 1];
}

function toolUseIds(message: SegmentMessage | undefined): string[] {
  if (!message || message.role !== 'assistant') return [];
  return message.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
}

/**
 * Every tool_use must be answered. A turn that died between the model's
 * tool_use and our tool_result leaves one dangling: answer it before anything
 * else is appended.
 */
export function repairDanglingToolUse(segment: SessionSegment): void {
  const last = lastMessage(segment);
  const ids = toolUseIds(last);
  if (!ids.length) return;
  segment.messages.push({
    role: 'user',
    content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: '(interrupted — no result)', is_error: true })),
  });
}

/** Adds user content; merges into a trailing user message (tool results or an unanswered turn) to keep roles alternating. */
export function appendUserBlocks(segment: SessionSegment, blocks: SegmentBlock[]): void {
  if (!blocks.length) return;
  repairDanglingToolUse(segment);
  const last = lastMessage(segment);
  if (last?.role === 'user') last.content.push(...blocks);
  else segment.messages.push({ role: 'user', content: [...blocks] });
}

/** Records one model step (or a canned line). Returns the message index, or -1 when there was nothing to record. */
export function appendAssistant(segment: SessionSegment, text: string, toolCalls: HistoryToolCall[] = []): number {
  const content: SegmentBlock[] = [];
  if (text.trim()) content.push(textBlock(text));
  for (const call of toolCalls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
  if (!content.length) return -1;
  const last = lastMessage(segment);
  if (last?.role === 'assistant' && !toolUseIds(last).length && !toolCalls.length) {
    // Two spoken lines in a row (canned line after a canned line): one assistant message.
    last.content.push(textBlock(text));
    return segment.messages.length - 1;
  }
  segment.messages.push({ role: 'assistant', content });
  return segment.messages.length - 1;
}

export interface ToolOutcome {
  id: string;
  content: string;
  isError: boolean;
}

/** One user message answering the previous assistant message's tool calls; `extra` text blocks follow the results. */
export function appendToolResults(segment: SessionSegment, outcomes: ToolOutcome[], extra: SegmentBlock[] = []): number {
  const results: SegmentBlock[] = outcomes.map((o) =>
    o.isError
      ? { type: 'tool_result', tool_use_id: o.id, content: o.content || '(no output)', is_error: true }
      : { type: 'tool_result', tool_use_id: o.id, content: o.content || '(no output)' },
  );
  segment.messages.push({ role: 'user', content: [...results, ...extra] });
  return segment.messages.length - 1;
}

// ---------------------------------------------------------------------------
// Thread-opened block
// ---------------------------------------------------------------------------

function isOpenedBlock(block: SegmentBlock): boolean {
  return block.type === 'text' && block.text.startsWith(OPENED_PREFIX);
}

function isStateBlock(block: SegmentBlock): boolean {
  return block.type === 'text' && block.text.startsWith(STATE_PREFIX);
}

/** True when the segment already starts with its thread's content. */
export function hasOpenedBlock(segment: SessionSegment): boolean {
  const first = segment.messages[0];
  return !!first && first.role === 'user' && first.content.some(isOpenedBlock);
}

/**
 * Puts the thread block at the very start of a segment that already has
 * messages (carried over from a mid-turn move, a migrated v2 history, or a
 * trimmed segment). An empty segment gets it with its first user message instead.
 */
export function insertOpenedBlock(segment: SessionSegment, block: SegmentBlock, note: string): void {
  const first = segment.messages[0];
  if (first?.role === 'user' && first.content[0]?.type !== 'tool_result') {
    first.content.unshift(block);
    return;
  }
  segment.messages.unshift({ role: 'user', content: [block, textBlock(note)] });
}

// ---------------------------------------------------------------------------
// Barge-in
// ---------------------------------------------------------------------------

/** The part of `full` the user heard, given everything the client says was spoken in that reply. */
function heardPart(full: string, spoken: string): string {
  const said = spoken.trim();
  if (!said) return '';
  if (full.startsWith(said)) return said;
  for (let k = Math.min(full.length, said.length); k > 0; k--) {
    if (said.endsWith(full.slice(0, k))) return full.slice(0, k);
  }
  return said.length < full.length ? said : full;
}

/**
 * The previous reply was cut off (docs/VOICE-V3.md §3.6): the last assistant
 * message becomes what was actually heard + " [interrupted]". Only the tail
 * message is touched — it has never been sent to the model as input, so the
 * cached prefix is unaffected. Returns 'noted' when the turn ended with a
 * read-aloud (nothing of the model's to rewrite; the state block says so) and
 * 'none' when the whole reply had been spoken.
 */
export function applyInterruption(segment: SessionSegment, spokenText: string): 'rewritten' | 'noted' | 'none' {
  const last = lastMessage(segment);
  if (!last || last.role !== 'assistant' || toolUseIds(last).length) return 'noted';
  const texts = last.content.filter((b): b is Extract<SegmentBlock, { type: 'text' }> => b.type === 'text');
  if (!texts.length) return 'noted';
  const full = texts.map((b) => b.text).join(' ');
  if (full.endsWith(INTERRUPTED_MARK)) return 'rewritten';
  const heard = heardPart(full, spokenText);
  if (heard === full) return 'none'; // everything was spoken: nothing to cut
  last.content = [textBlock(`${heard}${INTERRUPTED_MARK}`.trim())];
  return 'rewritten';
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

export function formatClock(at: number, tz?: string): string {
  const opts: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
  try {
    return new Date(at).toLocaleTimeString('en-US', { ...opts, timeZone: tz || 'UTC' });
  } catch {
    return new Date(at).toLocaleTimeString('en-US', { ...opts, timeZone: 'UTC' });
  }
}

/** Exact text of a sent/queued email as kept in a ledger entry and a receipt. */
export function clipSentText(body: string): string {
  return clipText(body.trim(), SENT_TEXT_MAX_CHARS);
}

export interface SegmentPart {
  threadId?: string;
  openedAt: number;
  from?: string;
  subject?: string;
  messages: SegmentMessage[];
}

function failureLines(messages: SegmentMessage[]): string[] {
  const failures = messages
    .flatMap((m) => m.content)
    .filter((b): b is Extract<SegmentBlock, { type: 'tool_result' }> => b.type === 'tool_result')
    .filter((b) => b.is_error || b.content.startsWith('ERROR:'))
    .map((b) => `- FAILED: ${clipText(b.content.replace(/^ERROR:\s*/, ''), 200)}`);
  return failures.slice(-3);
}

function entryLine(entry: LedgerEntry, tz?: string): string {
  const exact = entry.detail ? `\n  Exact text: "${asData(entry.detail)}"` : '';
  return `- ${formatClock(entry.at, tz)} ${entry.label}${exact}`;
}

/**
 * The receipt of a closed part: who, what, and exactly what happened, written
 * from the ledger (one line per action with its time; sent text verbatim) and
 * the failed tool results. Never model-written. Null when there is nothing to
 * remember (a list view where nothing was done).
 */
export function writeReceipt(part: SegmentPart, entries: LedgerEntry[], closedAt: number, tz?: string): SessionReceipt | null {
  const lines = [...entries.map((e) => entryLine(e, tz)), ...failureLines(part.messages)];
  if (!part.threadId && !lines.length) return null;
  const span = `${formatClock(part.openedAt, tz)}–${formatClock(closedAt, tz)}`;
  const header = part.threadId
    ? `Thread ${part.threadId} — ${part.from || 'unknown sender'}: "${part.subject || '(no subject)'}" — on screen ${span}`
    : `List view (no email open) ${span}`;
  const body = lines.length ? lines.join('\n') : '- Nothing was done to it (viewed only).';
  return { threadId: part.threadId, at: closedAt, text: `${header}\n${body}` };
}

/** The receipts shown to the model: at most MAX_RECEIPTS_IN_PROMPT, dropped from the front in steps. */
export function receiptsForPrompt(receipts: SessionReceipt[]): SessionReceipt[] {
  if (receipts.length <= MAX_RECEIPTS_IN_PROMPT) return receipts;
  const overflow = receipts.length - MAX_RECEIPTS_IN_PROMPT;
  const drop = Math.ceil(overflow / RECEIPT_DROP_STEP) * RECEIPT_DROP_STEP;
  return receipts.slice(drop);
}

// ---------------------------------------------------------------------------
// Transcript text for the session log
// ---------------------------------------------------------------------------

function transcriptLine(role: SegmentMessage['role'], block: SegmentBlock): string | null {
  if (block.type === 'tool_use') return `Assistant → ${block.name}(${clipText(JSON.stringify(block.input), 300)})`;
  if (block.type === 'tool_result') return `Result: ${clipText(block.content, 600)}`;
  if (isStateBlock(block)) return null;
  if (isOpenedBlock(block)) return '[email opened on screen]';
  return `${role === 'user' ? 'User' : 'Assistant'}: ${block.text}`;
}

/** Verbatim, searchable text of a run of messages (state blocks and thread bodies left out). */
export function renderTranscript(messages: SegmentMessage[]): string {
  return messages
    .flatMap((m) => m.content.map((b) => transcriptLine(m.role, b)))
    .filter((l): l is string => l !== null)
    .join('\n');
}

/** Splits text at line ends into chunks of at most `max` characters. */
export function chunkText(text: string, max: number = LOG_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const piece = line.length > max ? line.slice(0, max) : line;
    if (current && current.length + piece.length + 1 > max) {
      chunks.push(current);
      current = '';
    }
    current = current ? `${current}\n${piece}` : piece;
  }
  if (current) chunks.push(current);
  return chunks;
}

// ---------------------------------------------------------------------------
// Compaction (turn start only)
// ---------------------------------------------------------------------------

export interface ClosedPart {
  threadId?: string;
  at: number;
  receipt: SessionReceipt | null;
  /** Transcript for the immutable session log (empty when the part had no messages). */
  logText: string;
}

/**
 * A point in time that separates what was logged so far from what comes next:
 * the clock, but never at or before the newest ledger entry (ledger times are
 * strictly increasing — see loop.ts — so "before the boundary" is exact even
 * when several things happen within one millisecond).
 */
export function boundaryTime(ledger: LedgerEntry[], now: number): number {
  const last = ledger[ledger.length - 1];
  return Math.max(now, (last?.at ?? 0) + 1);
}

function closePart(part: SegmentPart, ledger: LedgerEntry[], closedAt: number, tz?: string): ClosedPart {
  const entries = ledger.filter((e) => e.at >= part.openedAt && e.at < closedAt && e.kind !== 'navigate');
  return { threadId: part.threadId, at: closedAt, receipt: writeReceipt(part, entries, closedAt, tz), logText: renderTranscript(part.messages) };
}

function keepReceipts(session: AgentSession, closed: ClosedPart[]): void {
  for (const part of closed) if (part.receipt) session.receipts.push(part.receipt);
}

/**
 * Turn-start compaction. When the open segment belongs to a thread that is no
 * longer in focus it is folded into a receipt and a fresh segment is opened.
 * A mid-turn move (archive → next thread) left a handover mark: the part
 * before it is the closed thread, the part after it (the intro of the new
 * thread) carries over as the start of the new segment.
 * Mutates the session; returns what was closed (for the session log).
 */
export function rollSegment(session: AgentSession, now: number, tz?: string): ClosedPart[] {
  const seg = session.segment;
  const focusId = session.focus.threadId;
  const closed: ClosedPart[] = [];
  const next = seg.next;
  now = boundaryTime(session.ledger, now);
  if (next) {
    const head: SegmentPart = { ...seg, messages: seg.messages.slice(0, next.index + 1) };
    const tail: SegmentPart = { threadId: next.threadId, openedAt: next.at, from: next.from, subject: next.subject, messages: seg.messages.slice(next.index + 1) };
    closed.push(closePart(head, session.ledger, next.at, tz));
    if (next.threadId === focusId) {
      session.segment = { ...tail };
    } else {
      if (tail.messages.length) closed.push(closePart(tail, session.ledger, now, tz));
      session.segment = emptySegment(focusId, now);
    }
  } else if (seg.threadId !== focusId) {
    if (seg.messages.length) closed.push(closePart(seg, session.ledger, now, tz));
    session.segment = emptySegment(focusId, now);
  }
  keepReceipts(session, closed);
  return closed;
}

// ---------------------------------------------------------------------------
// Budget valve
// ---------------------------------------------------------------------------

function blockChars(block: SegmentBlock): number {
  if (block.type === 'text') return block.text.length;
  if (block.type === 'tool_use') return JSON.stringify(block.input).length + block.name.length;
  return block.content.length;
}

export function estimateTokens(messages: SegmentMessage[]): number {
  const chars = messages.reduce((sum, m) => sum + m.content.reduce((s, b) => s + blockChars(b), 0), 0);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** A user message that starts an exchange: it carries the user's own words (not only tool results / a thread block). */
function startsExchange(message: SegmentMessage): boolean {
  return message.role === 'user' && message.content.some((b) => b.type === 'text' && !isOpenedBlock(b));
}

/** Index of the first message of the last `KEEP_EXCHANGES` exchanges (0 when there are fewer). */
function recentFrom(messages: SegmentMessage[]): number {
  const starts = messages.flatMap((m, i) => (startsExchange(m) ? [i] : []));
  return starts.length > KEEP_EXCHANGES ? starts[starts.length - KEEP_EXCHANGES] : 0;
}

const REFETCH_HINT: Record<string, string> = {
  get_email_content: 'Call get_email_content again if you need the text.',
  get_draft_content: 'Call get_draft_content again if you need the text.',
  search_emails: 'Run search_emails again with the same query if you need the list.',
  web_search: 'Run web_search again if you need the results.',
  browse_url: 'Call browse_url again with the same address if you need the page.',
  get_inbox_brief: 'Call get_inbox_brief again if you need the overview.',
  recall_session: 'Call recall_session again if you need it.',
};

function toolNameFor(messages: SegmentMessage[], toolUseId: string): string {
  for (const m of messages) {
    for (const b of m.content) if (b.type === 'tool_use' && b.id === toolUseId) return b.name;
  }
  return 'a tool';
}

/**
 * Budget valve, step 1: when the segment is over budget, long tool results
 * older than the last two exchanges are replaced by a stub that says how to
 * get them back. Returns how many were masked.
 */
export function maskOldToolResults(segment: SessionSegment, budget: number = SEGMENT_TOKEN_BUDGET): number {
  if (estimateTokens(segment.messages) <= budget) return 0;
  const keepFrom = recentFrom(segment.messages);
  let masked = 0;
  for (const message of segment.messages.slice(0, keepFrom)) {
    for (const block of message.content) {
      if (block.type !== 'tool_result' || block.content.length <= MASK_MIN_CHARS) continue;
      const name = toolNameFor(segment.messages, block.tool_use_id);
      block.content = `[Trimmed to save space: the ${block.content.length}-character result of ${name}. ${REFETCH_HINT[name] || 'Call the tool again if you need it.'}]`;
      masked += 1;
    }
  }
  return masked;
}

/**
 * Budget valve, step 2 (rare: one very long conversation on one thread): fold
 * everything before the last two exchanges into a receipt + log, like a closed
 * thread. The split point is a user message without tool results, so no
 * tool_use / tool_result pair is ever separated.
 */
export function trimSegment(session: AgentSession, now: number, tz?: string, cap: number = SEGMENT_HARD_TOKEN_CAP): ClosedPart | null {
  const seg = session.segment;
  if (estimateTokens(seg.messages) <= cap) return null;
  const recent = recentFrom(seg.messages);
  const splitPoints = seg.messages.flatMap((m, i) => (i <= recent && startsExchange(m) && !m.content.some((b) => b.type === 'tool_result') ? [i] : []));
  const keepFrom = splitPoints.length ? splitPoints[splitPoints.length - 1] : 0;
  if (keepFrom <= 0) return null;
  now = boundaryTime(session.ledger, now);
  const closed = closePart({ ...seg, messages: seg.messages.slice(0, keepFrom) }, session.ledger, now, tz);
  session.segment = { ...seg, openedAt: now, messages: seg.messages.slice(keepFrom), next: undefined };
  keepReceipts(session, [closed]);
  return closed;
}

// ---------------------------------------------------------------------------
// Draft signature and v2 migration
// ---------------------------------------------------------------------------

/** Cheap, stable signature of what the model was shown of a draft. */
export function draftSignature(draft: EmailDraft): string {
  const text = [draft.to.join(','), (draft.cc || []).join(','), (draft.bcc || []).join(','), draft.subject, draft.body].join('|');
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

/** Converts a v2 `history` window into segment messages (tool results grouped, missing results synthesised). */
export function migrateHistory(history: HistoryMessage[]): SegmentMessage[] {
  const segment: SessionSegment = { openedAt: 0, messages: [] };
  let results: ToolOutcome[] = [];
  const flush = (): void => {
    if (!results.length) return;
    const expected = toolUseIds(lastMessage(segment));
    const answered = results.filter((r) => expected.includes(r.id));
    const missing = expected.filter((id) => !answered.some((r) => r.id === id));
    const all = [...answered, ...missing.map((id) => ({ id, content: '(interrupted — no result)', isError: true }))];
    if (all.length) appendToolResults(segment, all);
    results = [];
  };
  for (const msg of history) {
    if (msg.role === 'tool') {
      results.push({ id: msg.toolCallId, content: msg.content, isError: msg.content.startsWith('ERROR:') });
      continue;
    }
    flush();
    if (msg.role === 'user') {
      if (msg.content.trim()) appendUserBlocks(segment, [textBlock(msg.content)]);
      continue;
    }
    repairDanglingToolUse(segment);
    const last = lastMessage(segment);
    if (!last) continue; // a conversation cannot open with the assistant
    if (last.role === 'assistant' && msg.toolCalls?.length) continue; // two assistant turns in a row cannot both be kept
    appendAssistant(segment, msg.content, msg.toolCalls || []);
  }
  flush();
  repairDanglingToolUse(segment);
  return segment.messages;
}

// ---------------------------------------------------------------------------
// Hard ceiling on the stored segment (a Firestore document is capped at 1 MiB)
// ---------------------------------------------------------------------------

/** The serialized segment never exceeds this, whatever the tools returned. */
export const MAX_SEGMENT_BYTES = 600_000;
const CEILING_BLOCK_CHARS = 4_000;

export function segmentBytes(segment: SessionSegment): number {
  return JSON.stringify(segment.messages).length;
}

function clipBlock(block: SegmentBlock, max: number): void {
  const note = '\n[… cut to keep the conversation within its size limit; fetch it again if needed]';
  if (block.type === 'text' && block.text.length > max && !isOpenedBlock(block)) block.text = `${block.text.slice(0, max)}${note}`;
  if (block.type === 'tool_result' && block.content.length > max) block.content = `${block.content.slice(0, max)}${note}`;
}

/**
 * Last line of defence, run at a turn start after the normal valve: mask every
 * long tool result regardless of age, fold the older exchanges into a receipt,
 * and finally cut any block that is still huge. Returns what was folded (for the log).
 */
export function enforceSegmentCeiling(session: AgentSession, now: number, tz?: string, maxBytes: number = MAX_SEGMENT_BYTES): ClosedPart | null {
  if (segmentBytes(session.segment) <= maxBytes) return null;
  for (const message of session.segment.messages) {
    for (const block of message.content) {
      if (block.type !== 'tool_result' || block.content.length <= MASK_MIN_CHARS) continue;
      const name = toolNameFor(session.segment.messages, block.tool_use_id);
      block.content = `[Trimmed to save space: the ${block.content.length}-character result of ${name}. ${REFETCH_HINT[name] || 'Call the tool again if you need it.'}]`;
    }
  }
  if (segmentBytes(session.segment) <= maxBytes) return null;
  const closed = trimSegment(session, now, tz, 0);
  if (segmentBytes(session.segment) > maxBytes) {
    for (const message of session.segment.messages) for (const block of message.content) clipBlock(block, CEILING_BLOCK_CHARS);
  }
  return closed;
}

// ---------------------------------------------------------------------------
// Rebase (another request saved the conversation while this turn was running)
// ---------------------------------------------------------------------------

/** How much of the segment existed before this turn appended anything. */
export interface SegmentMark {
  messages: number;
  /** Blocks in the last of those messages (a turn may add blocks to a trailing user message). */
  lastBlocks: number;
}

export function markSegment(segment: SessionSegment): SegmentMark {
  const last = segment.messages[segment.messages.length - 1];
  return { messages: segment.messages.length, lastBlocks: last ? last.content.length : 0 };
}

export interface Appended {
  /** Where the message sits in the turn's own segment. */
  index: number;
  message: SegmentMessage;
}

/** The messages (and the blocks added to the last earlier message) a turn appended after `mark`. */
export function appendedSince(segment: SessionSegment, mark: SegmentMark): Appended[] {
  const out: Appended[] = [];
  const edge = segment.messages[mark.messages - 1];
  if (edge && edge.content.length > mark.lastBlocks) out.push({ index: mark.messages - 1, message: { role: edge.role, content: edge.content.slice(mark.lastBlocks) } });
  segment.messages.slice(mark.messages).forEach((message, i) => out.push({ index: mark.messages + i, message }));
  return out;
}

const REBASE_NOTE = '[Another request was handled in between.]';

/**
 * Puts this turn's additions on top of the conversation another request saved
 * meanwhile, keeping roles alternating and every tool_use next to its result.
 * Pure: returns a new segment, the inputs are not touched.
 */
export function rebaseSegment(fresh: SessionSegment, appended: Appended[], mine: Pick<SessionSegment, 'next' | 'draftSig'>): SessionSegment {
  const seg: SessionSegment = JSON.parse(JSON.stringify(fresh));
  repairDanglingToolUse(seg);
  const placed = new Map<number, number>();
  for (const { index, message } of JSON.parse(JSON.stringify(appended)) as Appended[]) {
    const last = lastMessage(seg);
    if (last?.role === 'user' && message.role === 'user') {
      last.content.push(...message.content);
    } else {
      if (last?.role === 'assistant' && message.role === 'assistant') seg.messages.push({ role: 'user', content: [textBlock(REBASE_NOTE)] });
      seg.messages.push(message);
    }
    placed.set(index, seg.messages.length - 1);
  }
  // A handover mark set by this turn points at one of this turn's messages: follow it to its new place.
  const moved = mine.next ? placed.get(mine.next.index) : undefined;
  if (mine.next && moved !== undefined) seg.next = { ...mine.next, index: moved };
  seg.draftSig = mine.draftSig;
  return seg;
}

/** Receipts of both sides, oldest first, without the duplicates two requests wrote for the same closed thread. */
export function unionReceipts(theirs: SessionReceipt[], mine: SessionReceipt[]): SessionReceipt[] {
  const seen = new Set(theirs.map((r) => `${r.threadId}|${r.text}`));
  return [...theirs, ...mine.filter((r) => !seen.has(`${r.threadId}|${r.text}`))].sort((a, b) => a.at - b.at);
}
