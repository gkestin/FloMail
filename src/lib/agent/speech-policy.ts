/**
 * What the voice agent SAYS for the things the app does itself (docs/VOICE-UX.md
 * §8.1, which supersedes VOICE-V3 §9.3 where they differ). Pure: one table,
 * read by the tools, the loop and the intro code, keyed by
 *   what happened × attention (Brief = looking at the screen, Full = listening
 *   only) × whether it concerns the email in focus × the user's VoiceStyle.
 * The model never writes these lines, so a standing preference ("don't say the
 * title", "never say next") is obeyed by code as well as by the model.
 *
 * Every duration a line or a model-facing text mentions is built from its
 * constant (spokenDuration), never typed.
 */
import { DEFAULT_VOICE_STYLE, type AttentionMode, type Earcon, type UndoableActionKind, type VoiceStyle } from './types';

/** Brief only when the client says the user is looking; Full is the fallback when unsure (VOICE-UX §10). */
export function isBrief(attention: AttentionMode | undefined): boolean {
  return attention === 'screen';
}

export interface Line {
  text: string;
  earcon?: Earcon;
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

export function numberWord(n: number): string {
  return NUMBER_WORDS[n] ?? String(n);
}

/** 5_000 → "five seconds", 600_000 → "ten minutes", 90_000 → "90 seconds". */
export function spokenDuration(ms: number): string {
  const unit = (n: number, word: string): string => `${numberWord(n)} ${word}${n === 1 ? '' : 's'}`;
  if (ms % 3_600_000 === 0) return unit(ms / 3_600_000, 'hour');
  if (ms % 60_000 === 0) return unit(ms / 60_000, 'minute');
  return unit(Math.round(ms / 1000), 'second');
}

function capitalize(text: string): string {
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text;
}

/** Facts the instructions[] of a VoiceStyle turn into for canned lines (free text stays the model's business). */
export interface StyleEffects {
  /** "don't say the title / subject" */
  noSubject: boolean;
  /** "never say 'next'" */
  noNext: boolean;
}

const NEGATION = /\b(don['’]?t|do not|never|no|stop|without|skip|avoid|quit)\b/i;

export function styleEffects(style: Pick<VoiceStyle, 'instructions'> = DEFAULT_VOICE_STYLE): StyleEffects {
  const negated = (style.instructions || []).filter((i) => NEGATION.test(i));
  return {
    noSubject: negated.some((i) => /\b(title|subject|subject line)s?\b/i.test(i)),
    noNext: negated.some((i) => /["'“‘]next["'”’]|\b(say|saying|use|using|start with|starting with|begin with)\s+next\b/i.test(i)),
  };
}

function lowerFirst(text: string): string {
  return text ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
}

function localParts(date: Date, tz: string | undefined): { ymd: number; weekday: string; monthDay: string; time: string } {
  const zone = tz || 'UTC';
  const fmt = (opts: Intl.DateTimeFormatOptions): string => {
    try {
      return date.toLocaleString('en-US', { ...opts, timeZone: zone });
    } catch {
      return date.toLocaleString('en-US', { ...opts, timeZone: 'UTC' });
    }
  };
  const [m, d, y] = fmt({ year: 'numeric', month: 'numeric', day: 'numeric' }).split('/').map((x) => Number.parseInt(x, 10));
  const time = fmt({ hour: 'numeric', minute: '2-digit' }).replace(':00 ', ' ');
  return { ymd: Date.UTC(y, m - 1, d), weekday: fmt({ weekday: 'long' }), monthDay: fmt({ month: 'long', day: 'numeric' }), time };
}

/** When a snoozed email comes back, as said aloud: "6 PM", "tomorrow, 8 AM", "Monday, 8 AM", "December 12, 8 AM". */
export function spokenWhen(until: Date, now: Date, tz?: string): string {
  const a = localParts(now, tz);
  const b = localParts(until, tz);
  const days = Math.round((b.ymd - a.ymd) / 86_400_000);
  if (days <= 0) return b.time;
  if (days === 1) return `tomorrow, ${b.time}`;
  if (days < 7) return `${b.weekday}, ${b.time}`;
  return `${b.monthDay}, ${b.time}`;
}

// ---------------------------------------------------------------------------
// Actions on one email: archive, star, unstar, move to inbox, snooze, unsnooze
// ---------------------------------------------------------------------------

export type AckKind = Exclude<UndoableActionKind, 'batch'>;

const DONE_VERB: Record<AckKind, string> = {
  archive: 'Archived',
  star: 'Starred',
  unstar: 'Unstarred',
  move_to_inbox: 'Moved to inbox',
  snooze: 'Snoozed',
  unsnooze: 'Back in your inbox',
  label: 'Filed',
  unlabel: 'Label removed',
  follow_up: 'Reminder set',
  mark_read: 'Marked read',
  mark_unread: 'Marked unread',
  unsubscribe: 'Unsubscribing',
};

export interface ActionAckInput {
  kind: AckKind;
  /** The email acted on is the one in focus (the one being discussed). */
  inFocus: boolean;
  /** How the sender is said: a first name or brand ("Parth", "Klarna"). */
  who: string;
  /** Snooze: when it comes back, spoken ("Monday, 8 AM"). */
  when?: string;
}

function namedDone(input: ActionAckInput): string {
  const email = `${input.who}'s email`;
  switch (input.kind) {
    case 'snooze':
      return `Snoozed ${email} till ${input.when}.`;
    case 'move_to_inbox':
      return `Moved ${email} to the inbox.`;
    case 'unsnooze':
      return `${capitalize(email)} is back in your inbox.`;
    default:
      return `${DONE_VERB[input.kind]} ${email}.`;
  }
}

/**
 * The ack of an action, emitted right after it is recorded (its own segment).
 * Email in focus: Brief → sound only; Full → one word ("Archived."). Snooze
 * always says the time (it is information). An email that is NOT the one in
 * focus is always named ("Archived Klarna's email.").
 */
export function actionAck(input: ActionAckInput, attention: AttentionMode | undefined, style: Pick<VoiceStyle, 'confirmations'> = DEFAULT_VOICE_STYLE): Line {
  const earcon: Earcon = input.kind === 'snooze' ? 'snooze' : 'done';
  if (!input.inFocus || style.confirmations === 'named') return { text: namedDone(input), earcon };
  if (input.kind === 'snooze') return { text: `Till ${input.when}.`, earcon };
  if (style.confirmations === 'silent') return { text: '', earcon };
  if (style.confirmations === 'short') return { text: `${DONE_VERB[input.kind]}.`, earcon };
  return { text: isBrief(attention) ? '' : `${DONE_VERB[input.kind]}.`, earcon };
}

// ---------------------------------------------------------------------------
// Intros: the line that introduces the email that came into focus
// ---------------------------------------------------------------------------

/** At or below this many words the intro reads the latest message verbatim; above it, its gist. */
export const INTRO_VERBATIM_MAX_WORDS = 60;

export interface IntroFacts {
  /** The sender's display name ("Maya Chen"), or the recipient's when the latest message is the user's own. */
  who: string;
  fromUser: boolean;
  /** Spoken form of the subject (only said with intros: 'full'). */
  subject: string;
  /** Words of the latest message as reader text, its images, and the text itself. */
  words: number;
  images: number;
  body: string;
  /** One-line gist (cached intro without its prefix), when known. */
  gist?: string | null;
}

export interface IntroOptions {
  attention: AttentionMode | undefined;
  style?: Pick<VoiceStyle, 'intros' | 'instructions'>;
  /**
   * How the email came into focus: `true` = the user moved on (an action, a skip) — Full
   * says "Next, from …"; 'back' = "previous" — Full says "Back to …"; false = opened by
   * hand or on open — "From …".
   */
  afterMove: boolean | 'back';
}

/**
 * "From Maya Chen — <gist>." (> 60 words) or "From Parth Nikumbh — <the body
 * verbatim>" (≤ 60 words); Full after moving on: "Next, from …". The sender is
 * always named (the screen may not be watched). Null when the email is long and
 * no gist is known yet — the caller has one written (model or fast model).
 */
export function introLine(facts: IntroFacts, options: IntroOptions): string | null {
  const style = { ...DEFAULT_VOICE_STYLE, ...options.style };
  const effects = styleEffects(style);
  let content: string | null;
  if (facts.words === 0) content = facts.images > 0 ? `it's just ${facts.images === 1 ? 'one image' : `${numberWord(facts.images)} images`}.` : 'there is no text in it.';
  else if (facts.words <= INTRO_VERBATIM_MAX_WORDS) content = facts.body.trim();
  else content = facts.gist?.trim() || null;
  if (!content) return null;
  if (style.intros === 'short') return capitalize(content);
  let prefix = facts.fromUser ? `Your message to ${facts.who}` : `From ${facts.who}`;
  if (style.intros === 'full' && !effects.noSubject && facts.subject) prefix = `${prefix}, about ${facts.subject}`;
  if (options.afterMove === 'back' && !isBrief(options.attention)) prefix = facts.fromUser ? `Back to your message to ${facts.who}` : `Back to ${facts.who}`;
  else if (options.afterMove === true && !isBrief(options.attention) && !effects.noNext) prefix = `Next, ${lowerFirst(prefix)}`;
  return `${prefix} — ${content}`;
}

const MAX_REVISIT_SUBJECT_WORDS = 6;

/**
 * Coming back to an email already introduced in this session (previous, back, reopen, a queue tap;
 * VOICE-UX-V2 §12.7.5, C0.2): never the intro again. Full: ONE short line, "Back to Maya Chen’s
 * email — Lab update." (the subject only when short and the user's style allows it); Brief: null
 * (nothing — the card is the answer).
 */
export function revisitLine(facts: Pick<IntroFacts, 'who' | 'fromUser' | 'subject'>, options: Pick<IntroOptions, 'attention' | 'style'>): string | null {
  if (isBrief(options.attention)) return null;
  const effects = styleEffects({ ...DEFAULT_VOICE_STYLE, ...options.style });
  const what = facts.fromUser ? `your message to ${facts.who}` : `${facts.who}’s email`;
  const subject = facts.subject.trim().replace(/[.!?…]+$/u, '');
  const named = !effects.noSubject && subject && subject.split(/\s+/).length <= MAX_REVISIT_SUBJECT_WORDS;
  return `Back to ${what}${named ? ` — ${subject}` : ''}.`;
}

/** The opening words the model must use when it introduces an email itself (same rule, no content). */
export function introPrefix(facts: Pick<IntroFacts, 'who' | 'fromUser' | 'subject'>, options: IntroOptions): string {
  const line = introLine({ ...facts, words: INTRO_VERBATIM_MAX_WORDS + 1, images: 0, body: '', gist: '…' }, options) || '';
  return line.endsWith(' — …') ? line.slice(0, -' — …'.length) : `From ${facts.who}`;
}

// ---------------------------------------------------------------------------
// Undo, send, failures
// ---------------------------------------------------------------------------

export interface UndoAckInput {
  kind: UndoableActionKind;
  /** First name or brand of the email that came back. */
  who: string;
  /** Batch: how many emails came back. */
  count?: number;
}

/** "Undid the snooze — Parth's email is back." — the real verb; never a re-introduction. */
function undoneFull(input: UndoAckInput): string {
  const email = `${input.who}'s email`;
  switch (input.kind) {
    case 'archive':
      return `Undid the archive — ${email} is back.`;
    case 'snooze':
      return `Undid the snooze — ${email} is back.`;
    case 'move_to_inbox':
      return `Undid the move — ${email} is archived again.`;
    case 'star':
      return `Undid the star on ${email}.`;
    case 'unstar':
      return `Starred ${email} again.`;
    case 'unsnooze':
      return `Snoozed ${email} again.`;
    case 'batch':
      return `Undid the batch — ${numberWord(input.count ?? 0)} emails are back.`;
    case 'label':
      return `Took the label off ${email}.`;
    case 'unlabel':
      return `Put the label back on ${email}.`;
    case 'follow_up':
      return `Removed the reminder on ${email}.`;
    case 'mark_read':
      return `Marked ${email} unread again.`;
    case 'mark_unread':
      return `Marked ${email} read again.`;
    case 'unsubscribe':
      return `Stopped the unsubscribe — ${email} is back.`;
  }
}

/** The ack of an undo: Brief "Undone."; Full names it with the real verb (VOICE-UX §7.4, §8.1). */
export function undoAck(input: UndoAckInput, attention: AttentionMode | undefined, style: Pick<VoiceStyle, 'confirmations'> = DEFAULT_VOICE_STYLE): Line {
  const earcon: Earcon = 'undo';
  if (style.confirmations === 'named') return { text: undoneFull(input), earcon };
  if (style.confirmations === 'silent') return { text: '', earcon };
  if (style.confirmations === 'short') return { text: 'Undone.', earcon };
  return { text: isBrief(attention) ? 'Undone.' : undoneFull(input), earcon };
}

/** Brief: the "sent" earcon only; Full: "Sending to Parth." (VOICE-UX §7.7). */
export function sendAck(recipients: string, attention: AttentionMode | undefined, style: Pick<VoiceStyle, 'confirmations'> = DEFAULT_VOICE_STYLE): Line {
  const earcon: Earcon = 'sent';
  if (style.confirmations === 'named') return { text: `Sending to ${recipients}.`, earcon };
  if (style.confirmations === 'silent') return { text: '', earcon };
  if (style.confirmations === 'short') return { text: 'Sending.', earcon };
  return { text: isBrief(attention) ? '' : `Sending to ${recipients}.`, earcon };
}

/** The app's own send question. It always names the recipients, in both modes (safety does not depend on attention). */
export function sendQuestion(to: string, cc?: string): string {
  return `Send it to ${to}${cc ? `, copying ${cc}` : ''}?`;
}

const MAX_ADDED_SPOKEN = 3;
const MAX_ADDED_PHRASE_WORDS = 12;

/**
 * The AI-added phrases of a draft in ONE clause, said before "Send it?" in Full (VOICE-UX-V2 §11.5):
 * "I added “see you at 3” and “I'll bring the rubric”." At most three, each ≤ 12 words; null for none.
 */
export function addedClause(phrases: readonly string[]): string | null {
  const said = phrases
    .map((p) => p.trim().replace(/[\s.,;:!?]+$/u, ''))
    .filter(Boolean)
    .map((p) => {
      const words = p.split(/\s+/);
      return `“${words.length > MAX_ADDED_PHRASE_WORDS ? `${words.slice(0, MAX_ADDED_PHRASE_WORDS - 2).join(' ')}…` : p}”`;
    });
  if (!said.length) return null;
  const shown = said.slice(0, MAX_ADDED_SPOKEN);
  const more = said.length - shown.length;
  if (more) return `I added ${shown.join(', ')} and ${numberWord(more)} more.`;
  return `I added ${shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0]}.`;
}

/** Normalised sentence key, to tell which sentences of a revised draft are new. */
function sentenceKey(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The sentences of `after` that `before` did not have (what a voice revision changed), in order. */
export function changedSentences(before: string[], after: string[]): string[] {
  const had = new Set(before.map(sentenceKey));
  return after.filter((s) => s.trim() && !had.has(sentenceKey(s)));
}

export interface FailureInput {
  /** Infinitive: "archive", "snooze", "star". */
  verb: string;
  who: string;
  /** What state things are in ("still in your inbox"). */
  state: string;
  /** This was the retry of a failed action. */
  retry: boolean;
}

/** One sentence, plainly (VOICE-UX §7.9, §8.1). The client retries once by itself after the first failure. */
export function failureLine(input: FailureInput, attention: AttentionMode | undefined): Line {
  const earcon: Earcon = 'error';
  const brief = isBrief(attention);
  if (!input.retry) return { text: `Couldn't ${input.verb} ${input.who}'s email — ${brief ? "I'll try again" : "I'll try once more"}.`, earcon };
  return { text: brief ? "Still failing — it's on screen." : `Still failing — say retry later; it's ${input.state}.`, earcon };
}
