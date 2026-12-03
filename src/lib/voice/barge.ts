/**
 * Barge-in, echo and local stop-word rules (docs/VOICE-V3.md §3.6–3.7). Pure.
 *
 *  - Echo: the agent's own voice leaking from the speaker into the mic. It is
 *    only looked for while agent audio is audible (plus a short tail), and it
 *    is recognised as an in-order contiguous RUN of what was just played —
 *    not as a bag of words. Text is either all echo (dropped) or the user's
 *    (kept verbatim): nothing is ever stripped from what is shown and sent.
 *    When the agent is silent nothing is filtered.
 *  - Barge-in while the agent is busy needs >= 2 words, or one command word.
 *  - "stop / wait / pause / quiet / hold on" act locally on INTERIM text.
 */
import { words } from './text';

/** One of these alone is enough to interrupt the agent (commands and short answers). */
const COMMAND_WORDS = new Set([
  'archive', 'skip', 'next', 'snooze', 'read', 'reply', 'send', 'undo', 'stop', 'wait', 'pause', 'quiet', 'cancel',
  'delete', 'star', 'back', 'previous', 'repeat', 'continue', 'discard', 'forward', 'open', 'summarize', 'unsubscribe', 'done',
  'yes', 'yeah', 'yep', 'sure', 'okay', 'ok', 'correct', 'right', 'thanks', 'no', 'nope',
]);

const STOP_CORE = new Set(['stop', 'wait', 'pause', 'quiet', 'shh', 'shush', 'enough']);
/** While a send is inside its undo window these also mean "do not send". */
const CANCEL_CORE = new Set([...STOP_CORE, 'no', 'nope', 'cancel', 'undo', "don't", 'dont']);
const POLITE_LEAD = new Set(['ok', 'okay', 'please', 'hey', 'oh', 'alright', 'uh', 'um', 'no', 'just']);
/** Words that may surround a stop phrase without turning it into a request. */
const STOP_PADDING = new Set([
  'ok', 'okay', 'please', 'hey', 'oh', 'alright', 'uh', 'um', 'no', 'just', 'it', 'that', 'now', 'there', 'reading',
  'talking', 'be', 'thanks', 'thank', 'you', 'a', 'one', 'second', 'sec', 'minute', 'moment', "that's", 'right',
]);
const CANCEL_PADDING = new Set([...STOP_PADDING, 'send', 'sending', 'do', 'not', 'the', 'email', 'message', 'yet', 'this']);

export function isCommandWord(word: string): boolean {
  return COMMAND_WORDS.has(word);
}

/**
 * Backchannel while the agent is audibly talking (VOICE-UX L17): "ok", "yeah",
 * "mm", "alright" do not stop it. (A talked-over "Yeah." still answers a
 * question if the agent stops within DEFERRED_FINAL_MS — turn-manager.)
 */
const BACKCHANNEL = new Set(['ok', 'okay', 'yeah', 'yep', 'yup', 'mm', 'mmm', 'mhm', 'mmhm', 'hmm', 'hm', 'uh', 'um', 'huh', 'alright', 'all', 'right', 'uhhuh', 'uh-huh']);

export function isBackchannel(word: string): boolean {
  return BACKCHANNEL.has(word);
}

/** Same word, or a form of it: "archive" ~ "archived", "read" ~ "reading". */
export function wordsAlike(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a));
}

// ---------------------------------------------------------------------------
// Echo
// ---------------------------------------------------------------------------

export interface EchoWord {
  word: string;
  /** Wall-clock ms when the word started playing; later than `now` for words about to play. */
  at: number;
}

/** What the agent has audibly said in the current stretch of speech, in play order. */
export interface EchoReference {
  /** Agent audio is audible now, or stopped less than ECHO_TAIL_MS ago. */
  active: boolean;
  words: readonly EchoWord[];
  now: number;
}

/** After audio stops, late transcripts of it are still expected for this long. */
export const ECHO_TAIL_MS = 1200;
/** An echoed word reaches the recogniser (as interim text) within this of being played. */
export const ECHO_RECENT_MS = 1500;
/** A final transcript also waits for the provider's end-of-turn silence. */
export const ECHO_RECENT_FINAL_MS = 3000;
/**
 * Text of a provider turn that already contained echo (its cumulative
 * transcript, its late final). Wider, but still bounded: a word the agent said
 * ten seconds ago is the user's, whatever came before it in the turn.
 */
export const ECHO_RECENT_STICKY_MS = 4000;
/**
 * A long run of the agent's own words (ECHO_LONG_RUN words or more, matched in order) is its echo however
 * late the recogniser delivers it — nobody repeats six of the agent's words back to it — as long as those
 * words were played within this window (a recogniser can lag the voice by seconds under load).
 */
export const ECHO_LONG_RUN = 6;
export const ECHO_LONG_RUN_MS = 9000;
/**
 * The last words of a transcript are a recogniser's least certain (they are revised as audio comes in):
 * a tail of words the agent itself said within this window is the echo misheard, not someone talking.
 */
export const ECHO_TAIL_WINDOW_MS = 8000;

interface RunMatch {
  errors: number;
  /** Index (in the reference) of the last word the run matched; -1 when nothing matched. */
  lastRef: number;
  /** Indices of heard words that matched nothing. */
  unmatched: number[];
}

/**
 * Best alignment of `heard` against ANY contiguous stretch of `ref` (Sellers'
 * approximate substring matching), preferring the most recent stretch on ties.
 */
function alignRun(heard: readonly string[], ref: readonly EchoWord[]): RunMatch {
  const n = heard.length;
  const m = ref.length;
  const width = m + 1;
  const dist = new Uint16Array((n + 1) * width);
  for (let i = 1; i <= n; i++) dist[i * width] = i;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sub = dist[(i - 1) * width + (j - 1)] + (wordsAlike(heard[i - 1], ref[j - 1].word) ? 0 : 1);
      const ins = dist[(i - 1) * width + j] + 1; // heard word that is not in the reference
      const del = dist[i * width + (j - 1)] + 1; // reference word the recogniser skipped
      dist[i * width + j] = Math.min(sub, ins, del);
    }
  }
  let end = 0;
  for (let j = 1; j <= m; j++) if (dist[n * width + j] <= dist[n * width + end]) end = j;
  const unmatched: number[] = [];
  let lastRef = -1;
  let i = n;
  let j = end;
  while (i > 0) {
    const here = dist[i * width + j];
    if (j > 0 && wordsAlike(heard[i - 1], ref[j - 1].word) && here === dist[(i - 1) * width + (j - 1)]) {
      if (lastRef < 0) lastRef = j - 1;
      i -= 1;
      j -= 1;
    } else if (j > 0 && here === dist[(i - 1) * width + (j - 1)] + 1) {
      unmatched.push(i - 1);
      i -= 1;
      j -= 1;
    } else if (here === dist[(i - 1) * width + j] + 1) {
      unmatched.push(i - 1);
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return { errors: dist[n * width + end], lastRef, unmatched };
}

/** Character edit distance (the recogniser re-spelling one of the agent's words: "banks giving" for "Thanksgiving"). */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length];
}

/**
 * The words at the end of `heard` that matched nothing: are they the agent's
 * next words mis-heard (same sounds, different spelling), or the user talking?
 */
function tailIsMisheard(tail: readonly string[], ref: readonly EchoWord[], after: number): boolean {
  const said = tail.join('');
  for (const count of [tail.length - 1, tail.length, tail.length + 1]) {
    if (count < 1 || after + count > ref.length) continue;
    const meant = ref.slice(after, after + count).map((w) => w.word).join('');
    if (editDistance(said, meant) <= Math.floor(Math.max(said.length, meant.length) / 3)) return true;
  }
  return false;
}

export interface EchoOptions {
  /** Earlier text of this provider turn was judged echo: its last words may be a little older. */
  sticky?: boolean;
  /** `heard` is a final transcript (it arrives later than interim text does). */
  final?: boolean;
  /**
   * The agent has stopped talking (echo tail): short text must match word for
   * word. "Archive it." right after "Archived." is the user, not the speaker.
   */
  strict?: boolean;
}

/**
 * Is `heard` the agent's own speech coming back? It must run, in order, through
 * what was just played (a recogniser slip or two is tolerated), end at words
 * played a moment ago, and contain nothing of the user's: no unmatched command
 * word and no two trailing words that are not the agent's.
 */
export function isEcho(heard: readonly string[], reference: EchoReference, options: EchoOptions = {}): boolean {
  const { sticky = false, strict = false, final = false } = options;
  const n = heard.length;
  if (!n || !reference.words.length) return false;
  const match = alignRun(heard, reference.words);
  const allowed = strict ? (n <= 3 ? 0 : Math.floor(n / 4)) : n === 1 ? 0 : Math.max(1, Math.floor(n / 3));
  if (match.errors > allowed || match.lastRef < 0) return false;
  if (match.unmatched.some((i) => isCommandWord(heard[i]))) return false;
  let trailing = 0;
  while (match.unmatched.includes(n - 1 - trailing)) trailing += 1;
  // Two or more words at the end that are not the agent's: the user is talking over it — unless they are the
  // agent's own recent words misheard (a partial's tail is revised as audio comes in), while it is audible.
  if (trailing >= 2) {
    const tail = heard.slice(n - trailing);
    if (!tailIsMisheard(tail, reference.words, match.lastRef + 1) && (strict || !tailFromRecent(tail, reference))) return false;
  }
  const recent = sticky ? ECHO_RECENT_STICKY_MS : final ? ECHO_RECENT_FINAL_MS : ECHO_RECENT_MS;
  if (reference.words[match.lastRef].at >= reference.now - recent) return true;
  // A long run of its words is its echo even when the recogniser lags (not after it stopped: strict).
  return !strict && n - match.unmatched.length >= ECHO_LONG_RUN && reference.words[match.lastRef].at >= reference.now - ECHO_LONG_RUN_MS;
}

/** Every word of `tail` is one the agent said in the last ECHO_TAIL_WINDOW_MS (short words exactly, longer ones nearly). */
function tailFromRecent(tail: readonly string[], reference: EchoReference): boolean {
  const recent = reference.words.filter((w) => w.at >= reference.now - ECHO_TAIL_WINDOW_MS && w.at <= reference.now + 500);
  return tail.every((t) =>
    recent.some((r) => r.word === t || (t.length >= 4 && (wordsAlike(t, r.word) || editDistance(t, r.word) <= Math.floor(Math.max(t.length, r.word.length) / 3)))),
  );
}

// ---------------------------------------------------------------------------
// Stop / cancel phrases
// ---------------------------------------------------------------------------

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

function phraseOnly(text: string, core: ReadonlySet<string>, padding: ReadonlySet<string>): boolean {
  const w = words(text);
  if (!w.length) return false;
  let found = false;
  for (let i = 0; i < w.length; i++) {
    if (core.has(w[i])) {
      found = true;
    } else if ((w[i] === 'hold' && w[i + 1] === 'on') || (w[i] === 'shut' && w[i + 1] === 'up')) {
      found = true;
      i += 1;
    } else if (!padding.has(w[i])) {
      return false;
    }
  }
  return found;
}

/** The whole utterance is a stop phrase: nothing for the brain to do. */
export function isStopOnly(text: string): boolean {
  return phraseOnly(text, STOP_CORE, STOP_PADDING);
}

/**
 * While a send is waiting in its undo window: does this (interim or final)
 * text start by calling it off — "Stop!", "Wait", "No", "Cancel that", "Undo"?
 */
export function startsWithCancel(text: string): boolean {
  const w = words(text);
  if (leadingStopWords(w) > 0) return true;
  let i = 0;
  while (i < w.length && (w[i] === 'oh' || w[i] === 'uh' || w[i] === 'um' || w[i] === 'please' || w[i] === 'hey')) i += 1;
  return i < w.length && CANCEL_CORE.has(w[i]);
}

/** Nothing but calling the send off ("No.", "Cancel that.", "Don't send it") — the undo is the whole answer. */
export function isCancelOnly(text: string): boolean {
  return phraseOnly(text, CANCEL_CORE, CANCEL_PADDING);
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

export type Admission =
  | { admit: false; reason: 'empty' | 'echo' | 'too_short' | 'voice_interrupt_off' }
  | { admit: true; stop: boolean; bargeIn: boolean };

export interface AdmissionContext {
  /** The agent is speaking, thinking or running a tool. */
  agentBusy: boolean;
  /** Audio is audibly playing right now. */
  agentAudible: boolean;
  /** Settings → "Interrupt by voice". */
  voiceInterrupt: boolean;
  /** What the agent just said (null: nothing was played recently). */
  echo: EchoReference | null;
  /** Earlier text of this provider turn was judged echo. */
  echoTurn: boolean;
  /** The text is a final transcript. */
  final?: boolean;
}

/** Should this piece of STT text start (or count as) a user utterance? */
export function admit(text: string, ctx: AdmissionContext): Admission {
  const heard = words(text);
  if (!heard.length) return { admit: false, reason: 'empty' };
  // The filter exists only while the agent can be heard (or for a turn that began as echo).
  if (ctx.echo && (ctx.echo.active || ctx.echoTurn) && isEcho(heard, ctx.echo, { sticky: ctx.echoTurn, strict: !ctx.agentAudible, final: ctx.final })) {
    return { admit: false, reason: 'echo' };
  }
  const stop = leadingStopWords(heard) > 0;
  if (!ctx.agentBusy) return { admit: true, stop: false, bargeIn: false };
  if (ctx.agentAudible && !ctx.voiceInterrupt) return { admit: false, reason: 'voice_interrupt_off' };
  // While the voice is audible, backchannel words do not count (L17: ≥ 2 words that are not fillers, or a control word).
  const counted = ctx.agentAudible ? heard.filter((w) => !BACKCHANNEL.has(w)) : heard;
  if (stop || counted.length >= 2 || counted.some(isCommandWord)) return { admit: true, stop, bargeIn: true };
  return { admit: false, reason: 'too_short' };
}

/**
 * "Never mind", "forget it", "forget about it", "oh never mind" — the user calls off
 * their own request (docs/VOICE-TOOLS.md §13.14). Only the whole utterance counts:
 * "never mind the dean, archive it" is a request.
 */
export function isDismissal(text: string): boolean {
  const t = text
    .toLowerCase()
    .replace(/[^a-z' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:(?:oh|ah|ok|okay|no|actually|um|uh)\s+)*(?:never ?mind|forget (?:about )?it|forget that)(?:\s+(?:then|thanks|thank you))?$/.test(t);
}
