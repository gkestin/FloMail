/**
 * What of a spoken line is on screen right now, and which part is tinted (VOICE-UX-V2 P4,
 * §10.11, §10.18): one highlight for "being spoken", never ahead of the audio. Pure — the
 * lane line toggles attributes on its sentence spans from this (no React state per tick).
 *
 *  - not driven by speech (typed, silent): the whole text, untinted;
 *  - not heard yet: nothing (the line appears with its first sentence);
 *  - being heard: the sentences up to the one being heard; with exact timing (ElevenLabs
 *    alignment) that sentence is tinted, with estimated timing (Aura) the whole turn so far is;
 *  - heard: the whole text, untinted;
 *  - cut by a barge-in: the text exactly up to what was heard, then "—";
 *  - never heard at all (cut before its first word, rapid input): the whole text, muted.
 */
import type { Reveal } from './speech-queue';

export interface Sentence {
  start: number;
  /** End (exclusive), trailing space not included. */
  end: number;
  text: string;
}

/** Sentences of `text` with their offsets (a full stop, ? ! or … followed by a space or the end; closing quotes stay with it). */
export function splitSentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  const re = /[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (!m[0]) {
      re.lastIndex += 1;
      continue;
    }
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (!body) continue;
    const start = m.index + lead;
    // "Dr. Ortiz", "3.5", "e.g. this": a stop not followed by a space and a capital/quote/digit continues the sentence.
    const prev = out[out.length - 1];
    const joined = prev && /(?:\b[A-Z][a-z]{0,3}|\b[a-z]\.[a-z]|\d)\.$/.test(prev.text) && /^[a-z0-9]/.test(body);
    if (joined) {
      prev.end = start + body.length;
      prev.text = text.slice(prev.start, prev.end);
    } else out.push({ start, end: start + body.length, text: body });
  }
  return out;
}

export interface ActiveRange {
  /** Characters of the text on screen. */
  shown: number;
  /** The tinted part [start, end), or null. */
  active: { start: number; end: number } | null;
  /** Cut mid-way: the text ends at `shown`, followed by "—". */
  cut: boolean;
  /** Never heard: the whole text, muted and untinted. */
  unspoken: boolean;
  /** Not heard yet: the line is not shown. */
  pending: boolean;
}

const ALL = (n: number): ActiveRange => ({ shown: n, active: null, cut: false, unspoken: false, pending: false });

export function activeRange(text: string, reveal: Reveal | undefined, exact: boolean, sentences: Sentence[] = splitSentences(text)): ActiveRange {
  const n = text.length;
  if (!reveal || reveal.status === 'done') return ALL(n);
  if (reveal.status === 'interrupted') {
    if (reveal.chars <= 0) return { ...ALL(n), unspoken: true };
    const shown = Math.min(n, reveal.chars);
    return shown >= n ? ALL(n) : { shown, active: null, cut: true, unspoken: false, pending: false };
  }
  if (reveal.status === 'pending' || reveal.chars <= 0) return { shown: 0, active: null, cut: false, unspoken: false, pending: true };
  // Speaking: the sentence holding the last character heard.
  const at = Math.min(n, reveal.chars) - 1;
  let current = sentences.find((s) => s.start <= at && at < s.end) ?? [...sentences].reverse().find((s) => s.start <= at) ?? null;
  if (!current) current = { start: 0, end: n, text };
  const shown = current.end;
  return { shown, active: exact ? { start: current.start, end: current.end } : { start: sentences[0]?.start ?? 0, end: shown }, cut: false, unspoken: false, pending: false };
}
