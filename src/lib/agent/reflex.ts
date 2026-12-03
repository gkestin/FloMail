/**
 * Reflex layer (docs/VOICE-V3.md §6.3): short, unambiguous voice commands that
 * skip the model entirely. Pure matching here; loop.ts runs the SAME tool
 * functions through the registry, so events, ledger, undo and history are
 * identical to a model-driven call — only ~1 s faster.
 *
 * The rule is exactness: an utterance is normalised (lower case, punctuation
 * and fillers removed) and must equal one of a small set of phrasings, at most
 * six words. Anything else — "archive all of these", "don't archive it",
 * "archive it and snooze the next" — goes to the model.
 */
import type { SnoozeOptionId } from '@/lib/snooze-options';
import type { AttentionMode, LastOffer } from './types';

export type ReflexAction =
  | { kind: 'tool'; tool: string; args: Record<string, unknown> }
  /** A spoken answer that needs no tool ("no" to an offer). */
  | { kind: 'say'; text: string }
  /** "stop" / "wait" with nothing to stop: the client already cut the audio; nothing to do or say. */
  | { kind: 'silent' }
  /** "I'm not looking" / "I'm looking": switch Brief / Full (docs/VOICE-UX.md §10). */
  | { kind: 'attention'; mode: AttentionMode };

export interface ReflexState {
  hasThread: boolean;
  hasDraft: boolean;
  /** The draft is the one on screen (a new email, or a reply to the email in focus). Absent: assumed. */
  draftHere?: boolean;
  /** A send has not been claimed by a committer yet (types.ts sendIsPending); never a clock test. */
  sendPending: boolean;
  /** When that send was armed. */
  sendArmedAt?: number;
  /** A committer has claimed the send: "undo" still goes to undo_send, which answers truthfully ("too late"). */
  sendCommitting?: boolean;
  /** When the last undoable action happened — only while its undo window is still open. */
  lastActionAt?: number;
  /** No email is open but the voice queue has emails still to do ("next" starts there). */
  queueAhead?: boolean;
  /** A batch preview is waiting for confirmation: every word must reach the model. */
  batchPending: boolean;
  /** The app's literal question that still stands for this turn (loop.ts standingOffer), if any. */
  lastOffer?: LastOffer['kind'];
  /** A read of the email on screen has a place (the client's report or the session's cursor): "keep reading" continues it. */
  canResume?: boolean;
  /** lastOffer 'action': what "yes" runs (the app recorded it when it made the offer). */
  offerCall?: { tool: string; args: Record<string, unknown> };
  /** A web page fills the card (focus subject 'page'): "read it" / "keep reading" read the page. */
  onPage?: boolean;
  /** Web results were shown in the previous turn: "read it" asks which (§14.4). */
  webJustShown?: boolean;
  /** "Undo" goes to the undo stack's own ordering first: a newer pending unsubscribe, or a reminder on the pending send (§14.1). */
  undoFirst?: boolean;
  /** The most recently shown list, while fresh (docs/VOICE-TOOLS.md §14.4): ordinals mean it. */
  list?: { kind: 'mail' | 'web'; size: number; /** Rows on screen ("the last one" = the last of these). */ shown?: number };
}

export const MAX_REFLEX_WORDS = 6;
const FILLERS = new Set(['um', 'uh', 'uhm', 'er', 'please', 'okay', 'ok', 'just', 'hey']);

/** Lower case, no punctuation, no fillers, single spaces. */
export function normalizeUtterance(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !FILLERS.has(w))
    .join(' ');
}

const ARCHIVE = /^archive( (it|this|that)( (one|email|message))?| (the|this|that) (email|message))?$/;
const NEXT = /^(skip|skip (it|this|that)( one)?|move on|(go to |move to |on to )?(the )?next( (one|email|message))?)$/;
const PREVIOUS = /^((go )?back one|(go to |go back to )?(the )?previous( (one|email|message))?)$/;
/** "Back" = up one level (the focus stack: a result → the results → the email left); with nothing above it, the previous email. */
const BACK = /^(back|go back|take me back)$/;
const ORDINALS: Record<string, number> = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5, sixth: 6, seventh: 7, eighth: 8, one: 1, two: 2, three: 3, four: 4, five: 5 };
const ORDINAL = /^(open |show me |show |go to |pull up )?(the )?(first|second|third|fourth|fifth|sixth|seventh|eighth|last|1st|2nd|3rd|4th|5th|number (one|two|three|four|five))( one| result| email| message| link| page| source)?$/;
const UNDO = /^(undo|undo (it|that|this)|take (it|that) back)$/;
const UNDO_SEND = /^(undo (the |that )?send|unsend( it| that)?|dont send( it| that)?|do not send( it| that)?)$/;
const UNDO_ACTION = /^undo (the |that )?(archive|archiving|snooze|star|move|last one|last action)$/;
const KEEP_READING = /^(keep reading|keep going|continue|continue reading|go on|read on|read the rest|read more)$/;
const READ = /^read (it|this|that|this one|the email|the message)( (to me|out loud|aloud))?$/;
const READ_DRAFT = /^(read (it|that|the draft|my draft) back( to me)?|read (the|my) draft( (to me|out loud|aloud))?)$/;
const SEND = /^((yes |yeah |yep )?(go ahead and )?send( (it|that|this))?( off| now)?|send the (email|reply|draft))$/;
const YES = /^(yes|yeah|yep|yup|sure|go ahead|do it|go for it|sounds good|looks good|yes do it|yes go ahead)$/;
const NO = /^(no|nope|nah|not now|not yet|no thanks|dont)$/;
const STOP = /^(stop|stop talking|cancel|never mind|nevermind|wait|hold on|pause|quiet|be quiet)$/;
const SNOOZE = /^snooze( (it|this|that))?( (until|till|til|to|for))? (.+)$/;
const NOT_LOOKING = /^(im|i am) (not looking|just listening|listening)( at (it|the screen|my phone))?( now| only)?$/;
const LOOKING = /^(im|i am) (looking|watching)( at (it|the screen|my phone))?( now)?$/;
/** "Where does it say that?" — the pointer of the summary sentence just heard (§12.7.1). Never a bare "where is that?" (a place). */
const PASSAGE = /^(where does it say (that|this|so)|where did (it|she|he|they) say (that|this)|where (is|was) (that|this) from|wheres (that|this) from|where (is|was) (that|this) in the (email|message)|where does (that|this) come from|where do you see (that|this)|show me where( it says (that|this|so))?|show me (the passage|the source|where that is))$/;

const SNOOZE_PRESETS: ReadonlyArray<[RegExp, SnoozeOptionId]> = [
  [/^tomorrow( morning)?$/, 'tomorrow'],
  [/^(next )?monday$|^next week$/, 'next_week'],
  [/^(tonight|later today|later|this evening)$/, 'later_today'],
  [/^(this |the )?weekend$/, 'this_weekend'],
  [/^(30|thirty) minutes$|^(a )?half (an )?hour$/, 'in_30_minutes'],
  [/^(an|a|one|1) hour$/, 'in_1_hour'],
  [/^(3|three) hours$/, 'in_3_hours'],
];

function tool(name: string, args: Record<string, unknown> = {}): ReflexAction {
  return { kind: 'tool', tool: name, args };
}

function snoozePreset(rest: string): SnoozeOptionId | null {
  for (const [pattern, id] of SNOOZE_PRESETS) if (pattern.test(rest)) return id;
  return null;
}

function answerToOffer(yes: boolean, state: ReflexState): ReflexAction | null {
  if (state.lastOffer === 'action') {
    if (!yes) return { kind: 'say', text: 'Okay.' };
    return state.offerCall ? tool(state.offerCall.tool, state.offerCall.args) : null;
  }
  if (state.lastOffer === 'send') {
    if (!yes) return { kind: 'say', text: 'Okay, not sending. What should I change?' };
    return state.hasDraft && !state.sendPending ? tool('send_email', { confirm: 'confirmed' }) : null;
  }
  if (!yes) return { kind: 'say', text: 'Okay.' };
  if (state.onPage) return tool('read_page');
  return state.hasThread ? tool('read_email_aloud', { which: 'latest' }) : null;
}

/**
 * "stop" / "wait" / "cancel". While a send is pending the voice client handles
 * these itself (it calls POST /api/agent/action {kind:'undo_send'} without a
 * turn); this branch is for a typed turn, or a client that did not.
 */
function stopAction(utterance: string, state: ReflexState): ReflexAction | null {
  if (state.sendPending) return tool('undo_send');
  // With a draft on screen "cancel" may mean "discard it": the model decides.
  if (state.hasDraft && /^(cancel|never ?mind)$/.test(utterance)) return null;
  if (state.lastOffer) return null;
  return { kind: 'silent' };
}

/**
 * A bare "undo" in voice (docs/VOICE-UX.md §7.7, §11): while a send is pending it
 * always cancels the SEND (never another action); otherwise it pops the newest
 * entry of the undo stack. A send already claimed by a committer still goes to
 * undo_send, which answers truthfully ("too late"). "Undo the archive" (named)
 * is UNDO_ACTION and reaches undo_last_action.
 */
function undoAction(state: ReflexState): ReflexAction {
  if (state.undoFirst) return tool('undo_last_action');
  return tool(state.sendPending || state.sendCommitting ? 'undo_send' : 'undo_last_action');
}

/** "Open the second one" (§14.4): the most recently shown list; null when there is none or no such row. */
function ordinalAction(utterance: string, state: ReflexState): ReflexAction | null {
  const m = ORDINAL.exec(utterance);
  if (!m || !state.list) return null;
  const word = m[4] ?? m[3];
  const n = word === 'last' ? state.list.shown ?? state.list.size : ORDINALS[word];
  if (!n || (state.list.kind === 'mail' && n > state.list.size)) return null;
  return tool('open_ref', { ref: `${state.list.kind === 'web' ? 'w' : 'r'}${n}` });
}

function threadAction(utterance: string, state: ReflexState): ReflexAction | null {
  // At the inbox with emails still to do in the voice queue, "next" starts on the first of them.
  if (!state.hasThread) return state.queueAhead && NEXT.test(utterance) ? tool('go_to_next_email') : null;
  if (ARCHIVE.test(utterance)) return tool('archive_email');
  if (NEXT.test(utterance)) return tool('go_to_next_email');
  if (PREVIOUS.test(utterance)) return tool('go_to_previous_email');
  // With a draft on screen, the draft holds the stage: "read it" is the draft, from the top (recipients, then the body);
  // "read the email" is the email the reply is to — the model decides that one (a new email has none).
  if (READ.test(utterance)) return state.hasDraft ? (state.draftHere === false || /\bthe (email|message)\b/.test(utterance) ? null : tool('read_draft_aloud', { read: true })) : tool('read_email_aloud', { which: 'latest' });
  // Only with a place to continue from; otherwise the model hears "no read-aloud is in progress" (VOICE-UX edge case 13).
  if (KEEP_READING.test(utterance) && state.canResume) return tool('read_email_aloud', { resume: true });
  const snooze = SNOOZE.exec(utterance);
  const preset = snooze ? snoozePreset(snooze[snooze.length - 1]) : null;
  return preset ? tool('snooze_email', { snooze_until: preset }) : null;
}

/** What follows the last sentence break ("…within five seconds. Stop." → "Stop."). */
function lastClause(text: string): string {
  const clauses = text.split(/[.!?…]+\s+/).map((c) => c.trim()).filter(Boolean);
  return clauses.length > 1 ? clauses[clauses.length - 1] : '';
}

/**
 * Speaker echo: the microphone picked up the agent's own "Sent — say undo
 * within five seconds…" and the user's "Stop." in ONE transcript. While a
 * send is pending, an utterance whose last clause is exactly a stop / undo
 * phrase is that command — cancelling a send is always the safe reading.
 */
function stopAfterEcho(text: string, state: ReflexState): ReflexAction | null {
  if (!state.sendPending && !state.sendCommitting) return null;
  const tail = normalizeUtterance(lastClause(text));
  if (!tail || tail.split(' ').length > MAX_REFLEX_WORDS) return null;
  return STOP.test(tail) || UNDO.test(tail) || UNDO_SEND.test(tail) ? tool('undo_send') : null;
}

/** The reflex for an utterance, or null when the model must handle it. */
export function matchReflex(text: string, state: ReflexState): ReflexAction | null {
  if (state.batchPending) return null;
  const echoed = stopAfterEcho(text, state);
  if (echoed) return echoed;
  const utterance = normalizeUtterance(text);
  if (!utterance || utterance.split(' ').length > MAX_REFLEX_WORDS) return null;
  if (NOT_LOOKING.test(utterance)) return { kind: 'attention', mode: 'eyes-free' };
  if (LOOKING.test(utterance)) return { kind: 'attention', mode: 'screen' };
  if (STOP.test(utterance)) return stopAction(utterance, state);
  if (UNDO_SEND.test(utterance)) return tool('undo_send');
  if (UNDO_ACTION.test(utterance)) return tool('undo_last_action');
  if (UNDO.test(utterance)) return undoAction(state);
  if (state.lastOffer && (YES.test(utterance) || NO.test(utterance))) return answerToOffer(YES.test(utterance), state);
  if (SEND.test(utterance)) return state.hasDraft && !state.sendPending ? tool('send_email', { confirm: 'confirmed' }) : null;
  if (READ_DRAFT.test(utterance)) return state.hasDraft ? tool('read_draft_aloud', { read: true }) : null;
  const ordinal = ordinalAction(utterance, state);
  if (ordinal) return ordinal;
  // "Read it" means the page on screen; right after web results it could mean either — ask once (§14.4).
  if (state.onPage && KEEP_READING.test(utterance)) return tool('read_page', { resume: true });
  if (state.onPage && READ.test(utterance)) return tool('read_page');
  if (state.webJustShown && READ.test(utterance)) return { kind: 'say', text: 'The email or the web page?' };
  if (BACK.test(utterance)) return tool('go_back');
  // The evidence of the last line heard (a summary sentence, an answer's quote) — or "nothing to point to" (C0.2).
  if (PASSAGE.test(utterance)) return tool('show_passage');
  return threadAction(utterance, state);
}

const READ_OFFER = /^(want|would you like) me to read (it|this|that)( to you| out loud| aloud)?\?$/i;

/**
 * Did the agent's reply END with the literal offer to read the email? (The
 * 'send' offer is never inferred from what the model said: only the app's own
 * canned questions set it — tools/read-aloud.ts, tools/send.ts.)
 */
export function detectReadOffer(spoken: string): boolean {
  const sentences = spoken.trim().match(/[^.!?]+[.!?]+/g) || [];
  return READ_OFFER.test((sentences[sentences.length - 1] || '').trim());
}

const AFFIRMATIVE = /^(yes|yeah|yep|yup|sure|go ahead|do it|go for it|sounds good|looks good|yes do it|yes go ahead|correct|thats right)$/;
const NEGATED = /\b(dont|do not|not|never|wait|hold|stop|cancel|shouldnt|cant|cannot)\b/;
const SEND_VERB = '(send|ship|fire)( (it|that|this|them|the (email|reply|draft|message|response)|my (reply|draft|email|message)))?( (off|out|now|then|right away|right now))*';
const SEND_COMMAND = new RegExp(`^((yes|yeah|yep|sure|great|perfect|good|fine|looks good|sounds good|thats (good|fine|great|perfect)|go ahead( and)?|and|now|then) )*${SEND_VERB}$`);
const SEND_AT_END = new RegExp(`\\b(and|then) ${SEND_VERB}$`);
const MAX_SEND_COMMAND_WORDS = 40;

/** "yes", "go ahead", "looks good" — an answer that only means something next to the question it answers. */
export function isAffirmative(text: string): boolean {
  return AFFIRMATIVE.test(normalizeUtterance(text));
}

/**
 * THE SEND GATE's test of the user's own words (tools/send.ts): did THIS
 * utterance ask to send? A command ("send it", "yes send it", "looks good,
 * send it off") or a request that ends in one ("reply that I'm in and send
 * it"). Questions about sending and anything negated ("don't send it yet") do
 * not count. Deliberately narrow: a miss costs one "Send it to …?" question,
 * a false hit sends mail.
 */
export function expressesSendIntent(text: string): boolean {
  const utterance = normalizeUtterance(text);
  if (!utterance || utterance.split(' ').length > MAX_SEND_COMMAND_WORDS || NEGATED.test(utterance)) return false;
  if (/\?\s*$/.test(text.trim())) return false;
  return SEND_COMMAND.test(utterance) || SEND_AT_END.test(utterance);
}

/**
 * A failed tool result as something to say: the leading "ERROR:" and any
 * instruction meant for the model ("Ask the user…", "Call prepare_draft…") dropped.
 */
export function speakableFailure(content: string): string {
  const sentences = content.replace(/^ERROR:\s*/, '').match(/[^.!?]+[.!?]+/g) || [];
  const kept: string[] = [];
  for (const sentence of sentences.map((s) => s.trim())) {
    if (/_/.test(sentence) || /^(ask|offer|call|use|tell)\b/i.test(sentence)) break;
    kept.push(sentence);
    if (kept.length === 2) break;
  }
  return kept.join(' ') || "Sorry, that didn't work.";
}
