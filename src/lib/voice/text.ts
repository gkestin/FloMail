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

/** "archive it, and" / "reply saying" / "snooze it until" — the speaker is probably not done. */
export function looksIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/(,|;|:|-|—|–|…|\.\.\.)\s*$/.test(trimmed)) return true;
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

/** Removes the first `count` words from `text`, keeping the rest verbatim. */
export function dropLeadingWords(text: string, count: number): string {
  if (count <= 0) return text;
  const re = /[\p{L}\p{N}']+/gu;
  let seen = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (!/[\p{L}\p{N}]/u.test(m[0])) continue;
    seen += 1;
    if (seen === count) return text.slice(m.index + m[0].length).replace(/^[\s.,!?;:…"'”’)\]-]+/, '');
  }
  return '';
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
