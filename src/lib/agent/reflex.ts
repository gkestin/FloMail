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
import type { LastOffer } from './types';

export type ReflexAction =
  | { kind: 'tool'; tool: string; args: Record<string, unknown> }
  /** A spoken answer that needs no tool ("no" to an offer). */
  | { kind: 'say'; text: string }
  /** "stop" / "wait" with nothing to stop: the client already cut the audio; nothing to do or say. */
  | { kind: 'silent' };

export interface ReflexState {
  hasThread: boolean;
  hasDraft: boolean;
  /** A send is inside its undo window. */
  sendPending: boolean;
  /** A batch preview is waiting for confirmation: every word must reach the model. */
  batchPending: boolean;
  lastOffer?: LastOffer['kind'];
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
const PREVIOUS = /^(back|go back|(go )?back one|(go to |go back to )?(the )?previous( (one|email|message))?)$/;
const UNDO = /^(undo|undo (it|that|this)|undo (the )?send|unsend( it)?|take (it|that) back)$/;
const READ = /^read (it|this|that|this one|the email|the message)( (to me|out loud|aloud))?$/;
const READ_DRAFT = /^(read (it|that|the draft|my draft) back( to me)?|read (the|my) draft( (to me|out loud|aloud))?)$/;
const SEND = /^((yes |yeah |yep )?(go ahead and )?send( (it|that|this))?( off| now)?|send the (email|reply|draft))$/;
const YES = /^(yes|yeah|yep|yup|sure|go ahead|do it|go for it|sounds good|yes do it)$/;
const NO = /^(no|nope|nah|not now|not yet|no thanks|dont)$/;
const STOP = /^(stop|stop talking|cancel|never mind|nevermind|wait|hold on|pause|quiet|be quiet)$/;
const SNOOZE = /^snooze( (it|this|that))?( (until|till|til|to|for))? (.+)$/;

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
  if (state.lastOffer === 'send') {
    if (!yes) return { kind: 'say', text: 'Okay, not sending. What should I change?' };
    return state.hasDraft && !state.sendPending ? tool('send_email', { confirm: 'confirmed' }) : null;
  }
  if (!yes) return { kind: 'say', text: 'Okay.' };
  return state.hasThread ? tool('read_email_aloud', { which: 'latest' }) : null;
}

function stopAction(utterance: string, state: ReflexState): ReflexAction | null {
  // Right after a send, "stop" / "wait" / "cancel" means: do not send it.
  if (state.sendPending) return tool('undo_send');
  // With a draft on screen "cancel" may mean "discard it": the model decides.
  if (state.hasDraft && /^(cancel|never ?mind)$/.test(utterance)) return null;
  if (state.lastOffer) return null;
  return { kind: 'silent' };
}

function threadAction(utterance: string, state: ReflexState): ReflexAction | null {
  if (!state.hasThread) return null;
  if (ARCHIVE.test(utterance)) return tool('archive_email');
  if (NEXT.test(utterance)) return tool('go_to_next_email');
  if (PREVIOUS.test(utterance)) return tool('go_to_previous_email');
  // With a draft on screen "read it" is ambiguous (the email or the draft): the model decides.
  if (READ.test(utterance)) return state.hasDraft ? null : tool('read_email_aloud', { which: 'latest' });
  const snooze = SNOOZE.exec(utterance);
  const preset = snooze ? snoozePreset(snooze[snooze.length - 1]) : null;
  return preset ? tool('snooze_email', { snooze_until: preset }) : null;
}

/** The reflex for an utterance, or null when the model must handle it. */
export function matchReflex(text: string, state: ReflexState): ReflexAction | null {
  if (state.batchPending) return null;
  const utterance = normalizeUtterance(text);
  if (!utterance || utterance.split(' ').length > MAX_REFLEX_WORDS) return null;
  if (STOP.test(utterance)) return stopAction(utterance, state);
  if (UNDO.test(utterance)) return tool(state.sendPending ? 'undo_send' : 'undo_last_action');
  if (state.lastOffer && (YES.test(utterance) || NO.test(utterance))) return answerToOffer(YES.test(utterance), state);
  if (SEND.test(utterance)) return state.hasDraft && !state.sendPending ? tool('send_email', { confirm: 'confirmed' }) : null;
  if (READ_DRAFT.test(utterance)) return state.hasDraft ? tool('read_draft_aloud') : null;
  return threadAction(utterance, state);
}

/**
 * Did the agent just end on a yes/no question the reflex layer can answer?
 * 'send' after a draft read-back ("Send it, or change something?"), 'read'
 * after an offer to read. Checked on the last sentence only.
 */
export function detectOffer(spoken: string, hasDraft: boolean): LastOffer['kind'] | undefined {
  const sentences = spoken.trim().match(/[^.!?]+[.!?]+/g) || [];
  const last = (sentences[sentences.length - 1] || '').trim();
  if (!last.endsWith('?')) return undefined;
  if (hasDraft && /\bsend\b/i.test(last)) return 'send';
  if (/\bread (it|this|that|the (email|message|whole thing))\b/i.test(last)) return 'read';
  return undefined;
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
