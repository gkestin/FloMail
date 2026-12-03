/**
 * Reading aloud over the email AS DESIGNED (Dec 2026): where each sentence of the read plan is in the
 * rendered email (the thread view's frame, or its plain-text view), so the sentence being heard can be
 * lit inside the real email instead of a re-typeset copy of its words. The plan is built from the same
 * parse as the frame (docs/RENDERING.md §6–§7), so most sentences are found word for word; table
 * descriptions and other spoken-only lines are not (they are simply not lit). When too few are found the
 * reading view falls back to the reader layout.
 */
import type { ReadPlan } from '@/lib/agent/read-plan';
import { foldText, rangeIn, textIndex } from '@/lib/voice/passage';

export const READ_HIGHLIGHT = 'vf-read';
export const MARK_HIGHLIGHT = 'vf-read-mark';
/** The sentence heard: the live tint (cyan) — readable on white paper and on the dark theme alike. */
export const READ_RULE = 'background-color: rgba(34, 211, 238, 0.32); color: inherit;';
/** Voices without timestamps (Aura): the paragraph being read, quieter than a sentence (VOICE-UX §7.5). */
export const PARA_RULE = 'background-color: rgba(34, 211, 238, 0.14); color: inherit;';
/** The place marker (paused / stopped): still grey. */
export const MARK_RULE = 'background-color: rgba(148, 163, 184, 0.38); color: inherit;';
/** Below this share of sentences found, the reader layout reads better than a mostly unlit email. */
export const MIN_FOUND = 0.5;

const LIST_MARKER = /^\s*(?:[-–—•*·]|\d{1,2}[.)])\s+/;

export interface SentenceMap {
  /** By place key ("m.b.s"). */
  ranges: Map<string, Range>;
  /** By block ("m.b"): from its first found sentence to its last — lit for voices without timestamps (Aura). */
  blocks: Map<string, Range>;
  total: number;
  found: number;
  /** Every message's content was there to search (frames loaded). */
  complete: boolean;
}

/** An email frame's document once its srcdoc has loaded (before that it is an empty about:blank). */
function loadedFrameBody(frame: HTMLIFrameElement): HTMLElement | null {
  try {
    const d = frame.contentDocument;
    if (!d || d.readyState !== 'complete' || !d.body || d.body.childElementCount === 0) return null;
    return d.body;
  } catch {
    return null;
  }
}

/** The element whose text is message `mi`'s rendering: its frame's body, or the wrapper itself (plain text). null: not ready. */
export function messageContainer(wrapper: Element | null): Element | null {
  if (!wrapper) return null;
  const frame = wrapper.querySelector('iframe');
  return frame ? loadedFrameBody(frame) : wrapper;
}

export function mapSentences(plan: ReadPlan, containerOf: (mi: number) => Element | null): SentenceMap {
  const ranges = new Map<string, Range>();
  const blocks = new Map<string, Range>();
  let total = 0;
  let found = 0;
  let complete = true;
  plan.messages.forEach((m, mi) => {
    const sentences = m.blocks.flatMap((b, bi) => b.sentences.map((t, si) => ({ key: `${mi}.${bi}.${si}`, text: t })));
    total += sentences.length;
    const el = containerOf(mi);
    if (!el) {
      complete = false;
      return;
    }
    const index = textIndex(el);
    const { folded, map } = foldText(index.joined);
    let cursor = 0;
    for (const { key, text } of sentences) {
      const full = foldText(text.replace(LIST_MARKER, '')).folded.trim();
      // Its closing punctuation when the email has it there too (the range is then exactly the sentence), else without.
      const bare = full.replace(/[.!?…:;,]+$/, '');
      if (bare.length < 2) continue;
      let q = full;
      let at = folded.indexOf(q, cursor);
      if (at < 0 && bare !== full) {
        q = bare;
        at = folded.indexOf(q, cursor);
      }
      let len = q.length;
      // A long sentence whose end differs a little (a link shown as its host, a footnote mark): anchor on its start.
      if (at < 0 && q.length > 48) {
        at = folded.indexOf(q.slice(0, 36), cursor);
        len = Math.min(q.length, folded.length - at);
      }
      if (at < 0 || len <= 0) continue;
      const range = rangeIn(index, map[at], map[at + len - 1] + 1);
      if (!range) continue;
      ranges.set(key, range);
      found += 1;
      cursor = at + len;
      const block = key.slice(0, key.lastIndexOf('.'));
      const b = blocks.get(block);
      if (!b) blocks.set(block, range.cloneRange());
      else b.setEnd(range.endContainer, range.endOffset);
    }
  });
  return { ranges, blocks, total, found, complete };
}
