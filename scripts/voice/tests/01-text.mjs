/** text.ts: tokens, completeness heuristics, sentence chunker, speech sanitizer, caption cuts. */
export async function run({ test, load, assert }) {
  const t = await load('src/lib/voice/text.ts');

  await test('words / hasWords / capitalizeFirst', () => {
    assert.deepEqual(t.words("Archive it — don't wait!"), ['archive', 'it', "don't", 'wait']);
    assert.equal(t.hasWords('...'), false);
    assert.equal(t.hasWords(' — '), false);
    assert.equal(t.hasWords('ok.'), true);
    assert.equal(t.capitalizeFirst('archive it.'), 'Archive it.');
    assert.equal(t.capitalizeFirst('"archive" it'), '"Archive" it');
    assert.equal(t.capitalizeFirst('...'), '...');
  });

  await test('looksIncomplete: comma, conjunction, filler, dangling verb', () => {
    for (const s of ['Archive it, and', 'archive it,', 'Reply saying', 'Snooze it until', 'Then read me the', 'Archive it and um', 'So...']) {
      assert.equal(t.looksIncomplete(s), true, s);
    }
    for (const s of ['Archive it.', 'Skip this one', 'Snooze until Monday morning.', 'Read it', 'Yes']) {
      assert.equal(t.looksIncomplete(s), false, s);
    }
  });

  // Reviewer finding 8: a sentence that ENDS is complete, whatever its last word is.
  await test('looksIncomplete: terminal punctuation ends the utterance even after a dangling word', () => {
    for (const s of ['Um.', 'Who is it from?', 'Archive it and.', 'What is this about?', 'Read me the.', 'So!', 'Go on then.', 'That is the one I was waiting for.']) {
      assert.equal(t.looksIncomplete(s), false, s);
    }
    // …but a trailing comma, colon, dash or ellipsis still means more is coming
    for (const s of ['Archive it, and then,', 'Reply saying:', 'Tell her —', 'Well...', 'So…']) assert.equal(t.looksIncomplete(s), true, s);
  });

  await test('isFillerOnly', () => {
    assert.equal(t.isFillerOnly('Um.'), true);
    assert.equal(t.isFillerOnly('uh, hmm'), true);
    assert.equal(t.isFillerOnly('Um, archive it'), false);
    assert.equal(t.isFillerOnly('...'), false);
  });

  await test('sentence chunker: streamed deltas come out as whole sentences that re-concatenate exactly', () => {
    const text = 'Archived. Next up is a note from Dr. Smith about the 3.5 percent raise, e.g. the one J. K. mentioned! Want me to read it?';
    const chunker = new t.SentenceChunker();
    const out = [];
    for (const word of text.split(/(?<= )/)) out.push(...chunker.push(word));
    out.push(...chunker.flush());
    assert.equal(out.join(''), text);
    assert.deepEqual(out.map((s) => s.trim()), [
      'Archived.',
      'Next up is a note from Dr. Smith about the 3.5 percent raise, e.g. the one J. K. mentioned!',
      'Want me to read it?',
    ]);
  });

  await test('sentence chunker: waits for the character after the period; newline is a boundary', () => {
    const chunker = new t.SentenceChunker();
    assert.deepEqual(chunker.push('Done.'), []);
    assert.deepEqual(chunker.push(' '), []); // could still be "Done. and…"
    assert.deepEqual(chunker.push('Next'), ['Done. ']);
    assert.deepEqual(chunker.push(' one\n'), ['Next one\n']);
    assert.deepEqual(chunker.flush(), []);
  });

  await test('sentence chunker: a long unpunctuated clause is cut at a clause boundary, never mid-word', () => {
    const long = `${'word '.repeat(30)}and more, ${'tail '.repeat(40)}`;
    const out = t.splitSentences(long, 240);
    assert.equal(out.join(''), long);
    assert.ok(out.length >= 2);
    for (const chunk of out.slice(0, -1)) {
      assert.ok(chunk.length <= 240, `chunk too long: ${chunk.length}`);
      assert.match(chunk, /\s$/);
    }
  });

  await test('sentence chunker: watchdog cut releases whole words only', () => {
    const chunker = new t.SentenceChunker();
    chunker.push('Let me look into that for y');
    assert.deepEqual(chunker.cutAtWord(), ['Let me look into that for ']);
    assert.equal(chunker.pending, 'y');
  });

  await test('toSpeech strips markdown and never reads a URL (display text is untouched)', () => {
    const display = '**Heads up:** see [the doc](https://example.com/a?b=1) or https://flomail.app/x/y. Use `npm run dev`.\n- first *item*\n- second_item';
    const speech = t.toSpeech(display);
    assert.equal(speech.includes('http'), false);
    assert.equal(speech.includes('*'), false);
    assert.equal(speech.includes('`'), false);
    // a URL inside a sentence names its site; one standing alone is "there's a link" (docs/RENDERING.md §6.4)
    assert.match(speech, /Heads up: see the doc or a link to flomail\.app\. Use npm run dev\. first item second_item/);
    assert.equal(t.toSpeech('https://a.example.com https://b.example.com'), "there's a link");
    assert.equal(t.toSpeech('---'), '');
    // underscores inside an address are not markdown (the address itself is said as words, docs/RENDERING.md §6.4)
    assert.equal(t.toSpeech('greg_kestin@example.com is fine'), 'greg kestin at example dot com is fine');
  });

  await test('splitForLimit respects the cap at word boundaries', () => {
    const parts = t.splitForLimit('alpha beta gamma delta epsilon', 12);
    assert.equal(parts.join(''), 'alpha beta gamma delta epsilon');
    assert.ok(parts.every((p) => p.length <= 12));
  });

  await test('wordEndAt / wordStartAt', () => {
    const s = 'Archived the Klarna email.';
    assert.equal(s.slice(0, t.wordEndAt(s, 11)), 'Archived the'); // "th|e" → finish the word
    assert.equal(s.slice(0, t.wordEndAt(s, 9)), 'Archived ');
    assert.equal(s.slice(0, t.wordStartAt(s, 11)), 'Archived '); // heard only whole words
    assert.equal(s.slice(0, t.wordStartAt(s, 8)), 'Archived');
    assert.equal(t.wordEndAt(s, 0), 0);
    assert.equal(t.wordStartAt(s, 999), s.length);
  });
}
