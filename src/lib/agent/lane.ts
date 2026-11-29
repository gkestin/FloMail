/**
 * The conversation lane (docs/VOICE-UX-V2.md §4, §10, §11): everything said — the
 * user's words, the AI's summaries and answers, one-line notes of what was done
 * to a document, a muted record of every outcome — in time order, grouped by the
 * subject it is about (an email, a search, a web question). Documents are never
 * copied here (P2): a note refers to them in one line.
 *
 * Pure. `applyLane` runs inside the reducer (view-model.ts applyVoiceItems) after
 * the item-centric placement; the client-side changes (the live user line) call
 * the helpers below. Text lives in the transcript: a lane line names its caption
 * key and the screen reads the words (and their reveal) from there.
 */
import type { Evidence, MailResults, UIEvent } from './types';
import type { AgentViewState, VoiceActionKind, VoiceFailure, VoiceItems, VoiceOffer, VoicePending, VoiceReceipt } from './view-model';
import type { PendingSend } from './types';
import { RECEIPT_MS } from '@/lib/voice/contract';

/** What a group of lane lines is about (§10.13). */
export type LaneSubject = { kind: 'email'; threadId: string } | { kind: 'search'; resultsId: string } | { kind: 'web'; webId: string } | { kind: 'page'; ref: string } | { kind: 'inbox' };

/** What an AI line is: the intro of an email, an answer, a question awaiting an answer, any other line, a filler. */
export type LaneRole = 'summary' | 'answer' | 'prompt' | 'line' | 'status';

/** What a note points at (a tap jumps there, §10.16). */
export interface LaneRef {
  kind: 'email' | 'draft' | 'results' | 'page';
  id: string;
}

/** A mail source under an answer (§10.5, §11.3): "Dana Ortiz · Sep 4 ›". */
export interface MailChip {
  threadId: string;
  label: string;
  ref?: string;
  resultsId?: string;
}

export type ReceiptTone = 'done' | 'undone' | 'pending' | 'sent' | 'failure' | 'saved';

interface LaneBase {
  id: string;
  at: number;
  /** The turn it belongs to (VoiceItems.laneTurn when it was added). */
  turn: number;
  /** Subject key of its group ('email:<id>', 'search:<id>', 'web:<id>', 'page:<ref>', 'inbox'). */
  subject: string;
}

export type LaneItem =
  | (LaneBase & { kind: 'divider'; target: LaneSubject; back?: boolean })
  /** The user's words: renders the transcript user item `itemId` (interim → final in place). */
  | (LaneBase & { kind: 'user'; itemId: string })
  /** AI words: the caption `key` (transcript item id) — revealed and tinted as it is heard. */
  | (LaneBase & { kind: 'assistant'; key: string; role: LaneRole; threadId: string | null; label: string; webId?: string; /** C0.2: the passages an answer rests on ("where does it say that?"). */ evidence?: Evidence[] })
  /** What was done to a document, never its content ("Drafted a reply", "Read Maya's email"). Unspoken. */
  | (LaneBase & { kind: 'note'; text: string; ref?: LaneRef; tone?: 'error' })
  /** The lane's muted record of an outcome ("✓ Archived · Parth's email"); `ackKey`: its spoken words (tinted while heard). */
  | (LaneBase & { kind: 'receipt'; text: string; tone: ReceiptTone; ackKey?: string; action?: VoiceActionKind | 'send'; count?: number })
  /** Sources under an answer: web (`webId`) or mail chips. */
  | (LaneBase & { kind: 'sources'; forKey?: string; webId?: string; mail?: MailChip[] });

export type LaneItemOf<K extends LaneItem['kind']> = Extract<LaneItem, { kind: K }>;

/** At most this many lines are kept (the Transcript tab has everything). */
export const MAX_LANE = 160;
/** Model words of a turn that produced a receipt, this short and without a question, are the receipt's words (§11.4). */
export const ACK_MAX_WORDS = 6;

/**
 * "Back to Maya Chen’s email — Lab update.": a revisit's one line (C0.2: a `canned` line; older
 * servers may send it as an `intro`). Never the email's summary (VOICE-UX-V2 §12.3 G).
 */
export function isRevisitLine(text: string): boolean {
  return /^\s*back to\b/i.test(text);
}

export function subjectKey(s: LaneSubject): string {
  switch (s.kind) {
    case 'email':
      return `email:${s.threadId}`;
    case 'search':
      return `search:${s.resultsId}`;
    case 'web':
      return `web:${s.webId}`;
    case 'page':
      return `page:${s.ref}`;
    default:
      return 'inbox';
  }
}

const emailSubject = (threadId: string | null | undefined): LaneSubject => (threadId ? { kind: 'email', threadId } : { kind: 'inbox' });

function nextLaneId(v: VoiceItems): [string, VoiceItems] {
  const seq = v.seq + 1;
  return [`lane-${seq}`, { ...v, seq }];
}

/** The subject of the group the lane is in now (its last divider). */
export function currentSubject(lane: readonly LaneItem[]): string | null {
  for (let i = lane.length - 1; i >= 0; i--) if (lane[i].kind === 'divider') return lane[i].subject;
  return null;
}

type NewLaneItem = LaneItem extends infer T ? (T extends LaneItem ? Omit<T, 'id' | 'at' | 'turn' | 'subject'> : never) : never;

/**
 * Appends a line. A line about another subject than the current group's opens a divider
 * first (§10.13: created when the subject gets its first line; "back to …" when it had one);
 * `divider: false` (receipts, sources) files it in the current group instead. The user's
 * words that asked a question about a new subject move under its divider with the answer.
 */
export function pushLane(v: VoiceItems, item: NewLaneItem, subject: LaneSubject | null, now: number, opts: { divider?: boolean } = {}): VoiceItems {
  let lane = v.lane;
  let w = v;
  const current = currentSubject(lane);
  const key = subject ? subjectKey(subject) : current ?? 'inbox';
  if (subject && opts.divider !== false && key !== current) {
    const back = lane.some((x) => x.kind === 'divider' && x.subject === key);
    let at = lane.length;
    // A question of this turn about a search or the web belongs under that subject (a command
    // about an email stays with the email it was said about).
    if (subject.kind !== 'email') while (at > 0 && lane[at - 1].kind === 'user' && lane[at - 1].turn === v.laneTurn) at -= 1;
    const [id, w2] = nextLaneId(w);
    w = w2;
    const divider: LaneItem = { kind: 'divider', id, at: now, turn: v.laneTurn, subject: key, target: subject, ...(back ? { back: true } : {}) };
    const moved = lane.slice(at).map((x) => ({ ...x, subject: key }));
    // A divider this turn opened only for the question that moved is dropped with it.
    const head = moved.length && lane[at - 1]?.kind === 'divider' && lane[at - 1].turn === v.laneTurn ? lane.slice(0, at - 1) : lane.slice(0, at);
    lane = [...head, divider, ...moved];
  }
  const [id, w3] = nextLaneId(w);
  const full = { ...item, id, at: now, turn: v.laneTurn, subject: opts.divider === false ? current ?? key : key } as LaneItem;
  lane = [...lane, full];
  if (lane.length > MAX_LANE) lane = lane.slice(lane.length - MAX_LANE);
  return { ...w3, lane };
}

function replaceLane(v: VoiceItems, id: string, fn: (x: LaneItem) => LaneItem): VoiceItems {
  return { ...v, lane: v.lane.map((x) => (x.id === id ? fn(x) : x)) };
}

// ── the live user line (client-side, no UIEvent) ─────────────────────────────

/** The user started speaking (setLiveUser made transcript item `itemId`): their words go in the lane, live. */
export function laneUserStarted(v: VoiceItems, itemId: string, displayed: string | null | undefined, now: number): VoiceItems {
  if (v.lane.some((x) => x.kind === 'user' && x.itemId === itemId)) return v;
  return pushLane(v, { kind: 'user', itemId }, emailSubject(displayed ?? v.focusThreadId), now);
}

/** Nothing usable was heard: the live line goes, with a divider opened only for it. */
export function laneUserDropped(v: VoiceItems, itemId: string): VoiceItems {
  const at = v.lane.findIndex((x) => x.kind === 'user' && x.itemId === itemId);
  if (at < 0) return v;
  let lane = v.lane.filter((_, i) => i !== at);
  const last = lane[lane.length - 1];
  if (last?.kind === 'divider' && last.turn === v.laneTurn && at === lane.length) lane = lane.slice(0, -1);
  return { ...v, lane };
}

/** A line the client speaks itself (caption `key`): an AI status line of the email on screen. */
export function laneSpokenLine(v: VoiceItems, key: string, threadId: string | null, now: number): VoiceItems {
  if (v.lane.some((x) => x.kind === 'assistant' && x.key === key)) return v;
  return pushLane(v, { kind: 'assistant', key, role: 'status', threadId, label: 'AI' }, emailSubject(threadId), now);
}

// ── words of the turn ─────────────────────────────────────────────────────────

function words(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** A short confirmation the receipt line can carry (§11.4): ≤ 6 words, no question. */
export function isShortAck(text: string): boolean {
  return !text.includes('?') && words(text) <= ACK_MAX_WORDS;
}

const BRAND_WORD = /^(market|store|shop|team|news|post|digest|receipts?|bank|inc\.?|llc|co\.?|club|press|health|university|college|school|studio|festival|rewards|energy|support|services?|access|alerts?|updates?|notifications?|mail|online|plus|one|eats|pharmacy|portal|system|digital|group|labs?|media|tv|games|today|weekly|daily)$/i;
const AUTOMATED_LOCAL = /no-?reply|donotreply|do-not-reply|^(info|news|newsletters?|hello|support|notifications?|updates?|team|mail|messages?|orders?|receipts?|auto-confirm|shipment-tracking|order-update|return|alerts?|billing|marketing|contact|deals|offers)$/i;

/**
 * Who an email is from, as the lane names it: a person by first name ("Maya"; "Clarke, Dionne via List" → "Dionne"),
 * a company or list by its whole name ("Whole Foods Market", "Uber Receipts", "The Substack Post") — never its first word.
 */
export function senderShort(name: string | undefined, email = ''): string | undefined {
  let n = name?.trim().replace(/\s*\(via [^)]*\)\s*$/i, '').replace(/\s+via\s+.*$/i, '').trim();
  if (!n) return undefined;
  const comma = /^([^,]+),\s*([^,]+)$/.exec(n);
  if (comma) n = `${comma[2].trim()} ${comma[1].trim()}`;
  const words = n.split(/\s+/);
  const person =
    words.length >= 2 &&
    words.length <= 4 &&
    !/^(the|a|an)$/i.test(words[0]) &&
    words.every((w) => /^\p{Lu}(?:[\p{Ll}'’.]+(?:-\p{Lu}?[\p{Ll}'’.]+)*|\.?)$/u.test(w) && !BRAND_WORD.test(w)) &&
    !AUTOMATED_LOCAL.test(email.split('@')[0] || '');
  if (!person) return n;
  // a title is not a first name ("Dean Hopi Hoekstra" → "Hopi")
  return /^(dean|dr\.?|prof\.?|professor|mr\.?|mrs\.?|ms\.?|rev\.?)$/i.test(words[0]) && words.length > 2 ? words[1] : words[0];
}

/** "Maya's email" (or "the email"). */
export function emailOf(v: VoiceItems, threadId: string | null | undefined, fallbackWho?: string): string {
  const h = threadId ? v.cards[threadId]?.header : null;
  const who = h ? senderShort(h.from.name?.trim() || h.from.email.split('@')[0], h.from.email) : senderShort(fallbackWho);
  return who ? `${who}’s email` : 'the email';
}

/** The latest receipt line of this turn that has no words yet (an ack attaches to it). */
function openReceipt(v: VoiceItems): LaneItemOf<'receipt'> | null {
  for (let i = v.lane.length - 1; i >= 0; i--) {
    const x = v.lane[i];
    if (x.turn !== v.laneTurn) return null;
    if (x.kind === 'receipt' && !x.ackKey) return x;
  }
  return null;
}

function assistantLabel(role: LaneRole, webId: string | undefined, sideQuestion: boolean): string {
  if (role === 'summary') return 'AI summary';
  if (webId) return 'AI · web';
  if (sideQuestion) return 'AI · side question';
  return 'AI';
}

function roleOf(text: string, base: LaneRole): LaneRole {
  if (base === 'summary' || base === 'status') return base;
  return /\?\s*["”’)]*\s*$/.test(text.trim()) ? 'prompt' : base;
}

/** Adds the AI line for caption `key` (or updates its role as the words stream in). */
function pushAssistant(v: VoiceItems, key: string, text: string, base: LaneRole, subject: LaneSubject | null, threadId: string | null, now: number, webId?: string): VoiceItems {
  const known = v.lane.find((x): x is LaneItemOf<'assistant'> => x.kind === 'assistant' && x.key === key);
  const role = roleOf(text, base);
  if (known) return known.role === role ? v : replaceLane(v, known.id, (x) => (x.kind === 'assistant' ? { ...x, role } : x));
  const side = threadId === null && !!v.focusThreadId && role !== 'summary';
  return pushLane(v, { kind: 'assistant', key, role, threadId, label: assistantLabel(role, webId, side), ...(webId ? { webId } : {}) }, subject, now);
}

/** Model words that may be the receipt's own (§11.4): attached while short, an AI line once they are not. */
function placeActedWords(v: VoiceItems, key: string, text: string, threadId: string | null, now: number, ack = false): VoiceItems {
  const holder = v.lane.find((x): x is LaneItemOf<'receipt'> => x.kind === 'receipt' && x.ackKey === key);
  const isLine = v.lane.some((x) => x.kind === 'assistant' && x.key === key);
  if (isLine && ack) {
    // The final says it was an acknowledgement after all: one record — the receipt's words, no AI line.
    const open = holder ?? openReceipt(v);
    const w = { ...v, lane: v.lane.filter((x) => !(x.kind === 'assistant' && x.key === key)) };
    return open && !holder ? replaceLane(w, open.id, (x) => (x.kind === 'receipt' ? { ...x, ackKey: key } : x)) : w;
  }
  if (isLine) return pushAssistant(v, key, text, 'line', null, threadId, now);
  if (ack || isShortAck(text)) {
    if (holder) return v;
    const open = openReceipt(v);
    if (open) return replaceLane(v, open.id, (x) => (x.kind === 'receipt' ? { ...x, ackKey: key } : x));
  }
  // Longer, or a question: it is an AI turn after all (one onset); the receipt keeps no words.
  const w = holder ? replaceLane(v, holder.id, (x) => (x.kind === 'receipt' ? { ...x, ackKey: undefined } : x)) : v;
  return pushAssistant(w, key, text, 'line', threadId ? emailSubject(threadId) : null, threadId, now);
}

/** Receipt line (muted record) — consecutive same-action receipts merge: "Archived 3" (§10.7). */
function pushReceipt(v: VoiceItems, text: string, tone: ReceiptTone, now: number, action?: VoiceActionKind | 'send', mergeVerb?: string): VoiceItems {
  const last = v.lane[v.lane.length - 1];
  if (mergeVerb && action && last?.kind === 'receipt' && last.tone === 'done' && last.action === action && now - last.at < RECEIPT_MS) {
    const count = (last.count ?? 1) + 1;
    return replaceLane(v, last.id, (x) => (x.kind === 'receipt' ? { ...x, text: `${mergeVerb} ${count}`, count, at: now, turn: v.laneTurn, ackKey: undefined } : x));
  }
  return pushLane(v, { kind: 'receipt', text, tone, ...(action ? { action } : {}) }, null, now, { divider: false });
}

/** A note about a document: a server note (`tool_finished.note`) refines the client's own for the same document in this turn. */
export function pushNote(v: VoiceItems, text: string, subject: LaneSubject | null, now: number, ref?: LaneRef, tone?: 'error'): VoiceItems {
  if (ref) {
    for (let i = v.lane.length - 1; i >= 0; i--) {
      const x = v.lane[i];
      if (x.turn !== v.laneTurn) break;
      if (x.kind === 'note' && x.ref?.kind === ref.kind && x.ref.id === ref.id) return replaceLane(v, x.id, (n) => (n.kind === 'note' ? { ...n, text } : n));
    }
  }
  return pushLane(v, { kind: 'note', text, ...(ref ? { ref } : {}), ...(tone ? { tone } : {}) }, subject, now);
}

const RECEIPT_VERB: Partial<Record<VoiceActionKind, string>> = { archive: 'Archived', snooze: 'Snoozed', star: 'Starred', unstar: 'Unstarred', label: 'Filed', mark_read: 'Marked read', mark_unread: 'Marked unread', move_to_inbox: 'Moved to inbox' };

function filterLabel(r: Pick<MailResults, 'filterLine'> | undefined): string {
  return r?.filterLine?.split('·')[0]?.trim() ?? '';
}

/**
 * The lane after one event (§4.3 "what goes where"). `prev` is the state before the
 * event, `next` after the base reducer, `v` the item-centric view after the event
 * (routes decided); returns `v` with its lane updated.
 */
export function applyLane(prev: AgentViewState, next: AgentViewState, event: UIEvent, v: VoiceItems, now: number): VoiceItems {
  const caption = next.lastCaption !== prev.lastCaption ? next.lastCaption : null;
  switch (event.type) {
    case 'speak': {
      const key = caption?.key;
      if (!key || event.kind === 'email' || event.kind === 'draft') return v;
      const threadId = event.ref?.threadId ?? null;
      // A revisit's one line ("Back to Maya's email — …") is a line, never the email's summary (C0.2, §12.3 G).
      if (event.kind === 'intro' && isRevisitLine(event.text)) return pushAssistant(v, key, event.text, 'line', emailSubject(threadId), threadId, now);
      if (event.kind === 'intro') {
        const header = threadId ? v.cards[threadId]?.header : null;
        // A short email: "From Maya —" and the email itself is read, tinted in the document (§4.3, §11.2) —
        // unless the server says it speaks a summary (speak.summary, §12.7).
        if (!event.summary && header?.wordCount !== undefined && header.wordCount <= SHORT_EMAIL_WORDS && threadId) return pushNote(v, `Read ${emailOf(v, threadId)}`, emailSubject(threadId), now, { kind: 'email', id: threadId });
        return pushAssistant(v, key, event.text, 'summary', event.ref?.resultsId && !threadId ? { kind: 'search', resultsId: event.ref.resultsId } : emailSubject(threadId), threadId, now);
      }
      if (event.kind === 'ack' || (event.kind === 'canned' && event.earcon === 'error')) {
        // An outcome's own words tint its receipt line (§10.11); an ack with no receipt is an AI line.
        const open = openReceipt(v);
        if (open) return replaceLane(v, open.id, (x) => (x.kind === 'receipt' ? { ...x, ackKey: key } : x));
      }
      const filler = event.kind === 'canned' && isFiller(next, event.text);
      const subject: LaneSubject | null = event.ref?.resultsId ? { kind: 'search', resultsId: event.ref.resultsId } : threadId ? emailSubject(threadId) : null;
      return pushAssistant(v, key, event.text, filler ? 'status' : 'line', subject, threadId ?? v.focusThreadId, now);
    }
    case 'assistant_text': {
      const ref = next.lastCaption;
      if (!ref) return v;
      const placed = placeAssistantText(prev, next, event, v, now);
      if (!event.final || !event.evidence?.length) return placed;
      return replaceLane(placed, placed.lane.find((x) => x.kind === 'assistant' && x.key === ref.key)?.id ?? '', (x) => (x.kind === 'assistant' ? { ...x, evidence: event.evidence } : x));
    }
    case 'summary': {
      const id = next.transcript[next.transcript.length - 1]?.id;
      return id ? pushAssistant(v, id, event.text, 'answer', emailSubject(event.threadId), event.threadId, now) : v;
    }
    case 'action': {
      const verb = event.action === 'batch' ? null : RECEIPT_VERB[event.action];
      const r = v.receipt;
      const what = r?.what ?? verb ?? 'Done';
      const one = event.threadIds.length === 1 && event.action !== 'batch' ? emailOf(v, event.threadIds[0], r?.who) : '';
      const text = `${what}${one ? ` · ${one}` : ''}`;
      return pushReceipt(v, text, 'done', now, event.action, verb && (event.action === 'archive' || event.action === 'snooze' || event.action === 'mark_read') ? verb : undefined);
    }
    case 'undone': {
      const r = v.receipt;
      const ids = event.threadIds ?? [];
      const what = !event.refocused && r?.kind === 'undone' ? r.what : 'Undone';
      return pushReceipt(v, `${what}${ids.length === 1 ? ` · ${emailOf(v, ids[0])}` : ''}`, 'undone', now);
    }
    case 'send_pending': {
      if (prev.pendingSend?.draftId === event.pending.draftId) return v;
      return pushReceipt(v, `Sending to ${recipientsOf(v, event.pending.to)}`, 'pending', now, 'send');
    }
    case 'send_committed':
      return pushReceipt(v, `Sent your ${prev.voice.sending?.draft.type === 'new' ? 'email' : 'reply'} to ${recipientsOf(v, event.to)}`, 'sent', now, 'send');
    case 'send_cancelled':
      return pushReceipt(v, 'Didn’t send · the draft is kept', 'undone', now, 'send');
    case 'pending_action': {
      if (prev.voice.pending.some((p) => p.id === event.pending.id)) return v;
      return pushReceipt(v, event.pending.label, 'pending', now, 'unsubscribe');
    }
    case 'pending_committed': {
      const p = prev.voice.pending.find((x) => x.id === event.id);
      return pushReceipt(v, p ? p.label.replace(/^Unsubscribing/i, 'Unsubscribed') : 'Unsubscribed', 'done', now);
    }
    case 'pending_cancelled': {
      const p = prev.voice.pending.find((x) => x.id === event.id);
      return pushReceipt(v, p ? p.label.replace(/^Unsubscribing from/i, 'Stopped unsubscribing from') : 'Stopped', 'undone', now);
    }
    case 'preference_saved':
      return pushReceipt(v, `Saved · ${event.label}`, 'saved', now);
    case 'tool_finished': {
      let w = v;
      const failure = v.failures.length > prev.voice.failures.length || (v.failures.at(-1) && v.failures.at(-1) !== prev.voice.failures.at(-1)) ? v.failures.at(-1) : undefined;
      if (failure) w = pushReceipt(w, `${failure.what}${failure.who ? ` · ${failure.who}` : ''}`, 'failure', now);
      if (event.note?.trim()) {
        const ref = noteRefOf(next, event);
        w = pushNote(w, event.note.trim(), ref?.kind === 'results' ? { kind: 'search', resultsId: ref.id } : event.threadId === null ? null : emailSubject(event.threadId ?? v.focusThreadId), now, ref);
      }
      return w;
    }
    case 'draft': {
      const before = prev.draft ?? prev.voice.sending?.draft ?? null;
      const d = event.draft;
      const threadId = d.threadId ?? null;
      const ref: LaneRef = { kind: 'draft', id: d.threadId ?? 'new' };
      // The draft back after an undone send: its receipt said so.
      const last = v.lane[v.lane.length - 1];
      if (last?.kind === 'receipt' && last.action === 'send' && last.tone === 'undone') return v;
      if (before && (before.gmailDraftId === d.gmailDraftId || (!!before.threadId && before.threadId === d.threadId))) {
        if (before.body === d.body && before.subject === d.subject && before.to.join() === d.to.join()) return v;
        return pushNote(v, 'Updated the draft', emailSubject(threadId), now, ref);
      }
      const what = d.type === 'forward' ? 'Drafted a forward' : d.type === 'new' ? `Drafted an email to ${recipientsOf(v, d.to)}` : 'Drafted a reply';
      return pushNote(v, what, threadId ? emailSubject(threadId) : null, now, ref);
    }
    case 'draft_cleared':
      return event.reason === 'discarded' ? pushNote(v, 'Discarded the draft', null, now) : v;
    case 'reading': {
      if (event.reason === 'resume') return v;
      const plan = event.plan;
      if (plan.source === 'page') {
        const ref = plan.threadId.replace(/^page:/, '');
        return pushNote(v, `Read ${v.pages[ref]?.host ?? 'the page'}`, { kind: 'page', ref }, now, { kind: 'page', id: ref });
      }
      return pushNote(v, `Read ${emailOf(v, plan.threadId)}`, emailSubject(plan.threadId), now, { kind: 'email', id: plan.threadId });
    }
    case 'page':
      return pushNote(v, `Opened ${event.page.host}`, { kind: 'page', ref: event.page.ref }, now, { kind: 'page', id: event.page.ref });
    case 'results': {
      const r = event.results;
      if (prev.voice.results[r.id]) return v;
      const label = r.kind === 'catch_up' ? `${r.rows.length} new` : `Found ${r.total}${filterLabel(r) ? ` · ${filterLabel(r)}` : ''}`;
      return pushNote(v, label, { kind: 'search', resultsId: r.id }, now, { kind: 'results', id: r.id });
    }
    case 'error':
      if (v.alert && v.alert !== prev.voice.alert) return pushNote(v, event.text, null, now, undefined, 'error');
      return v;
    case 'turn_done': {
      // Mail sources (§10.5, §11.3): emails other than the focus whose content entered the brain's context
      // in this turn — never every search row; at most 3, under the answer.
      const read = (prev.voice.turn.read ?? []).filter((id) => id !== v.focusThreadId).slice(0, 3);
      const answered = v.lane.some((x) => x.kind === 'assistant' && x.turn === v.laneTurn && x.role !== 'summary' && x.role !== 'status');
      // Mail hits that did not take the focus (a search during a read): chips under the answer.
      const shown = prev.voice.turn.results ? v.results[prev.voice.turn.results] : undefined;
      let w = v;
      if (read.length && answered) {
        const mail = read.map((threadId) => ({ threadId, label: sourceLabel(v, threadId) }));
        w = pushLane(w, { kind: 'sources', mail }, null, now, { divider: false });
      } else if (shown && !shown.closed && shown.rows.length > 0 && !prev.voice.turn.moved) {
        const mail = shown.rows.slice(0, 3).map((r) => ({ threadId: r.threadId, label: `${r.from.name?.trim() || r.from.email} · ${r.label || r.subject}`, ref: r.ref, resultsId: shown.id }));
        w = pushLane(w, { kind: 'sources', mail }, null, now, { divider: false });
      }
      return { ...w, laneTurn: w.laneTurn + 1 };
    }
    default:
      return v;
  }
}

/** Where the words of an assistant_text go in the lane (§4.3): web answer, summary, a turn's acknowledgement, an answer. */
function placeAssistantText(prev: AgentViewState, next: AgentViewState, event: Extract<UIEvent, { type: 'assistant_text' }>, v: VoiceItems, now: number): VoiceItems {
  void prev;
  const ref = next.lastCaption;
  if (!ref) return v;
  const text = captionTextOf(next, ref.itemId);
  const route = v.routes[ref.key];
  const threadId = event.threadId === undefined ? v.focusThreadId : event.threadId;
  const web = event.webId ? v.web[event.webId] : undefined;
  if (web) {
    const subject: LaneSubject = web.aboutThreadId === null ? { kind: 'web', webId: web.id } : emailSubject(web.aboutThreadId);
    return pushAssistant(v, ref.key, text, 'answer', subject, web.aboutThreadId, now, web.id);
  }
  if (event.purpose === 'intro' || route === 'summary') return pushAssistant(v, ref.key, text, 'summary', emailSubject(threadId), threadId, now);
  // Words of a turn that acted (§11.4): the server marks a short acknowledgement 'ack' (it tints the receipt); older servers: ≤ 6 words, no "?".
  if (route === 'acted' || event.purpose === 'ack') return placeActedWords(v, ref.key, text, threadId ?? null, now, event.purpose === 'ack');
  return pushAssistant(v, ref.key, text, 'answer', event.threadId === null ? null : emailSubject(threadId), event.threadId === null ? null : threadId ?? null, now);
}

/** "Dana Ortiz · Sep 4" for a mail source chip: its card's header, else a results row, else the email. */
function sourceLabel(v: VoiceItems, threadId: string): string {
  const h = v.cards[threadId]?.header;
  const row = Object.values(v.results).flatMap((r) => r.rows).find((r) => r.threadId === threadId);
  const who = h ? h.from.name?.trim() || h.from.email : row ? row.from.name?.trim() || row.from.email : 'Email';
  const at = h?.date ?? (row?.date ? Date.parse(String(row.date)) : NaN);
  const when = Number.isFinite(at) && at > 0 ? new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : row?.label ?? '';
  return when ? `${who} · ${when}` : who;
}

/** At or below this many words an email's intro is the email read aloud (VOICE-UX §4.2). */
export const SHORT_EMAIL_WORDS = 60;

function captionTextOf(state: AgentViewState, itemId: string): string {
  const item = state.transcript.find((it) => it.id === itemId);
  return item && (item.kind === 'assistant' || item.kind === 'summary') ? item.text : '';
}

/** A canned line that is a slow tool's spoken status ("One sec — searching the web.", "Still looking."). */
function isFiller(state: AgentViewState, text: string): boolean {
  if (/^still looking\.?$/i.test(text.trim())) return true;
  for (let i = state.transcript.length - 1, n = 0; i >= 0 && n < 16; i--, n++) {
    const it = state.transcript[i];
    if (it.kind === 'tool' && it.spokenLabel && it.spokenLabel.trim() === text.trim()) return true;
  }
  return false;
}

function recipientsOf(v: VoiceItems, to: string[]): string {
  const names = Object.values(v.cards).flatMap((c) => (c.header ? [c.header.from] : []));
  return to
    .map((a) => {
      const email = a.replace(/^.*<(.+)>.*$/, '$1').trim().toLowerCase();
      const hit = names.find((n) => n.email.toLowerCase() === email && n.name);
      return senderShort(hit?.name, email) ?? email.split('@')[0];
    })
    .join(', ');
}

function noteRefOf(state: AgentViewState, event: Extract<UIEvent, { type: 'tool_finished' }>): LaneRef | undefined {
  if (/draft/i.test(event.name) || event.action === 'revise' || event.action === 'reply' || event.action === 'new') {
    const d = state.draft;
    return d ? { kind: 'draft', id: d.threadId ?? 'new' } : undefined;
  }
  if (/search|catch_up|inbox_overview/i.test(event.name)) {
    const id = state.voice.turn.results;
    return id ? { kind: 'results', id } : undefined;
  }
  if (event.name === 'navigate' && event.action === 'open' && state.voice.lastPageRef) return { kind: 'page', id: state.voice.lastPageRef };
  if (/read/i.test(event.name) && event.threadId) return { kind: 'email', id: event.threadId };
  return undefined;
}

// ── selectors ─────────────────────────────────────────────────────────────────

export interface LaneGroup {
  subject: string | null;
  divider: LaneItemOf<'divider'> | null;
  items: LaneItem[];
}

/** The lane in groups: one per divider (lines before the first divider form a group of their own). */
export function laneGroups(lane: readonly LaneItem[]): LaneGroup[] {
  const groups: LaneGroup[] = [];
  let g: LaneGroup | null = null;
  for (const x of lane) {
    if (x.kind === 'divider') {
      g = { subject: x.subject, divider: x, items: [] };
      groups.push(g);
    } else {
      if (!g) {
        g = { subject: null, divider: null, items: [] };
        groups.push(g);
      }
      g.items.push(x);
    }
  }
  return groups;
}

/** The latest AI line or note (the collapsed lane's one line, §4.2; while reading: the last AI line, §10.9). */
export function collapsedLine(lane: readonly LaneItem[], aiOnly = false): LaneItemOf<'assistant'> | LaneItemOf<'note'> | LaneItemOf<'receipt'> | null {
  for (let i = lane.length - 1; i >= 0; i--) {
    const x = lane[i];
    if (x.kind === 'assistant') return x;
    if (!aiOnly && (x.kind === 'note' || (x.kind === 'receipt' && x.ackKey))) return x;
  }
  return null;
}

export type PinnedRow =
  | { type: 'failure'; failure: VoiceFailure }
  /** The newest pending item; `count` > 1: more are pending (its Undo stops the newest, the Done list has the rest). */
  | { type: 'pending'; pending: VoicePending; offer: VoiceOffer | null; count: number }
  | { type: 'sending'; pending: PendingSend }
  | { type: 'receipt'; receipt: VoiceReceipt; count: number; dim: boolean; expiresAt: number };

/**
 * The outcome row (§10.6, §11.1): fixed at the lane's bottom edge. A failure first; then every
 * kind of pending item keeps a visible Undo — the pending unsubscribes as one row (the newest,
 * "· 2" when more wait) and a pending send (only once its draft is off screen; its Undo is on the
 * draft footer while it is on screen), whichever is older, newest nearest the action bar; a
 * receipt only while fewer than two rows show — it never displaces either. Fast triage merges
 * receipts: "Archived 3 · Undo last" (§10.7).
 */
export function pinned(state: Pick<AgentViewState, 'voice' | 'pendingSend'>, now: number, opts: { draftOnScreen?: boolean; receiptAt?: (r: VoiceReceipt) => number } = {}): PinnedRow[] {
  const v = state.voice;
  const rows: PinnedRow[] = [];
  const failure = v.failures[v.failures.length - 1];
  if (failure) rows.push({ type: 'failure', failure });
  const waiting: Array<{ at: number; row: PinnedRow }> = [];
  const pending = newestPending(state.voice.pending);
  if (pending) waiting.push({ at: pending.createdAt, row: { type: 'pending', pending, offer: v.offer && v.offer.id === pending.offerId ? v.offer : null, count: v.pending.length } });
  if (state.pendingSend && !opts.draftOnScreen) waiting.push({ at: state.pendingSend.createdAt, row: { type: 'sending', pending: state.pendingSend } });
  rows.push(...waiting.sort((a, b) => a.at - b.at).map((w) => w.row));
  const r = v.receipt;
  if (r && rows.length < 2) {
    const onset = opts.receiptAt?.(r) ?? r.at;
    const age = now - onset;
    if (age < RECEIPT_MS) {
      const last = [...v.lane].reverse().find((x): x is LaneItemOf<'receipt'> => x.kind === 'receipt');
      const merged = r.kind === 'action' && !!last && last.action === r.action ? last.count ?? 1 : 1;
      const count = merged > 1 ? merged : 1;
      rows.push({ type: 'receipt', receipt: r, count, dim: age >= 1000, expiresAt: onset + RECEIPT_MS });
    }
  }
  return rows;
}

/** The newest pending item (server clock), whatever else is pending. */
function newestPending(items: readonly VoicePending[]): VoicePending | null {
  let p: VoicePending | null = null;
  for (const x of items) if (!p || x.createdAt > p.createdAt || (x.createdAt === p.createdAt && x.at >= p.at)) p = x;
  return p;
}
