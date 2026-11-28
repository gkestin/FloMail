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

function isBoundary(before: string, punct: string, next: string | undefined): boolean {
  if (punct !== '.') return true; // "?", "!", "…", "?!", "..." end a sentence
  const token = /([\p{L}\p{N}.]+)$/u.exec(before)?.[1]?.toLowerCase() ?? '';
  if (ABBREVIATIONS.has(token)) return false;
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

/**
 * Speech-only normalization for what TTS engines misread (docs/RENDERING.md §6.4; ElevenLabs Flash v2.5
 * has no server-side normalization, Aura-2 prefers spaced codes and no ALL CAPS). Conservative: only
 * unambiguous patterns; "3/4", "St.", years and quantities are left to the engine.
 */
export function normalizeForSpeech(text: string): string {
  let s = text;
  // money: "$4,250.00" → "$4,250"; "$1.2M" / "$25k" → "1.2 million dollars"; "$3,000,000" → "3 million dollars"
  s = s.replace(/\$(\d{1,3}(?:,\d{3})*|\d+)\.00\b/g, '$$$1');
  s = s.replace(/\$(\d+(?:\.\d+)?)\s?(k|m|mm|b|bn)\b/gi, (_m, n: string, u: string) => `${n} ${SCALE[u.toLowerCase()]} dollars`);
  s = s.replace(/\$(\d{1,3}),000,000,000\b/g, '$1 billion dollars').replace(/\$(\d{1,3}),(\d)00,000,000\b/g, '$1.$2 billion dollars');
  s = s.replace(/\$(\d{1,3}),000,000\b/g, '$1 million dollars').replace(/\$(\d{1,3}),(\d)00,000\b/g, '$1.$2 million dollars');
  // times: "3pm" / "3:30 p.m." / "3:00PM" → "3 PM" / "3:30 PM"; "12pm" → "noon"
  s = s.replace(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s?([ap])\.?m(\.?)(?![a-z])/gi, (m0, h: string, mi: string | undefined, ap: string, dot: string, at: number, all: string) => {
    const hour = String(parseInt(h, 10));
    const pm = ap.toLowerCase() === 'p';
    const end = dot && at + m0.length >= all.trimEnd().length ? '.' : '';
    if (hour === '12' && (!mi || mi === '00')) return (pm ? 'noon' : 'midnight') + end;
    return `${hour}${mi && mi !== '00' ? `:${mi}` : ''} ${pm ? 'PM' : 'AM'}${end}`;
  });
  // dates: "Nov 3" / "Nov. 3" → "November 3"; "Tue," → "Tuesday,"
  s = s.replace(/\b(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.?(?=\s+\d{1,2}\b)/gi, (m0, a: string) => MONTH_ABBR[a.toLowerCase()] ?? m0);
  s = s.replace(/\b(mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\.?(?=,\s)/gi, (m0, a: string) => DAY_ABBR[a.toLowerCase()] ?? m0);
  // one-time codes: a standalone run of 6–8 digits is read digit by digit
  s = s.replace(/(^|[\s:(])(\d{6,8})(?=$|[\s.,;:!?)])/g, (_m, pre: string, d: string) => `${pre}${d.split('').join(' ')}`);
  // long letter+digit identifiers (tracking / order numbers): "ending in 6 7 8 4"
  s = s.replace(/\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9][A-Z0-9-]{9,}\b/g, (id) => `ending in ${id.replace(/-/g, '').slice(-4).split('').join(' ')}`);
  // e-mail addresses: "dana at example dot org" (TTS engines stumble on the punctuation)
  s = s.replace(/\b([\w.+-]+)@([\w-]+(?:\.[\w-]+)+)\b/g, (_m, user: string, host: string) => `${user.replace(/[._]/g, ' ')} at ${host.split('.').join(' dot ')}`);
  // symbols
  s = s.replace(/\s&\s/g, ' and ').replace(/\bw\/o\b/gi, 'without').replace(/\bw\/(?=\s)/gi, 'with').replace(/\s[·•|]\s/g, ', ');
  s = s.replace(/\be\.g\.,?/gi, 'for example').replace(/\bi\.e\.,?/gi, 'that is').replace(/\betc\./gi, 'et cetera');
  // emoji and pictographs are not read — except a message that is only emoji ("👍" → "thumbs up")
  const bare = s.replace(/[\s\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, '');
  if (bare && /^[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]+$/u.test(bare)) {
    const named = [...bare].map((e) => EMOJI_WORDS[e]).filter(Boolean);
    return named.length ? named.slice(0, 3).join(', ') : 'an emoji';
  }
  s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, '');
  // ALL CAPS runs (3+ words) → sentence case (acronyms of ≤ 4 letters stay)
  s = s.replace(/\b([A-Z][A-Z'’-]+(?:\s+[A-Z][A-Z'’-]+){2,})\b/g, (run) =>
    run
      .split(/\s+/)
      .map((w, i) => {
        if (w.length <= 4 && /^[A-Z]+$/.test(w) && i > 0) return w;
        const lower = w.toLowerCase();
        const proper = /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december)$/.test(lower);
        return i === 0 || proper ? lower[0].toUpperCase() + lower.slice(1) : lower;
      })
      .join(' '),
  );
  s = s.replace(/([!?])\1+/g, '$1');
  return s;
}

/** What the TTS should say for a piece of display text: no markdown, no URLs. */
export function toSpeech(text: string): string {
  let s = text;
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:|www\.)[^)]*\)/gi, '$1');
  s = s.replace(/<?(?:https?:\/\/|www\.)[^\s<>()]*[^\s<>().,!?;:'"]>?/gi, ` ${LINK_PHRASE} `);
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
  s = s.replace(new RegExp(`(?:${LINK_PHRASE}[\\s,]*){2,}`, 'g'), `${LINK_PHRASE} `).trim();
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
