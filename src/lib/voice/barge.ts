/**
 * Barge-in, echo and local stop-word rules (docs/VOICE-V3.md §3.6–3.7). Pure.
 *
 *  - Echo: interim text whose words all appear in what the agent said in the
 *    last few seconds is the speaker leaking into the mic — ignore it.
 *  - Barge-in while the agent is busy needs >= 2 fresh words, or one command word.
 *  - "stop / wait / pause / quiet / hold on" act locally on INTERIM text.
 */
import { words } from './text';

/** One of these alone is enough to interrupt the agent. */
const COMMAND_WORDS = new Set([
  'archive', 'skip', 'next', 'snooze', 'read', 'reply', 'send', 'undo', 'yes', 'no', 'yep', 'nope',
  'stop', 'wait', 'pause', 'quiet', 'cancel', 'delete', 'star', 'back', 'previous', 'repeat', 'continue',
  'discard', 'forward', 'open', 'summarize', 'unsubscribe', 'done',
]);

const STOP_CORE = new Set(['stop', 'wait', 'pause', 'quiet', 'shh', 'shush', 'enough']);
const POLITE_LEAD = new Set(['ok', 'okay', 'please', 'hey', 'oh', 'alright', 'uh', 'um', 'no', 'just']);
/** Words that may surround a stop phrase without turning it into a request. */
const STOP_PADDING = new Set([
  'ok', 'okay', 'please', 'hey', 'oh', 'alright', 'uh', 'um', 'no', 'just', 'it', 'that', 'now', 'there', 'reading',
  'talking', 'be', 'thanks', 'thank', 'you', 'a', 'one', 'second', 'sec', 'minute', 'moment', "that's", 'right',
]);

export function isCommandWord(word: string): boolean {
  return COMMAND_WORDS.has(word);
}

/** True when `word` is (a form of) something the agent just said: "archive" ~ "archived". */
export function echoMatch(word: string, agentWords: readonly string[]): boolean {
  for (const a of agentWords) {
    if (a === word) return true;
    if (word.length >= 4 && a.length >= 4 && (a.startsWith(word) || word.startsWith(a))) return true;
  }
  return false;
}

export interface EchoAnalysis {
  /** Words the agent did not say recently. */
  fresh: string[];
  /** Leading words that are echo (stripped from what is shown and sent). */
  echoPrefix: number;
}

export function analyzeEcho(heard: readonly string[], agentWords: readonly string[]): EchoAnalysis {
  if (!agentWords.length) return { fresh: [...heard], echoPrefix: 0 };
  const fresh: string[] = [];
  let echoPrefix = 0;
  let leading = true;
  for (const w of heard) {
    if (echoMatch(w, agentWords)) {
      if (leading) echoPrefix += 1;
    } else {
      leading = false;
      fresh.push(w);
    }
  }
  return { fresh, echoPrefix };
}

/** Number of leading words that form a stop phrase ("okay stop", "hold on"), else 0. */
export function leadingStopWords(heard: readonly string[]): number {
  let i = 0;
  while (i < heard.length && POLITE_LEAD.has(heard[i])) i += 1;
  if (i >= heard.length) return 0;
  if (STOP_CORE.has(heard[i])) return i + 1;
  if (heard[i] === 'hold' && heard[i + 1] === 'on') return i + 2;
  if (heard[i] === 'shut' && heard[i + 1] === 'up') return i + 2;
  return 0;
}

/** The whole utterance is a stop phrase: nothing for the brain to do. */
export function isStopOnly(text: string): boolean {
  const w = words(text);
  if (!w.length) return false;
  let core = false;
  for (let i = 0; i < w.length; i++) {
    if (STOP_CORE.has(w[i])) {
      core = true;
    } else if ((w[i] === 'hold' && w[i + 1] === 'on') || (w[i] === 'shut' && w[i + 1] === 'up')) {
      core = true;
      i += 1;
    } else if (!STOP_PADDING.has(w[i])) {
      return false;
    }
  }
  return core;
}

export type Admission =
  | { admit: false; reason: 'empty' | 'echo' | 'too_short' | 'voice_interrupt_off' }
  | { admit: true; echoPrefix: number; stop: boolean; bargeIn: boolean };

export interface AdmissionContext {
  /** The agent is speaking, thinking or running a tool. */
  agentBusy: boolean;
  /** Audio is audibly playing right now. */
  agentAudible: boolean;
  /** Settings → "Interrupt by voice". */
  voiceInterrupt: boolean;
  /** Words the agent spoke in the last ~6 s. */
  agentWords: readonly string[];
}

/** Should this piece of STT text start (or count as) a user utterance? */
export function admit(text: string, ctx: AdmissionContext): Admission {
  const heard = words(text);
  if (!heard.length) return { admit: false, reason: 'empty' };
  const { fresh, echoPrefix } = analyzeEcho(heard, ctx.agentWords);
  if (!fresh.length) return { admit: false, reason: 'echo' };
  const stop = leadingStopWords(fresh) > 0;
  if (!ctx.agentBusy) return { admit: true, echoPrefix, stop: false, bargeIn: false };
  if (ctx.agentAudible && !ctx.voiceInterrupt) return { admit: false, reason: 'voice_interrupt_off' };
  const command = stop || fresh.some(isCommandWord);
  // Mostly the agent's own words with a couple of mis-heard ones is still echo, not a new request.
  if (!command && fresh.length * 2 < heard.length) return { admit: false, reason: 'echo' };
  if (command || fresh.length >= 2) return { admit: true, echoPrefix, stop, bargeIn: true };
  return { admit: false, reason: 'too_short' };
}
