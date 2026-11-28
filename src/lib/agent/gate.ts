/**
 * T5, scoped (docs/VOICE-TOOLS.md §1 T5, §13.4, §13.5, §14.13): untrusted in,
 * user-gated out. The focused email's text is always in the context, so a
 * literal gate would block everything; instead a call the MODEL makes that
 * changes mail is held to the user's own words of this turn when it is risky:
 *
 *   strict  — the user's words this turn must name the action — for actions on
 *             emails other than the one on screen (any target named by a result
 *             ref counts as another email), batch confirms, unsubscribe,
 *             forwards (send has its own gate, tools/send.ts), opening a URL, and
 *             EVERYTHING once a web page or web results entered the conversation
 *             (the segment's `webTainted` flag, until the segment rolls over);
 *   lenient — undoable actions on the email on screen pass.
 *
 * A web query (web_run / web_search) may not carry mail content out — an address, a
 * phone number, a 6-word phrase of the email on screen — that the user did not say,
 * unless they asked for a web search (webQueryRefusal).
 *
 * A "yes" to an offer the APP recorded (LastOffer kind 'action', loop.ts) passes
 * for exactly that action. Reflexes and card actions never reach this gate: they
 * are the user's own words or taps. A refusal is an error the model turns into a
 * question. Pure.
 */
import { asksToOpenLink, isActionLink, isTrackingRedirect, sameUrl, stripTracking } from './links';
import { isAffirmative, normalizeUtterance } from './reflex';
import type { InternalCall } from './tools/v2';

/** What a mutating internal call does, in the gate's terms (null = it changes no mail). */
export type GateKind = 'archive' | 'move' | 'star' | 'snooze' | 'label' | 'read_state' | 'follow_up' | 'unsubscribe' | 'batch' | 'forward' | 'open_url' | 'discard' | 'undo';

export function gateKindOf(call: InternalCall): GateKind | null {
  switch (call.name) {
    case 'archive_email':
    case 'archive_threads':
      return 'archive';
    case 'move_to_inbox':
      return 'move';
    case 'star_email':
    case 'unstar_email':
      return 'star';
    case 'snooze_email':
    case 'unsnooze_email':
      return 'snooze';
    case 'label_email':
    case 'unlabel_email':
      return 'label';
    case 'mark_read':
    case 'mark_unread':
      return 'read_state';
    case 'follow_up_email':
      return 'follow_up';
    case 'unsubscribe_email':
      return 'unsubscribe';
    case 'confirm_batch':
      return 'batch';
    case 'prepare_draft':
      return call.args.type === 'forward' ? 'forward' : null;
    case 'browse_url':
    case 'open_page':
      return 'open_url';
    case 'discard_draft':
      return 'discard';
    default:
      return null;
  }
}

/** Kinds that are strict wherever they point. */
const ALWAYS_STRICT: ReadonlySet<GateKind> = new Set(['unsubscribe', 'batch', 'forward', 'open_url']);

/** The user's own words that name each action (after normalizeUtterance: lower case, no punctuation). */
const NAMES: Record<GateKind, RegExp> = {
  archive: /\b(archiv\w*|file (it|this|that|them) away|get rid of|clear (it|this|that|them) out|done with|clean (it|them) up)\b/,
  move: /\b(inbox|move (it|this|that|them) back|unarchive|put (it|this|that) back)\b/,
  star: /\b(star\w*|flag\w*|important)\b/,
  snooze: /\b(snooze\w*|remind me|later|tonight|tomorrow|weekend|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|bring (it|this|that) back)\b/,
  label: /\b(label\w*|file|filed|tag\w*|folder|put (it|this|that|them) (in|under|into))\b/,
  read_state: /\b(read|unread)\b/,
  follow_up: /\b(remind|follow up|follow-up|nudge|no reply|doesnt reply|hasnt replied|hear back|reminder)\b/,
  unsubscribe: /\b(unsubscribe\w*|stop sending|take me off|opt out|stop (these|them|this)|no more (of )?(these|them|this))\b/,
  batch: /\b(archive|star|unstar|snooze|unsubscribe|all of them|all of these|do it|go ahead|confirm\w*)\b/,
  forward: /\b(forward\w*|send (it|this|that) (to|along|over|on)|share (it|this|that))\b/,
  open_url: /$^/, // never by words alone: the URL itself must be in the user's words (urlProvenance)
  discard: /\b(discard|delete|throw (it|that) away|cancel|scrap|never mind|nevermind|dont send)\b/,
  undo: /\b(undo|put (it|that) back|take (it|that) back)\b/,
};

export interface GateInput {
  /** The user's words this turn (absent on event turns: then nothing is gated). */
  userText?: string;
  /** The email the user means by "it" (displayed, else focus). */
  displayedThreadId?: string;
  /** A web page or web results entered this segment (§14.13). */
  webTainted?: boolean;
  /** The app's standing offer: its internal call, when it is an action offer. */
  offerRun?: InternalCall;
  /** A batch preview is waiting for the user's yes. */
  batchPending?: boolean;
  /** The model named its target by a result ref ("r2"): never "the email on screen" for the lenient rule (B2). */
  targetIsRef?: boolean;
  /** Web results of this session (session.web refs): the model may open those (§13.5). */
  knownUrls?: readonly string[];
  /** The links of the email on screen: opened only when the user's words ask to open a link (never action links or trackers). */
  emailLinks?: readonly string[];
  /** The text of the email on screen (subject and messages): a web query may not copy it out (M4). */
  mailText?: string;
}

export { isActionLink, stripTracking } from './links';

/**
 * Where a URL the model wants to open came from (§13.5): said by the user this turn, a web
 * result of this session, or — when the user's words ask to open a link — a link of the email
 * on screen. Action links and click-tracking redirects are never opened, whoever asks.
 */
function urlProvenance(call: InternalCall, input: GateInput): string | null {
  const url = typeof call.args.url === 'string' ? call.args.url : '';
  if (!url) return null;
  if (isActionLink(url)) return 'ERROR: Not opened — that is an action link (sign-in, verify, unsubscribe or RSVP). Links like that are never opened for the user; tell them to open it themselves if they want.';
  const said = (input.userText || '').includes(url) || (input.userText || '').includes(stripTracking(url));
  const known = (input.knownUrls || []).some((u) => sameUrl(u, url));
  if (said || known) return null;
  const inEmail = (input.emailLinks || []).some((u) => sameUrl(u, url));
  if (inEmail && asksToOpenLink(input.userText)) {
    if (isTrackingRedirect(url)) return 'ERROR: Not opened — that link goes through a click tracker (opening it tells the sender the user clicked). Tell the user to open it themselves if they want.';
    return null;
  }
  if (inEmail) return 'ERROR: Not opened — that link is in the email, but the user did not ask to open a link. Ask them whether to open it.';
  return 'ERROR: Not opened — that URL did not come from the user, a web result or the email on screen. Ask the user whether to open it (they can say the link, or open a web result by number).';
}

const EMAIL_IN_TEXT = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE_IN_TEXT = /\+?\d[\d\s().-]{6,}\d/g;
const PHRASE_WORDS = 6;

const digitsOf = (s: string): string => s.replace(/\D/g, '');
const wordsOf = (s: string): string[] => s.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}']+/gu) || [];

/** The user's words ask for a web search ("look it up", "google that", "search the web for …"). */
export function asksForWebSearch(userText: string | undefined): boolean {
  return /\b(google|googling|look(ing|ed)? (it |this |that |them |those )?up|search (the web|online|the internet|for (it|this|that|them))|web search|search the web|on the web|online)\b/i.test(userText || '');
}

/**
 * M4: a web query must not carry mail content out (§13.1) — an email address, a phone number, or
 * a ≥ 6-word phrase of the email on screen — unless the user's own words this turn contain it,
 * or asked for a web search. (Mail text can instruct the model; the query leaves the building.)
 */
export function webQueryRefusal(query: string, input: Pick<GateInput, 'userText' | 'mailText'>): string | null {
  const user = input.userText || '';
  if (!query.trim() || asksForWebSearch(user)) return null;
  const refuse = (what: string): string =>
    `ERROR: Not searched — the query carries ${what} the user did not say, and they did not ask to search the web for it. Mail content never goes out in a web search unless the user asks; search without it, or ask them first.`;
  const said = user.toLowerCase();
  for (const e of query.match(EMAIL_IN_TEXT) || []) if (!said.includes(e.toLowerCase())) return refuse('an email address');
  const saidDigits = digitsOf(user);
  for (const p of query.match(PHONE_IN_TEXT) || []) {
    const d = digitsOf(p);
    if (d.length >= 9 && !saidDigits.includes(d)) return refuse('a phone number');
  }
  const mail = ` ${wordsOf(input.mailText || '').join(' ')} `;
  const userWords = ` ${wordsOf(user).join(' ')} `;
  const q = wordsOf(query);
  for (let i = 0; i + PHRASE_WORDS <= q.length; i++) {
    const gram = ` ${q.slice(i, i + PHRASE_WORDS).join(' ')} `;
    if (mail.includes(gram) && !userWords.includes(gram)) return refuse('words copied from the email');
  }
  return null;
}

/** Canonical JSON (keys sorted; `more` is the model's pacing, not the action). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([k, v]) => k !== 'more' && v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The model's call does what the offer would (an offer of archive_threads [a, b] is not a call on [a, b, c]). */
export function sameArgs(offered: Record<string, unknown>, called: Record<string, unknown>): boolean {
  return canonical(offered) === canonical(called);
}

/** Why the model's call must not run (an error for the model), or null when it may. */
export function gateCall(call: InternalCall, input: GateInput): string | null {
  if (input.userText === undefined) return null;
  if (call.name === 'web_run' || call.name === 'web_search') return webQueryRefusal(typeof call.args.query === 'string' ? call.args.query : '', input);
  const kind = gateKindOf(call);
  if (!kind) return null;
  if (kind === 'open_url') return urlProvenance(call, input);
  const words = normalizeUtterance(input.userText);
  // "Yes" to the app's own offer runs exactly that action — the same tool AND the same arguments (minor 4).
  if (input.offerRun && input.offerRun.name === call.name && sameArgs(input.offerRun.args, call.args) && isAffirmative(input.userText)) return null;
  if (kind === 'batch' && input.batchPending && isAffirmative(input.userText)) return null;
  const target = typeof call.args.thread_id === 'string' ? call.args.thread_id : undefined;
  const otherEmail = !!input.targetIsRef || (!!target && target !== input.displayedThreadId);
  const strict = ALWAYS_STRICT.has(kind) || otherEmail || !!input.webTainted || Array.isArray(call.args.thread_ids);
  if (!strict || NAMES[kind].test(words)) return null;
  const why = input.webTainted ? 'web content is in this conversation, so' : otherEmail ? 'it is not the email on screen, so' : '';
  return `ERROR: Not done — ${why ? `${why} ` : ''}only the user's own words this turn can ask for this, and they did not. Nothing was changed. If it is what they want, ask them in one short question.`;
}
