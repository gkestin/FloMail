/**
 * The draft as a document (VOICE-UX-V2 §3, §10.16, §11.5): a voice edit marks exactly the words it
 * changed; the AI's own phrases (the server's `added`) are found as exact substrings only.
 */
export async function run({ test, load, assert }) {
  const { addedRanges, changedWords } = await load('src/lib/voice/draft-marks.ts');
  const before = 'I’ll be there Tuesday at 3 to pick up the kit.';
  const after = 'I’ll be there Wednesday at 3 to pick up the kit.';

  await test('draft marks: a voice edit marks the changed word only ("Tuesday → Wednesday")', () => {
    const r = changedWords(before, after);
    assert.deepEqual(r.map(([a, b]) => after.slice(a, b)), ['Wednesday']);
  });

  await test('draft marks: an added clause is one range; an unchanged draft has none', () => {
    const longer = `${after} Pizza is on me.`;
    assert.deepEqual(changedWords(after, longer).map(([a, b]) => longer.slice(a, b)), ['Pizza is on me.']);
    assert.deepEqual(changedWords(after, after), []);
  });

  await test('added phrases (§11.5): exact substrings only — a phrase not in the body is skipped, never approximated', () => {
    const r = addedRanges(after, ['to pick up the kit', 'at 4', '  ']);
    assert.deepEqual(r.map(([a, b]) => after.slice(a, b)), ['to pick up the kit']);
    assert.deepEqual(addedRanges(after, undefined), []);
  });
}
