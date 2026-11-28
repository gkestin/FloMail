/**
 * Lane notes (VOICE-UX-V2 §4.1, §10.19): one short line for what a run did to a document —
 * "Drafted a reply to Maya", "Updated the draft · Tuesday → Wednesday", "Found 3 from Maya",
 * "Read Maya's email", "Opened weather.gov" — never its content. Sent as tool_finished.note.
 * Pure.
 */
import type { EmailDraft } from '@/types';

/** At most this many words on each side of a change ("Tuesday → Wednesday"). */
const DIFF_WORDS = 4;
/** More than this share of the body changed: "rewritten". */
const REWRITE_SHARE = 0.6;

const words = (s: string): string[] => (s || '').split(/\s+/).filter(Boolean);
const bare = (w: string): string => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const same = (a: string, b: string): boolean => bare(a).toLowerCase() === bare(b).toLowerCase();

function span(ws: string[]): string {
  const cut = ws.length > DIFF_WORDS ? [...ws.slice(0, DIFF_WORDS - 1), '…'] : ws;
  return cut.map((w, i) => (i === 0 || i === cut.length - 1 ? bare(w) || w : w)).join(' ');
}

/**
 * The change from `before` to `after` in a few words: "Tuesday → Wednesday", "added “see you
 * then”", "removed “and Friday”", "rewritten"; null when the words are the same.
 */
export function diffPhrase(before: string, after: string): string | null {
  const a = words(before);
  const b = words(after);
  let p = 0;
  while (p < a.length && p < b.length && same(a[p], b[p])) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && same(a[a.length - 1 - s], b[b.length - 1 - s])) s++;
  const gone = a.slice(p, a.length - s);
  const added = b.slice(p, b.length - s);
  if (!gone.length && !added.length) return null;
  if (Math.max(gone.length, added.length) > REWRITE_SHARE * Math.max(a.length, b.length, 1) && Math.max(gone.length, added.length) > DIFF_WORDS * 2) return 'rewritten';
  if (!gone.length) return `added “${span(added)}”`;
  if (!added.length) return `removed “${span(gone)}”`;
  return `${span(gone)} → ${span(added)}`;
}

/** "Maya", "Dana and Bob", "3 people" — who a draft goes to, for a note. */
function toWords(names: string[]): string {
  if (names.length <= 2) return names.join(' and ') || 'nobody yet';
  return `${names.length} people`;
}

/** The note of a new draft: "Drafted a reply to Maya" / "Drafted a forward to Dana" / "Drafted an email to Bob". */
export function draftedNote(draft: Pick<EmailDraft, 'type' | 'to'>, nameOf: (address: string) => string): string {
  const to = toWords(draft.to.map(nameOf));
  if (draft.type === 'forward') return `Drafted a forward to ${to}`;
  if (draft.type === 'new') return `Drafted an email to ${to}`;
  return `Drafted a reply to ${to}`;
}

/** The note of a revised draft: "Updated the draft · Tuesday → Wednesday" (the body), else what else changed. */
export function updatedNote(before: EmailDraft, after: EmailDraft, nameOf: (address: string) => string): string {
  const body = diffPhrase(before.body, after.body);
  if (body) return `Updated the draft · ${body}`;
  if (before.to.join() !== after.to.join()) return `Updated the draft · to ${toWords(after.to.map(nameOf))}`;
  if ((before.cc || []).join() !== (after.cc || []).join()) return after.cc?.length ? `Updated the draft · copying ${toWords(after.cc.map(nameOf))}` : 'Updated the draft · no copies';
  if (before.subject !== after.subject) return 'Updated the draft · the subject';
  return 'Updated the draft';
}
