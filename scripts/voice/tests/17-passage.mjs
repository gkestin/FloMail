/**
 * One-tap verification (VOICE-UX-V2 §12.7.1): a summary sentence's quote is found in the email's
 * rendered text as forgivingly as the server located it (case, whitespace, typographic quotes and
 * dashes) and mapped back to the original characters — never a nearby passage instead.
 */
export async function run({ test, load, assert }) {
  const { foldText, locateIn } = await load('src/lib/voice/passage.ts');
  const body = 'Hi all,\n\nSecond, the final lab writeups are now due December 12 at 5 pm instead of the 10th. Several of you asked — and Dana agreed it was “fair”.';

  await test('passage: an exact quote maps to its own characters', () => {
    const q = 'the final lab writeups are now due December 12 at 5 pm';
    const at = locateIn(body, q);
    assert.ok(at);
    assert.equal(body.slice(at[0], at[1]), q);
  });

  await test('passage: whitespace runs, case, curly quotes and dashes are forgiven; the original text is returned', () => {
    const at = locateIn(body, 'several of you asked - and dana agreed it was "fair"');
    assert.ok(at);
    assert.equal(body.slice(at[0], at[1]), 'Several of you asked — and Dana agreed it was “fair”');
    const wrapped = locateIn('Hi all,\n\nSecond,\n  the final', 'second, the final');
    assert.ok(wrapped);
  });

  await test('passage: a quote that is not in the email points at nothing (no nearby passage); too short to trust → nothing', () => {
    assert.equal(locateIn(body, 'due December 14 at 5 pm'), null);
    assert.equal(locateIn(body, 'Hi'), null);
  });

  await test('passage: a table row quoted as the summarizer reads it ("a | b | c") matches the shown cells (joined by spaces)', () => {
    const shown = 'Item Qty Price Merino wool socks 2 $36.00 Trail running cap 1 $28.00';
    const at = locateIn(shown, 'Merino wool socks | 2 | $36.00');
    assert.ok(at);
    assert.equal(shown.slice(at[0], at[1]), 'Merino wool socks 2 $36.00');
  });

  await test('passage: an ellipsis quoted as "..." matches "…" (and the other way round)', () => {
    const shown = 'DreamSky Wooden Digital Alarm Clock… Quantity: 1';
    const at = locateIn(shown, 'Digital Alarm Clock for...');
    assert.equal(at, null, 'different words: no match');
    const at2 = locateIn(shown, 'Wooden Digital Alarm Clock...');
    assert.ok(at2);
    assert.equal(shown.slice(at2[0], at2[1]), 'Wooden Digital Alarm Clock…');
  });

  await test('passage: a list item quoted with its marker ("- A disclaimer …") matches the shown item (its marker drawn apart)', () => {
    const shown = 'Key points • A disclaimer with respect to harms potentially caused';
    const at = locateIn(shown, '- A disclaimer with respect to harms');
    assert.ok(at);
    assert.equal(shown.slice(at[0], at[1]), 'A disclaimer with respect to harms');
  });

  await test('passage: foldText keeps a map from every folded character back to the original', () => {
    const { folded, map } = foldText('  A  “b”\n—c ');
    assert.equal(folded, 'a "b" -c ');
    assert.equal(map.length, folded.length);
    assert.equal(map[0], 2);
  });
}
