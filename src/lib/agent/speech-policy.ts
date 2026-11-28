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

const NEGATION = /\b(don'?t|do not|never|no|stop|without|skip|avoid|quit)\b/i;

export function styleEffects(style: Pick<VoiceStyle, 'instructions'> = DEFAULT_VOICE_STYLE): StyleEffects {
  const negated = (style.instructions || []).filter((i) => NEGATION.test(i));
  return {
    noSubject: negated.some((i) => /\b(title|subject|subject line)s?\b/i.test(i)),
    noNext: negated.some((i) => /["'“‘]?\bnext\b["'”’]?/i.test(i)),
  };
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
