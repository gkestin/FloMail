/**
 * Pure text helpers for the voice engine: word tokens, "does this utterance look
 * finished", the streaming sentence chunker and the speech-only sanitizer
 * (docs/UX-INTENT.md "Reading rules": no markdown, no URLs read out).
 */

/** Normalized word tokens: lower-case, punctuation stripped, apostrophes kept inside words. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

/** False for "...", lone punctuation and other wordless ASR output. */
export function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** Flux often lower-cases the first word ("archive it."); the bubble shows it capitalized. */
export function capitalizeFirst(text: string): string {
  const m = /[\p{L}\p{N}]/u.exec(text);
  if (!m) return text;
  const i = m.index;
  return text.slice(0, i) + text[i].toUpperCase() + text.slice(i + 1);
}

export function endsWithTerminal(text: string): boolean {
  return /[.!?…]["'”’)\]]*\s*$/.test(text);
}

const DANGLING = new Set([
  'and', 'or', 'but', 'so', 'then', 'because', 'to', 'the', 'a', 'an', 'with', 'for', 'of', 'if', 'that', 'when',
  'until', 'till', 'saying', 'say', 'tell', 'like', 'also', 'plus', 'my', 'their', 'his', 'her',
  'um', 'uh', 'er', 'erm',
]);

/**
 * "archive it, and" / "reply saying" / "snooze it until" — the speaker is probably not done.
 * A sentence the recogniser closed with terminal punctuation IS done, whatever its last
 * word: "Undo that." / "Reply to her." must not wait.
 */
export function looksIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/(,|;|:|-|—|–|…|\.\.\.)\s*$/.test(trimmed)) return true;
  if (endsWithTerminal(trimmed)) return false;
  const w = words(trimmed);
  return w.length > 0 && DANGLING.has(w[w.length - 1]);
}

const FILLERS = new Set(['um', 'uh', 'er', 'erm', 'ah', 'eh', 'hm', 'hmm', 'mm', 'mmm', 'huh']);

/** "Um." / "Hmm" — a noise, not a request. */
export function isFillerOnly(text: string): boolean {
  const w = words(text);
  return w.length > 0 && w.every((x) => FILLERS.has(x));
}

/** Joins two transcript pieces with exactly one space. */
export function joinText(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  return `${left} ${right}`;
}

// ---------------------------------------------------------------------------
// Sentence chunker
// ---------------------------------------------------------------------------

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'inc', 'ltd', 'co', 'no', 'e.g', 'i.e', 'a.m', 'p.m',
  'approx', 'dept', 'est', 'fig', 'gen', 'gov', 'hon', 'rev', 'mt', 'ft',
]);
/** Not a sentence end when a number follows ("Effective Oct. 11, 2026 the office…", "Rm. 204", "U.S. 1"). */
const BEFORE_NUMBER = new Set([
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'rm', 'corp', 'ave', 'blvd', 'apt', 'ste', 'ext', 'u.s', 'u.k', 'u.s.a',
]);

function isBoundary(before: string, punct: string, next: string | undefined): boolean {
  if (punct !== '.') return true; // "?", "!", "…", "?!", "..." end a sentence
  const token = /([\p{L}\p{N}.]+)$/u.exec(before)?.[1]?.toLowerCase() ?? '';
  if (ABBREVIATIONS.has(token)) return false;
  if (BEFORE_NUMBER.has(token) && next !== undefined && /\p{N}/u.test(next)) return false;
  if (/^\p{L}$/u.test(token)) return false; // initials: "J. Smith"
  if (/^\d+$/.test(token) && /(^|\n)\s*\d+$/.test(before)) return false; // list marker "1. "
  if (next !== undefined && /\p{Ll}/u.test(next)) return false; // "approx. five"
  return true;
}

/**
 * Cuts streamed text into speakable sentences. The chunks concatenate back to
 * exactly the input (whitespace included), so display offsets are running sums.
 */
export class SentenceChunker {
  private buf = '';

  constructor(private readonly maxChars = 240) {}

  get pending(): string {
    return this.buf;
  }

  push(text: string): string[] {
    this.buf += text;
    return this.drain(false);
  }

  /** End of the text: whatever is left is the last chunk. */
  flush(): string[] {
    return this.drain(true);
  }

  /** Watchdog cut: give up waiting for a sentence end and release whole words. */
  cutAtWord(): string[] {
    const at = this.buf.search(/\s+\S*$/);
    if (at <= 0) return [];
    const end = at + (/^\s+/.exec(this.buf.slice(at))?.[0].length ?? 0);
    const chunk = this.buf.slice(0, end);
    this.buf = this.buf.slice(end);
    return [chunk];
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const end = this.nextBoundary(final);
      if (end === null) break;
      out.push(this.buf.slice(0, end));
      this.buf = this.buf.slice(end);
    }
    if (final && this.buf) {
      out.push(this.buf);
      this.buf = '';
    }
    return out;
  }

  private nextBoundary(final: boolean): number | null {
    const re = /([.!?…]+["'”’)\]]*)\s+|\n+\s*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.buf))) {
      const end = m.index + m[0].length;
      if (m[1] === undefined) {
        if (end === this.buf.length && !final && !m[0].includes('\n')) return null;
        if (m.index === 0) continue; // leading newlines travel with the next sentence
        return end;
      }
      if (end === this.buf.length && !final) return null; // need the next character to decide
      const punct = m[1].replace(/["'”’)\]]+$/, '');
      if (isBoundary(this.buf.slice(0, m.index), punct, this.buf[end])) return end;
    }
    if (this.buf.length > this.maxChars) return this.softCut();
    return null;
  }

  private softCut(): number {
    const window = this.buf.slice(0, this.maxChars);
    let cut = -1;
    const clause = /[,;:—–]\s+/g;
    let m: RegExpExecArray | null;
    while ((m = clause.exec(window))) if (m.index >= 60) cut = m.index + m[0].length;
    if (cut > 0) return cut;
    const space = window.lastIndexOf(' ');
    return space > 0 ? space + 1 : this.maxChars;
  }
}

/** One-shot split of complete text (a `speak` paragraph). */
export function splitSentences(text: string, maxChars = 240): string[] {
  const chunker = new SentenceChunker(maxChars);
  return [...chunker.push(text), ...chunker.flush()];
}

// ---------------------------------------------------------------------------
// Speech-only sanitizer (display text is never changed)
// ---------------------------------------------------------------------------

const LINK_PHRASE = "there's a link";

const MONTH_ABBR: Record<string, string> = { jan: 'January', feb: 'February', mar: 'March', apr: 'April', jun: 'June', jul: 'July', aug: 'August', sep: 'September', sept: 'September', oct: 'October', nov: 'November', dec: 'December' };
const DAY_ABBR: Record<string, string> = { mon: 'Monday', tue: 'Tuesday', tues: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', thur: 'Thursday', thurs: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const EMOJI_WORDS: Record<string, string> = { '👍': 'thumbs up', '👎': 'thumbs down', '❤': 'a heart', '😂': 'laughing', '🤣': 'laughing', '😊': 'a smile', '🙂': 'a smile', '😀': 'a smile', '🙏': 'thank you', '🎉': 'celebration', '👏': 'applause', '😮': 'wow', '😢': 'sad face', '🔥': 'fire', '✅': 'check mark', '👌': 'OK', '💯': 'one hundred' };
const SCALE: Record<string, string> = { k: 'thousand', m: 'million', b: 'billion', bn: 'billion', mm: 'million' };
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function capitalize(w: string): string {
  return w ? w[0].toUpperCase() + w.slice(1) : w;
}

/** "mail.mybank.example" → "mybank.example"; "shop.example.co.uk" → "example.co.uk". */
function siteOf(host: string): string {
  const labels = host.toLowerCase().replace(/^www\d*\./, '').replace(/\.$/, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const sld = labels[labels.length - 2];
  const keep = labels[labels.length - 1].length === 2 && /^(?:co|com|org|net|ac|gov|edu|ne|or)$/.test(sld) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

// ── dates ── abbreviations count only Capitalised ("Nov") or ALL CAPS ("NOV"): "mar", "sat", "sun", "wed" are words
const MONTH_ABBR_RE = 'Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|JAN|FEB|MAR|APR|JUN|JUL|AUG|SEPT?|OCT|NOV|DEC';
const MONTH_NAME_RE = MONTH_NAMES.join('|');
const DAY_ABBR_RE = 'Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun|MON|TUES?|WED|THU(?:RS?)?|FRI|SAT|SUN';
/** "3/14/27", "03/14/2027" → "March 14, 2027" (US order; only real dates, never "3/4" or "24/7") */
const SLASH_DATE = /(?<![\w/.-])(\d{1,2})\/(\d{1,2})\/((?:19|20)\d\d|\d\d)(?![\w/]|[.,]\d)/g;
/** "Nov 3", "Nov. 3", "Aug 2025" → "November …" */
const MONTH_BEFORE_NUMBER = new RegExp(String.raw`\b(${MONTH_ABBR_RE})\b\.?(?=\s+(?:\d{1,2}(?:st|nd|rd|th)?\b|(?:19|20)\d\d\b))`, 'g');
/** "3 Nov" → "3 November" (the dot is kept at the end of a sentence) */
const MONTH_AFTER_NUMBER = new RegExp(String.raw`(?<=\b\d{1,2}(?:st|nd|rd|th)?\s)(${MONTH_ABBR_RE})\b(?:\.(?=\s+\d))?`, 'g');
/** "December 02" → "December 2"; "02 December" → "2 December" */
const PADDED_DAY = new RegExp(String.raw`\b(${MONTH_NAME_RE})\s+0([1-9])\b|\b0([1-9])(?=\s+(?:${MONTH_NAME_RE})\b)`, 'g');
/** "Mon-Fri" → "Monday to Friday" */
const DAY_RANGE = new RegExp(String.raw`\b(${DAY_ABBR_RE})\b\.?\s?[-–]\s?(${DAY_ABBR_RE})\b`, 'g');
/** A day abbreviation only before a date or time: "Sun, Dec 7", "Tue, 3 Nov", "Mon 12/1", "Sat 10 AM" — never "He sat, then". */
const DAY_BEFORE_DATE = new RegExp(
  String.raw`\b(${DAY_ABBR_RE})\b\.?(?=,?\s+(?:(?:${MONTH_NAME_RE})\s+\d{1,2}\b|\d{1,2}(?:st|nd|rd|th)?\s+(?:${MONTH_NAME_RE})\b|\d{1,2}\/\d{1,2}\b|\d{1,2}(?::\d\d)?\s?(?:AM|PM)\b|noon\b|midnight\b))`,
  'g',
);

// ── IP addresses ── "from 203.0.113.7" / "from 2001:db8::1" → "from an IP address"
const IPV4 = String.raw`(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV6 = String.raw`(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?`;
const IP_ADDRESS = new RegExp(String.raw`(\bIP(?:v[46])?(?:\s+address)?\s*[:=]?\s*)?(?<![\w:.])(${IPV4}|${IPV6})(?:%\w+)?(?:\/\d{1,3})?(?![\w:]|\.\d)`, 'gi');

// ── ALL CAPS runs ── a token is an all-caps word, a model number ("RTX-4090"), a number, "$5" or "40%";
// a run may cross ", ", ": ", " & ", " - " ("BACK TO SCHOOL: SAVE ON ALL OUR NEW GEAR").
const CAPS_TOKEN = String.raw`[$£€]?[A-Z0-9](?:[A-Z0-9&]|['’.,-](?=[A-Z0-9]))*%?`;
const CAPS_SEP = String.raw`\s+[&–—-]\s+|[,;:!?.]?\s+`;
const CAPS_RUN = new RegExp(String.raw`(?<![\w'’&.$£€-])${CAPS_TOKEN}(?:(?:${CAPS_SEP})${CAPS_TOKEN})+(?![\w'’&%-])`, 'g');
const CAPS_SPLIT = new RegExp(`(${CAPS_SEP})`);
/** Acronyms that contain a vowel (anything without A/E/I/O/U/Y — NBC, PDF, HTML, TV — is kept anyway). */
const ACRONYMS = new Set(
  (
    'AAA AARP ACLU AI AM AMA API ATM AWS CA CEO CFO CIA COO CPU CTO DIY DNA DOB DOE EDT EIN EOB EOD EPA ESPN EST ET ETA ETF EU EV ' +
    'FAA FAQ FBI FDA FEMA FIFA FYI GOP GPU HBO HIV HOA HSA HUD IBM ICU ID IEEE IOS IOU IP IPO IRA IRS ISO LA LED MA MBA MIT NASA ' +
    'NATO NBA NCAA NIH NOAA NY NYC NYSE NYU OK OPEC OS OTP PA PO PTO RAM ROI SEO SUV TBA TSA UAE UCLA UFO UI UK UN UPS URL USA ' +
    'USB USC USPS UTC UX VA VAT VIP YMCA YTD'
  ).split(' '),
);
const PROPER_NAMES = new Set([...MONTH_NAMES, 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((n) => n.toLowerCase()));
/** A shouted day or month name on its own ("FRIDAY"; not "MAY") */
const SHOUTED_NAME = new RegExp(`\\b(?:${[...PROPER_NAMES].filter((n) => n !== 'may').join('|').toUpperCase()})\\b`, 'g');
/** The token after a day/month abbreviation that makes it a date ("WED NOV 25", "MAR 3") */
const DATE_FOLLOWS = new RegExp(`^(?:\\d|(?:${MONTH_ABBR_RE}|${MONTH_NAME_RE.toUpperCase()})\\b)`);

function isAcronym(w: string, keep: Set<string>): boolean {
  return ACRONYMS.has(w) || keep.has(w) || (/^[A-Z&]+$/.test(w) && !/[AEIOUY]/.test(w)) || /^[A-Z]{1,3}&[A-Z]{1,3}$/.test(w);
}

function capsPart(w: string, prev: string, next: string, keep: Set<string>): string {
  const lower = w.toLowerCase();
  if (lower === 'i' || /^i['’]/.test(lower)) return capitalize(lower); // "I", "I'M" → "I'm"
  if (lower === 'may' ? /^\d/.test(next) : PROPER_NAMES.has(lower)) return capitalize(lower);
  if ((DAY_ABBR[lower] || MONTH_ABBR[lower]) && DATE_FOLLOWS.test(next)) return capitalize(lower); // "WED NOV 25"
  if (lower === 'am' && prev === 'I') return 'am';
  if (lower === 'us' && prev === 'THE') return w; // "MADE IN THE US" (otherwise "us": "CONTACT US")
  if (isAcronym(w, keep)) return w;
  const poss = /^([A-Z&]+)(['’])S$/.exec(w);
  if (poss && isAcronym(poss[1], keep)) return `${poss[1]}${poss[2]}s`; // "IBM'S" → "IBM's"
  return lower;
}

function capsWord(w: string, first: boolean, prev: string, next: string, keep: Set<string>): string {
  if (/\d/.test(w) || /^(?:[A-Z]\.)+[A-Z]?$/.test(w)) return w; // "RTX-4090", "Q3", "$5", "40%", "U.S"
  const out = w.includes('-') ? w.split('-').map((p) => capsPart(p, prev, next, keep)).join('-') : capsPart(w, prev, next, keep);
  return first ? capitalize(out) : out;
}

/** An ALL CAPS run in sentence case: words lower-cased; acronyms, numbers and day/month names kept. */
function sentenceCaseRun(run: string, offset: number, all: string, keep: Set<string>): string {
  const parts = run.split(CAPS_SPLIT);
  const tokens = parts.filter((_, i) => i % 2 === 0);
  // at least two real words, one of them not an acronym (a row of acronyms, numbers or spelled letters is left
  // alone); a two-token run only when it is the whole segment or its label ("HAPPY HOLIDAYS", "IMPORTANT NOTICE: …")
  const wordy = tokens.filter((t) => !/\d/.test(t) && (t.match(/[A-Z]/g) ?? []).length >= 2);
  if (wordy.length < 2 || wordy.every((t) => t === 'US' || isAcronym(t.replace(/['’]S$/, ''), keep))) return run; // "MA, 02138, US"
  const head = all.slice(0, offset);
  const rest = all.slice(offset + run.length);
  if (tokens.length < 3 && (/[\p{L}\p{N}]/u.test(head) || (/[\p{L}\p{N}]/u.test(rest) && !/^\s*[:—–-]/.test(rest)))) return run;
  const tail = /^\s*(\S+)/.exec(rest)?.[1] ?? '';
  const start = !head.trim() || /[.!?:;"“(\[–—-]\s*$/.test(head);
  return parts
    .map((p, i) => {
      if (i % 2) return p;
      const first = i === 0 ? start : /[.!?]/.test(parts[i - 1]);
      return capsWord(p, first, i ? parts[i - 2] : '', parts[i + 2] ?? tail, keep);
    })
    .join('');
}

// ── identifiers ── a code the user may need to type is spelled in full, in groups ("A B C, 1 2 3, 4 5 6 7");
// "ending in 6 7 8 4" only for long tracking / account / invoice numbers and anonymous ids of 14+ characters.
const ID_SELF = String.raw`(?<!\b(?:zip|postal|post|area|country|dress|source|tax|html|qr|bar|morse|error|status|colou?r)[\s-])code|coupon|promo|voucher|pin|otp|passcode|pass\s+code|password|pnr|record\s+locator|locator`;
const ID_NAMED = String.raw`booking|reservation|confirmation|reference|ref\.?`;
const ID_OTHER = String.raw`order|ticket|case|claim|policy|member(?:ship)?|customer|transaction|receipt|serial`;
const ID_SUMMARY = String.raw`tracking|account|acct\.?|invoice`;
const ID_LEAD = String.raw`(?<![\w-])(?<lead>${ID_SELF}|${ID_NAMED}|${ID_OTHER}|${ID_SUMMARY})(?![\w-])(?<noun>\s*(?:number|num\.?|no\.?|nr\.?|#|id|code|reference|ref\.?|locator)(?![\w-]))?`;
const ID_SEP = String.raw`(?<sep>\s*[:#=][\s:#=]*|\s+(?:is|was)(?:\s*:)?\s+|\s*\(\s*|\s*,\s*|\s+|(?<=#))$`;
/** "code: ", "Order #", "booking reference is " right before the id */
const ID_TIGHT = new RegExp(`${ID_LEAD}${ID_SEP}`, 'i');
/** "code for this trip is " — up to 3 words between (codes that look like codes only) */
const ID_LOOSE = new RegExp(String.raw`${ID_LEAD}(?<gap>(?:\s+[\w'’-]+){1,3}?)${ID_SEP}`, 'i');
const ID_CANDIDATE = /(?<![\w@/.$#-])(#\s?(?:[:=]\s?)?)?(\d{2,4}(?:\s\d{2,4}){1,4}(?![\w-])|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)(?![\w@/%-]|[.,:]\w)/g;
/** Letters-only words that follow "Confirmation:" / "Booking reference:" without being a code. */
const NOT_A_CODE = new Set('ACTIVE APPROVED ATTACHED BELOW ABOVE BLOCKED CANCELED CANCELLED CHANGED CLOSED DECLINED DENIED EXPIRED ENCLOSED INCLUDED INVALID ISSUED LOCKED PENDING REQUIRED UNKNOWN UPDATED VALID'.split(' '));
/** Words near a bare 6–8 digit number that make it a one-time code. */
const CODE_HINT = /\b(?:(?<!\b(?:zip|postal|post|area|country|qr|bar)[\s-])code|pin|otp|passcode|password|verification|verify|one-time|2fa|two-factor|mfa|log\s?in|sign[\s-]?in|authenticat\w*)\b/i;

/** Even groups of at most `max`: 7 → 3+4, 10 → 3+3+4. */
function chunk(s: string, max: number): string[] {
  if (s.length <= max) return [s];
  const n = Math.ceil(s.length / max);
  const base = Math.floor(s.length / n);
  const out: string[] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const len = base + (i >= n - (s.length % n) ? 1 : 0);
    out.push(s.slice(at, at + len));
    at += len;
  }
  return out;
}

/** "ABC1234567" → "A B C, 1 2 3, 4 5 6 7"; "SAVEBIG2026" → "S A V E B I G, 2 0 2 6"; ≤ 8 digits straight through. */
function spellId(id: string): string {
  const parts = id.split(/[\s-]+/).filter(Boolean);
  if (parts.length === 1 && /^\d{1,8}$/.test(parts[0])) return parts[0].split('').join(' ');
  const groups: string[] = [];
  for (const p of parts) {
    const runs = p.match(/[A-Za-z]+|\d+/g) ?? [];
    if (runs.length <= 3 && runs.every((r) => r.length >= 2)) for (const r of runs) groups.push(...chunk(r, /\d/.test(r) ? 4 : 7));
    else groups.push(...chunk(p, 4));
  }
  return groups.map((g) => g.toUpperCase().split('').join(' ')).join(', ');
}

function lastFour(id: string): string {
  return `ending in ${id.replace(/[\s-]/g, '').slice(-4).toUpperCase().split('').join(' ')}`;
}

/** What to say for an identifier-looking token, given the text right before it. */
function speakId(hash: string | undefined, tok: string, before: string): string | null {
  const alnum = tok.replace(/[\s-]/g, '');
  const digits = alnum.replace(/\D/g, '').length;
  if (digits ? alnum.length < 4 : !/^[A-Z]{5,8}$/.test(alnum) || NOT_A_CODE.has(alnum)) return null;
  const letters = alnum.length - digits;
  const strong = digits > 0 && !/[a-z]/.test(alnum) && (letters ? alnum.length >= 6 && digits >= 3 : digits >= 8);
  const tail = before.slice(-80) + (hash ?? '');
  const tight = ID_TIGHT.exec(tail);
  const ctx = tight ?? (strong ? ID_LOOSE.exec(tail) : null);
  const g = ctx?.groups ?? {};
  const lead = (g.lead ?? '').toLowerCase();
  const family = !ctx ? '' : new RegExp(`^(?:${ID_NAMED})$`, 'i').test(lead) ? 'named' : new RegExp(`^(?:${ID_OTHER})$`, 'i').test(lead) ? 'other' : new RegExp(`^(?:${ID_SUMMARY})$`, 'i').test(lead) ? 'summary' : 'self';
  let mode: 'spell' | 'last4' | null = null;
  if (ctx && (tight || family === 'self' || family === 'named') && (!/,/.test(g.sep ?? '') || g.noun)) {
    const sep = g.sep ?? '';
    const firm = !!g.noun || /[:#=(]/.test(sep) || /\.$/.test(lead) || (/\b(?:is|was)\b/i.test(sep) && (family === 'self' || family === 'named'));
    const ok = !digits
      ? !!tight && firm && (family === 'named' || /pnr|locator/.test(lead) || /locator|reference|ref/i.test(g.noun ?? ''))
      : strong || (!!tight && (family === 'self' || firm));
    // codes, PINs, booking references: always in full; a very long order / receipt number, or a long tracking /
    // account / invoice number: its last four
    if (ok) mode = (family === 'summary' && alnum.length >= 12) || (family === 'other' && alnum.length >= 14) ? 'last4' : 'spell';
  }
  // an anonymous long id (tracking-number-like, not a word with a few digits): "ending in …"
  if (!mode && alnum.length >= 14 && digits >= 6 && digits >= letters && !/[a-z]/.test(alnum)) mode = 'last4';
  if (!mode) return null;
  const number = hash && !/\b(?:number|num|no|nr)\.?\s*[:=]?\s*$/i.test(before) ? `number${/[:=]/.test(hash) ? ':' : ''} ` : ''; // "Order #A1B2…" → "Order number A 1 B 2…"
  return `${number}${mode === 'spell' ? spellId(tok) : lastFour(tok)}`;
}

/** 7 → 3+4, 10 → 3+3+4, 11 → 1+3+3+4 */
function spellPhone(d: string): string {
  const sizes = d.length === 7 ? [3, 4] : d.length === 10 ? [3, 3, 4] : [1, 3, 3, 4];
  const out: string[] = [];
  let at = 0;
  for (const n of sizes) {
    out.push(d.slice(at, at + n).split('').join(' '));
    at += n;
  }
  return out.join(', ');
}

/** A machine-made mailbox ("no-reply+8f3a…", a long hex or base64 local part) is not worth reading out. */
function randomLocalPart(user: string): boolean {
  const plus = user.indexOf('+');
  const base = plus < 0 ? user : user.slice(0, plus);
  const tag = plus < 0 ? '' : user.slice(plus + 1);
  if (plus >= 0 && (/^(?:no-?reply|do-?not-?reply|bounces?|mailer-daemon|notifications?)$/i.test(base) || (tag.length >= 6 && /\d/.test(tag)))) return true;
  if (user.length >= 16 && (/\d{8}/.test(user.replace(/\D+/g, '')) || (user.match(/[a-z]\d|\d[a-z]/gi) ?? []).length >= 4)) return true;
  if (/^[0-9a-f]{12,}$/i.test(base) && /\d/.test(base)) return true;
  return base.length >= 12 && /[a-z]/.test(base) && /[A-Z]/.test(base) && /\d/.test(base);
}

/**
 * Speech-only normalization for what TTS engines misread (docs/RENDERING.md §6.4; ElevenLabs Flash v2.5
 * has no server-side normalization, Aura-2 prefers spaced codes and no ALL CAPS). Conservative: only
 * unambiguous patterns; "3/4", "St.", years and quantities are left to the engine. Golden cases:
 * scripts/render/speech-golden.mjs.
 */
export function normalizeForSpeech(text: string): string {
  let s = text.replace(/[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, ''); // bidi / zero-width marks
  // money: "$4,250.00" → "$4,250"; "$1.2M" / "$25k" → "1.2 million dollars"; "$3,000,000" → "3 million dollars"
  s = s.replace(/\$(\d{1,3}(?:,\d{3})*|\d+)\.00\b/g, '$$$1');
  s = s.replace(/\$(\d+(?:\.\d+)?)\s?(k|m|mm|b|bn)\b/gi, (_m, n: string, u: string) => `${n} ${SCALE[u.toLowerCase()]} dollars`);
  s = s.replace(/\$(\d{1,3}),000,000,000\b/g, '$1 billion dollars').replace(/\$(\d{1,3}),(\d)00,000,000\b/g, '$1.$2 billion dollars');
  s = s.replace(/\$(\d{1,3}),000,000\b/g, '$1 million dollars').replace(/\$(\d{1,3}),(\d)00,000\b/g, '$1.$2 million dollars');
  // a reaction names its emoji ("Reacted with 👍." → "Reacted with thumbs up.")
  s = s.replace(/\b(reacted with)\s+([\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}])[\u{FE0F}\u{1F3FB}-\u{1F3FF}]*/giu, (m0, lead: string, e: string) => `${lead} ${EMOJI_WORDS[e] ?? 'an emoji'}`);
  // emoji and pictographs are not read — except a message that is only emoji ("👍" → "thumbs up")
  const bare = s.replace(/[\s\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, '');
  if (bare && /^[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]+$/u.test(bare)) {
    const named = [...bare].map((e) => EMOJI_WORDS[e]).filter(Boolean);
    return named.length ? named.slice(0, 3).join(', ') : 'an emoji';
  }
  s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, '');
  s = s.replace(/([!?])\1+/g, '$1');
  // IP addresses: "from 203.0.113.7" → "from an IP address"; "Your IP address: 203.0.113.7" → "Your IP address"
  s = s.replace(IP_ADDRESS, (m0, lead: string | undefined, addr: string, at: number, all: string) => {
    if (addr.includes(':') && (!/\d/.test(addr) || addr.split(':').filter(Boolean).length < 2)) return m0;
    const prev = /(\w+)\s*$/.exec(all.slice(0, at))?.[1]?.toLowerCase() ?? '';
    return lead && /^(?:your|the|this|that|new|same|an?|unknown|different|whose)$/.test(prev) ? 'IP address' : 'an IP address';
  });
  // times: "3pm" / "3:30 p.m." / "3:00PM" → "3 PM" / "3:30 PM"; "12pm" → "noon" — but "Room 7 am I right" is a verb
  s = s.replace(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?(\s?)([ap])\.?m(\.?)(?![a-z])/gi, (m0, h: string, mi: string | undefined, sp: string, ap: string, dot: string, at: number, all: string) => {
    if (sp && !mi && !m0.includes('.') && /a/i.test(ap) && /^\s+I\b/.test(all.slice(at + m0.length))) return m0;
    const hour = String(parseInt(h, 10));
    const pm = ap.toLowerCase() === 'p';
    const end = dot && at + m0.length >= all.trimEnd().length ? '.' : '';
    if (hour === '12' && (!mi || mi === '00')) return (pm ? 'noon' : 'midnight') + end;
    return `${hour}${mi && mi !== '00' ? `:${mi}` : ''} ${pm ? 'PM' : 'AM'}${end}`;
  });
  // ALL CAPS runs → sentence case; known acronyms, vowel-less ones (NBC, PDF), numbers and day/month names kept,
  // and any caps word the same text also uses in mixed case ("the MOTT insulator")
  const keep = new Set(s.replace(CAPS_RUN, ' ').match(/\b[A-Z][A-Z&]+\b/g) ?? []);
  s = s.replace(CAPS_RUN, (run: string, offset: number, all: string) => sentenceCaseRun(run, offset, all, keep));
  s = s.replace(SHOUTED_NAME, (w) => capitalize(w.toLowerCase())); // "(FRIDAY, 9/11/2026)"
  // dates: "3/14/27" → "March 14, 2027"; "Nov 3" / "Nov. 3" / "3 Nov" → "November 3"; "December 02" → "December 2";
  // "Tue, Nov 4" → "Tuesday, November 4"; "Mon-Fri" → "Monday to Friday"
  s = s.replace(SLASH_DATE, (m0, mo: string, d: string, y: string) => {
    const month = Number(mo);
    const day = Number(d);
    if (month < 1 || month > 12 || day < 1 || day > DAYS_IN_MONTH[month - 1]) return m0;
    const year = y.length === 2 ? (Number(y) <= 69 ? 2000 : 1900) + Number(y) : Number(y);
    return `${MONTH_NAMES[month - 1]} ${day}, ${year}`;
  });
  s = s.replace(MONTH_BEFORE_NUMBER, (m0, a: string) => MONTH_ABBR[a.toLowerCase()] ?? m0);
  s = s.replace(MONTH_AFTER_NUMBER, (m0, a: string) => MONTH_ABBR[a.toLowerCase()] ?? m0);
  s = s.replace(PADDED_DAY, (_m, month: string | undefined, d1: string | undefined, d2: string | undefined) => (month ? `${month} ${d1}` : (d2 ?? '')));
  s = s.replace(DAY_RANGE, (m0, a: string, b: string) => (DAY_ABBR[a.toLowerCase()] && DAY_ABBR[b.toLowerCase()] ? `${DAY_ABBR[a.toLowerCase()]} to ${DAY_ABBR[b.toLowerCase()]}` : m0));
  s = s.replace(DAY_BEFORE_DATE, (m0, a: string) => DAY_ABBR[a.toLowerCase()] ?? m0);
  // identifiers: codes / confirmation / booking / order numbers spelled in full; long tracking numbers "ending in …"
  s = s.replace(ID_CANDIDATE, (m0: string, hash: string | undefined, tok: string, at: number, all: string) => speakId(hash, tok, all.slice(0, at)) ?? m0);
  // a phone number without separators after "call" / "phone" / "text": "Call 5551234" → "5 5 5, 1 2 3 4"
  s = s.replace(/\b(?:call|phone|tel|telephone|mobile|cell|fax|text|sms|whatsapp)\b[^.!?\d]{0,24}?(?<![\w$.,:/-])(\d{10,11}|\d{7})(?![\w%]|[.,:/]\d)/gi, (m0, d: string) => `${m0.slice(0, m0.length - d.length)}${spellPhone(d)}`);
  // one-time codes: 6–8 digits are read digit by digit near a code word ("482917 is your verification code",
  // "Enter 482917 to sign in", "Here it is: 482917") or standing alone as a sentence — not "1500000 visitors"
  s = s.replace(/(?<![\w$.,:/#-])((?:[A-Z]{1,3}-)?\d{6,8})(?![\w%]|[.,:/]\d)/g, (code: string, _c: string, at: number, all: string) => {
    const sentence = all.slice(0, at).split(/[.!?](?:\s+|$)/).pop() ?? '';
    const after = all.slice(at + code.length);
    const near = after.slice(0, 48).split(/[.!?](?:\s|$)/)[0];
    const alone = !/[\p{L}\p{N}]/u.test(sentence) && /^[)"”']?(?:[.!?](?:\s|$)|\s*$)/.test(after);
    return CODE_HINT.test(sentence.slice(-48)) || CODE_HINT.test(near) || /\bis:\s*$/i.test(sentence) || alone ? spellId(code) : code;
  });
  // e-mail addresses: "dana at example dot org" (TTS engines stumble on the punctuation); a machine-made one
  // ("no-reply+8f3a9c…@mail.example.com") is "an address at example.com"
  s = s.replace(/\b([\w.+=-]+)@([\w-]+(?:\.[\w-]+)+)\b/g, (_m, user: string, host: string) =>
    randomLocalPart(user) ? `an address at ${siteOf(host)}` : `${user.replace(/[._]/g, ' ')} at ${host.split('.').join(' dot ')}`,
  );
  // symbols
  s = s.replace(/\s&\s/g, ' and ').replace(/\bw\/o\b/gi, 'without').replace(/\bw\/(?=\s)/gi, 'with').replace(/\s[·•|]\s/g, ', ');
  s = s.replace(/\be\.g\.,?/gi, 'for example').replace(/\bi\.e\.,?/gi, 'that is').replace(/\betc\./gi, 'et cetera');
  return s;
}

// Links. A URL standing alone is "there's a link"; inside a sentence it is "a link to mybank.example" (its site),
// or "a link" for shorteners, click trackers and raw IPs ("verify your account at a link to mybank.example within 24 hours").
const URL_IN_TEXT = /<?(?:https?:\/\/|www\.)[^\s<>()]*[^\s<>().,!?;:'"]>?/gi;
const LINK_OPEN = '';
const LINK_CLOSE = '';
const LINK_SLOT = /([^]*)/g;
const OPAQUE_SITES = new Set('bit.ly t.co tinyurl.com ow.ly goo.gl lnkd.in buff.ly rebrand.ly is.gd cutt.ly sendgrid.net list-manage.com mailchimp.com mcusercontent.com hubspotlinks.com mandrillapp.com sparkpostmail.com exacttarget.com urldefense.com urldefense.proofpoint.com'.split(' '));

function linkSite(url: string): string {
  const rest = url.replace(/^<|>$/g, '').replace(/^https?:\/\//i, '');
  const host = rest.split(/[/?#]/)[0].replace(/^[^@]*@/, '').replace(/:\d+$/, '').toLowerCase();
  const path = rest.slice(rest.split(/[/?#]/)[0].length);
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return '';
  const site = siteOf(host);
  if (OPAQUE_SITES.has(site) || host.includes('safelinks.') || (site === 'google.com' && /^\/url\b/.test(path))) return '';
  return site;
}

function linkWords(slot: string): string {
  if (slot.startsWith('*')) return Number(slot.slice(1)) === 2 ? 'two links' : 'several links';
  return slot ? `a link to ${slot}` : 'a link';
}

/** What the TTS should say for a piece of display text: no markdown, no URLs. */
export function toSpeech(text: string): string {
  let s = text;
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:|www\.)[^)]*\)/gi, '$1');
  s = s.replace(URL_IN_TEXT, (url) => ` ${LINK_OPEN}${linkSite(url)}${LINK_CLOSE} `);
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^\s*[-*+•]\s+/gm, '');
  s = s.replace(/^\s*>\s?/gm, '');
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2');
  s = s.replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,!?;:]|$)/g, '$1$2');
  s = s.replace(/(^|[\s(])_(?=\S)([^_\n]*?\S)_(?=[\s).,!?;:]|$)/g, '$1$2');
  s = s.replace(/`([^`]*)`/g, '$1');
  s = s.replace(/[*~`|]+/g, ' ');
  s = s.replace(/(^|\s)#+(?=\s|$)/g, '$1');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/ ([.,!?;:])/g, '$1');
  if (s.includes(LINK_OPEN)) {
    // neighbouring links are one mention; a segment that is only links is "there's a link"
    s = s.replace(/([^]*)(?:[\s,]*[^]*)+/g, (m0, first: string) => {
      const sites = new Set([...m0.matchAll(LINK_SLOT)].map((m) => m[1]));
      return sites.size === 1 ? `${LINK_OPEN}${first}${LINK_CLOSE}` : `${LINK_OPEN}*${Math.min(sites.size, 3)}${LINK_CLOSE}`;
    });
    const words = (x: string) => hasWords(x.replace(LINK_SLOT, ''));
    if (!words(s)) s = LINK_PHRASE;
    else
      s = s.replace(LINK_SLOT, (m0, slot: string, at: number, all: string) => {
        const before = all.slice(0, at).split(/[.!?](?:\s+|$)/).pop() ?? '';
        const after = all.slice(at + m0.length).split(/[.!?](?:\s|$)/)[0];
        if (words(before) || words(after)) return linkWords(slot);
        return all.slice(0, at).trim() ? capitalize(LINK_PHRASE) : LINK_PHRASE; // the URL is a sentence of its own
      });
  }
  s = normalizeForSpeech(s).replace(/\s+/g, ' ').trim();
  return hasWords(s) ? s : '';
}

/** Splits text for vendors with a per-message cap (Deepgram Aura: 2,000 chars per Speak). */
export function splitForLimit(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const space = rest.lastIndexOf(' ', max);
    const cut = space > max / 2 ? space + 1 : max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

// ---------------------------------------------------------------------------
// Caption cuts
// ---------------------------------------------------------------------------

/** Reveal through the end of the word that contains `index` (a word shows when it starts). */
export function wordEndAt(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (/\s/.test(text[index - 1])) return index;
  const rest = text.slice(index);
  const m = /\s/.exec(rest);
  return m ? index + m.index : text.length;
}

/** Cut back to the last whole word before `index` (what was actually heard). */
export function wordStartAt(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (/\s/.test(text[index]) || /\s/.test(text[index - 1])) return index;
  const head = text.slice(0, index);
  const space = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'));
  return space < 0 ? 0 : space + 1;
}
