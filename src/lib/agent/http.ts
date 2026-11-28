/**
 * Request parsing shared by the /api/agent/* routes.
 */
import 'server-only';
import type { EmailDraft } from '@/types';
import { HttpError } from '@/lib/server/auth';
import type { CardAction, ClientTurnMetrics, ReadingReport, SttProviderId, TtsProviderId, VoiceTurnEvent, VoiceTurnExtras } from '@/lib/voice/contract';
import { isSnoozeOptionId } from '@/lib/snooze-options';
import { isValidSessionId } from './session';
import type { AgentMode, CardActionKind, MailFolderId, SessionFocus } from './types';

const FOLDERS: MailFolderId[] = ['inbox', 'sent', 'drafts', 'snoozed', 'starred', 'spam', 'all', 'archive'];
const MAX_TEXT_CHARS = 8000;
const MAX_QUEUE = 500;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function requireSessionId(value: unknown): string {
  if (!isValidSessionId(value)) throw new HttpError(400, 'sessionId must look like thread:{id}, compose:{id} or voice:{id}');
  return value;
}

export function parseMode(value: unknown, fallback: AgentMode = 'text'): AgentMode {
  return value === 'voice' || value === 'text' ? value : fallback;
}

/**
 * False for turns that carry no words: ASR sometimes delivers "..." or lone
 * punctuation for a full sentence. Such a turn must not run the loop (it would
 * act on nothing) nor enter the history.
 */
export function isMeaningfulUtterance(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** What the agent says back to a wordless turn. */
export const DIDNT_CATCH_THAT = "Sorry, I didn't catch that — say it again?";

export function requireText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'text is required');
  return value.trim().slice(0, MAX_TEXT_CHARS);
}

/** `event` of a voice turn that carries no words. */
export function parseTurnEvent(value: unknown): VoiceTurnEvent | undefined {
  return value === 'open' || value === 'focus_changed' || value === 'card_action' ? value : undefined;
}

const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CARD_KINDS: readonly CardActionKind[] = ['archive', 'snooze', 'star', 'unstar', 'move_to_inbox', 'skip', 'previous', 'read', 'read_draft', 'undo', 'send', 'discard_draft', 'open_result', 'results_more', 'close_results', 'unsubscribe', 'follow_up', 'accept_offer', 'back', 'archive_rows'];
/** Card actions that are not about one email (docs/VOICE-TOOLS.md §14 contract: threadId optional). */
const THREADLESS_KINDS: ReadonlySet<CardActionKind> = new Set(['open_result', 'results_more', 'close_results', 'accept_offer', 'back', 'undo', 'archive_rows']);

function threadIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && THREAD_ID.test(value) ? value : undefined;
}

function index(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 100_000 ? value : undefined;
}

/** `voice.reading`: where the client's reader is (the plan's own hash and a place in it). Anything malformed is dropped. */
export function parseReadingReport(value: unknown): ReadingReport | undefined {
  const r = asRecord(value);
  const place = asRecord(r.place);
  // A page plan's id is `page:<ref>` (docs/VOICE-TOOLS.md §4.4): only with source 'page' and that same ref.
  const pageRef = typeof r.pageRef === 'string' && /^w\d{1,3}$/.test(r.pageRef) ? r.pageRef : undefined;
  const pageId = r.source === 'page' && pageRef && r.threadId === `page:${pageRef}` ? r.threadId : undefined;
  if (r.source === 'page' && !pageId) return undefined;
  const threadId = pageId ?? threadIdOf(r.threadId);
  const hash = typeof r.hash === 'string' && /^\d{1,9}:[0-9a-z]{1,13}$/.test(r.hash) ? r.hash : undefined;
  const [message, block, sentence] = [index(place.message), index(place.block), index(place.sentence)];
  const state = r.state === 'reading' || r.state === 'paused' || r.state === 'ended' ? r.state : undefined;
  if (!threadId || !hash || message === undefined || block === undefined || sentence === undefined || !state) return undefined;
  const at = typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0 ? r.at : Date.now();
  const report: ReadingReport = { threadId, hash, place: { message, block, sentence }, state, at };
  if (r.which === 'latest' || r.which === 'all' || r.which === 'message') report.which = r.which;
  const messageId = shortId(r.messageId);
  if (messageId) report.messageId = messageId;
  if (pageId) Object.assign(report, { source: 'page' as const, pageRef, which: 'all' as const });
  else if (r.source === 'email') report.source = 'email';
  return report;
}

/** `voice.cardAction` of a card_action turn; anything malformed is dropped (the route then answers 400). */
export function parseCardAction(value: unknown): CardAction | undefined {
  const a = asRecord(value);
  const kind = CARD_KINDS.find((k) => k === a.kind);
  const threadId = threadIdOf(a.threadId);
  if (!kind || (!threadId && !THREADLESS_KINDS.has(kind))) return undefined;
  const action: CardAction = { kind, ...(threadId ? { threadId } : {}) };
  const ref = typeof a.ref === 'string' && /^([rw]\d{1,3}|off-[0-9a-z]{1,13})$/.test(a.ref) ? a.ref : undefined;
  if (ref) action.ref = ref;
  const resultsId = typeof a.resultsId === 'string' && /^res-[0-9a-z]{1,13}$/.test(a.resultsId) ? a.resultsId : undefined;
  if (resultsId) action.resultsId = resultsId;
  if (Array.isArray(a.refs)) {
    const refs = [...new Set((a.refs as unknown[]).filter((r): r is string => typeof r === 'string' && /^r\d{1,3}$/.test(r)))].slice(0, 50);
    if (refs.length) action.refs = refs;
  }
  if (isSnoozeOptionId(a.option)) action.option = a.option;
  if (typeof a.customDate === 'string' && a.customDate.length <= 64) action.customDate = a.customDate;
  const undoId = shortId(a.undoId);
  if (undoId) action.undoId = undoId;
  if (a.retry === true) action.retry = true;
  return action;
}

const STT_IDS: readonly SttProviderId[] = ['deepgram-flux', 'elevenlabs-scribe', 'webspeech'];
const TTS_IDS: readonly TtsProviderId[] = ['deepgram-aura', 'elevenlabs', 'webspeech'];
const MAX_METRIC_MS = 10 * 60_000;
const MAX_SPOKEN_CHARS = 8000;

function metricMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_METRIC_MS ? Math.round(value) : undefined;
}

function shortId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
}

/** The client's timings of its previous voice turn; anything malformed is dropped (it is diagnostics, never trusted). */
export function parseClientMetrics(value: unknown): ClientTurnMetrics | undefined {
  const m = asRecord(value);
  const turnId = shortId(m.turnId);
  const stt = STT_IDS.find((id) => id === m.sttProvider);
  const tts = TTS_IDS.find((id) => id === m.ttsProvider);
  if (!turnId || !stt || !tts) return undefined;
  const out: ClientTurnMetrics = { turnId, sttProvider: stt, ttsProvider: tts };
  for (const key of ['utteranceMs', 'endpointMs', 'requestMs', 'firstEventMs', 'firstTextMs', 'firstAudioMs'] as const) {
    const ms = metricMs(m[key]);
    if (ms !== undefined) out[key] = ms;
  }
  if (typeof m.interrupted === 'boolean') out.interrupted = m.interrupted;
  if (typeof m.reflex === 'boolean') out.reflex = m.reflex;
  return out;
}

/** The turn's idempotency key: `voice.turnId` (any mode) or a top-level `turnId`. Absent = the turn is not idempotent. */
export function parseTurnId(body: Record<string, unknown>): string | undefined {
  return shortId(asRecord(body.voice).turnId) ?? shortId(body.turnId);
}

/** `voice` of POST /api/agent/turn (docs/VOICE-V3.md §5). */
export function parseVoiceExtras(value: unknown): VoiceTurnExtras | undefined {
  if (value === undefined || value === null) return undefined;
  const v = asRecord(value);
  const extras: VoiceTurnExtras = {};
  const interrupted = asRecord(v.interrupted);
  if (typeof interrupted.spokenText === 'string') extras.interrupted = { spokenText: interrupted.spokenText.slice(0, MAX_SPOKEN_CHARS) };
  const client = parseClientMetrics(v.client);
  if (client) extras.client = client;
  if (typeof v.reflex === 'boolean') extras.reflex = v.reflex;
  const turnId = shortId(v.turnId);
  if (turnId) extras.turnId = turnId;
  if (v.attention === 'screen' || v.attention === 'eyes-free') extras.attention = v.attention;
  const cardAction = parseCardAction(v.cardAction);
  if (cardAction) extras.cardAction = cardAction;
  const displayed = threadIdOf(v.displayedThreadId);
  if (displayed) extras.displayedThreadId = displayed;
  const reading = parseReadingReport(v.reading);
  if (reading) extras.reading = reading;
  if (v.ui === 'v2') extras.ui = 'v2';
  const heard = asRecord(v.summarySentence);
  const heardThread = threadIdOf(heard.threadId);
  if (heardThread && Number.isInteger(heard.sentence) && (heard.sentence as number) >= 0 && (heard.sentence as number) < 10) extras.summarySentence = { threadId: heardThread, sentence: heard.sentence as number };
  return extras;
}

export function parseTz(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

function stringList(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === 'string').slice(0, max);
}

export function parseFocusPatch(value: unknown): Partial<SessionFocus> | undefined {
  if (value === undefined || value === null) return undefined;
  const f = asRecord(value);
  const patch: Partial<SessionFocus> = {};
  if (typeof f.folder === 'string' && (FOLDERS as string[]).includes(f.folder)) patch.folder = f.folder as MailFolderId;
  if ('threadId' in f) patch.threadId = typeof f.threadId === 'string' && f.threadId ? f.threadId : undefined;
  const queue = stringList(f.queue, MAX_QUEUE);
  if (queue) patch.queue = queue;
  if (typeof f.index === 'number' && Number.isInteger(f.index)) patch.index = f.index;
  if (f.queueSource === 'folder' || f.queueSource === 'priority') patch.queueSource = f.queueSource;
  return patch;
}

function optionalStringList(value: unknown): string[] | undefined {
  const list = stringList(value, 50);
  return list && list.length ? list : undefined;
}

/** Accepts the DraftCard's EmailDraft; `null` clears the draft; `undefined` = untouched. */
export function parseDraftPatch(value: unknown): EmailDraft | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const d = asRecord(value);
  const type = d.type === 'reply' || d.type === 'forward' || d.type === 'new' ? d.type : 'new';
  return {
    threadId: typeof d.threadId === 'string' ? d.threadId : undefined,
    to: stringList(d.to, 50) || [],
    cc: optionalStringList(d.cc),
    bcc: optionalStringList(d.bcc),
    subject: typeof d.subject === 'string' ? d.subject : '',
    body: typeof d.body === 'string' ? d.body : '',
    quotedContent: typeof d.quotedContent === 'string' ? d.quotedContent : undefined,
    type,
    inReplyTo: typeof d.inReplyTo === 'string' ? d.inReplyTo : undefined,
    references: typeof d.references === 'string' ? d.references : undefined,
    attachments: Array.isArray(d.attachments) ? (d.attachments as EmailDraft['attachments']) : undefined,
    gmailDraftId: typeof d.gmailDraftId === 'string' ? d.gmailDraftId : undefined,
    // The AI-added phrases the card still marks (§11.5); absent = as stored while the body is unchanged (draft-builder carryAdded).
    ...(Array.isArray(d.added) ? { added: d.added.filter((p): p is string => typeof p === 'string').slice(0, 20) } : {}),
  };
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return asRecord(await req.json());
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}
