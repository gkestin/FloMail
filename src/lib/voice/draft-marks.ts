/**
 * Marks on a draft document (docs/VOICE-UX-V2.md §3, §10.16, §11.5): the words a voice edit
 * changed (white, until the next edit or the send) and the phrases the AI added that the user did
 * not say (dotted underline — the server keeps only exact substrings of the body, `draft.added`).
 * Pure; the draft document renders them.
 */

/** Word ranges of `after` that are new compared with `before` (a voice edit's marks, §3, §10.16). */
export function changedWords(before: string, after: string): Array<[number, number]> {
  const tok = (t: string): Array<{ w: string; start: number; end: number }> => {
    const out: Array<{ w: string; start: number; end: number }> = [];
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t))) out.push({ w: m[0].toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), start: m.index, end: m.index + m[0].length });
    return out;
  };
  const a = tok(before);
  const b = tok(after);
  if (!a.length || a.length * b.length > 250_000) return [];
  // LCS on words: words of `after` outside it are the change.
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i].w === b[j].w ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const keep = new Set<number>();
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i].w === b[j].w) {
      keep.add(j);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  const ranges: Array<[number, number]> = [];
  b.forEach((t, j) => {
    if (keep.has(j)) return;
    const last = ranges[ranges.length - 1];
    if (last && after.slice(last[1], t.start).trim() === '') last[1] = t.end;
    else ranges.push([t.start, t.end]);
  });
  return ranges;
}

/** Exact phrases of `body` the AI added (§11.5), as ranges (the server keeps only exact substrings; anything else is skipped). */
export function addedRanges(body: string, added: string[] | undefined): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const phrase of added ?? []) {
    const at = phrase.trim() ? body.indexOf(phrase.trim()) : -1;
    if (at >= 0) out.push([at, at + phrase.trim().length]);
  }
  return out;
}

