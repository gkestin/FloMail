/**
 * VOICE-UX-V2 P4 / P5: the one highlight for "being spoken" (activeRange — sentence tint with
 * exact timing, turn-level on Aura, never ahead; a cut line ends with "—") and the dim timeline
 * (who is talking → the document steps back), as pure timelines.
 */
export async function run({ test, load, assert }) {
  const { activeRange, splitSentences } = await load('src/lib/voice/active-range.ts');
  const { DimTimeline, liveSignal, QUIET_BRIGHT_MS, THINKING_DIM_MS, USER_DIM_DEBOUNCE_MS } = await load('src/lib/voice/live-signal.ts');
  const text = 'Dana Ortiz, the course head. She sent the syllabus in September. Back to the email —';
  const s = splitSentences(text);
  const part = (r) => (r.active ? text.slice(r.active.start, r.active.end) : null);

  await test('splitSentences: offsets match the text; a trailing dash line is its own sentence', () => {
    assert.deepEqual(s.map((x) => x.text), ['Dana Ortiz, the course head.', 'She sent the syllabus in September.', 'Back to the email —']);
    for (const x of s) assert.equal(text.slice(x.start, x.end), x.text);
  });

  await test('activeRange: not heard yet → hidden; the sentence being heard is shown and tinted (exact); never a later one', () => {
    assert.equal(activeRange(text, { chars: 0, status: 'pending' }, true).pending, true);
    const first = activeRange(text, { chars: 3, status: 'speaking' }, true);
    assert.equal(part(first), 'Dana Ortiz, the course head.');
    assert.equal(first.shown, s[0].end, 'the rest is not on screen yet');
    const second = activeRange(text, { chars: s[1].start + 2, status: 'speaking' }, true);
    assert.equal(part(second), 'She sent the syllabus in September.');
    // The pause after a full stop: the sentence just heard stays lit, the next one is not shown.
    const gap = activeRange(text, { chars: s[0].end, status: 'speaking' }, true);
    assert.equal(part(gap), 'Dana Ortiz, the course head.');
  });

  await test('activeRange: estimated timing (Aura) tints the turn so far, not a sentence', () => {
    const r = activeRange(text, { chars: s[1].start + 2, status: 'speaking' }, false);
    assert.equal(part(r), 'Dana Ortiz, the course head. She sent the syllabus in September.');
  });

  await test('activeRange: heard → all, untinted; cut → exactly what was heard then "—"; never heard → all, muted; no speech → all', () => {
    assert.deepEqual(activeRange(text, { chars: text.length, status: 'done' }, true), { shown: text.length, active: null, cut: false, unspoken: false, pending: false });
    const cut = activeRange(text, { chars: 40, status: 'interrupted' }, true);
    assert.deepEqual([cut.shown, cut.cut, cut.active], [40, true, null]);
    assert.equal(activeRange(text, { chars: 0, status: 'interrupted' }, true).unspoken, true);
    assert.equal(activeRange(text, undefined, true).shown, text.length);
  });

  const run = (steps) => {
    const d = new DimTimeline();
    const out = [];
    for (const [t, sig] of steps) {
      if (sig) d.update(sig, t);
      out.push([t, d.dimmed(t)]);
    }
    return out;
  };

  await test('liveSignal: user words only when admitted; an AI line speaking; read audio is the document; thinking', () => {
    const base = { state: 'listening', userWords: false, laneSpeaking: false, documentSpeaking: false };
    assert.equal(liveSignal({ ...base, state: 'hearing', userWords: true }), 'user');
    assert.equal(liveSignal({ ...base, state: 'hearing', userWords: false }), 'none');
    assert.equal(liveSignal({ ...base, state: 'speaking', laneSpeaking: true }), 'assistant');
    assert.equal(liveSignal({ ...base, state: 'speaking', documentSpeaking: true }), 'document');
    assert.equal(liveSignal({ ...base, state: 'thinking' }), 'thinking');
  });

  await test('dim: an earcon-only reflex never dims ("archive it" is not admitted words; thinking < 1 s; the earcon is no lane line)', () => {
    const t = run([[0, 'none'], [100, 'none'], [700, 'thinking'], [1100, 'none'], [1200, null], [3000, null]]);
    assert.ok(t.every(([, dim]) => !dim), JSON.stringify(t));
  });

  await test('dim: admitted words dim after 250 ms; a discarded utterance restores at once', () => {
    const t = run([[0, 'user'], [USER_DIM_DEBOUNCE_MS - 10, null], [USER_DIM_DEBOUNCE_MS, null], [900, 'none']]);
    assert.deepEqual(t.map(([, d]) => d), [false, false, true, false]);
  });

  await test('dim: your words → thinking → the answer → quiet: dim throughout, bright 1.5 s after the last audible line (one timer)', () => {
    const t = run([[0, 'user'], [400, null], [800, 'thinking'], [1500, 'assistant'], [4000, 'none'], [4000 + QUIET_BRIGHT_MS - 10, null], [4000 + QUIET_BRIGHT_MS, null]]);
    assert.deepEqual(t.map(([, d]) => d), [false, true, true, true, true, true, false]);
  });

  await test('dim: thinking alone dims only after 1 s; a document read is bright at once (the answer ends with "Back to the email —" in the read)', () => {
    const t = run([[0, 'thinking'], [THINKING_DIM_MS - 10, null], [THINKING_DIM_MS, null], [1500, 'assistant'], [2500, 'document']]);
    assert.deepEqual(t.map(([, d]) => d), [false, false, true, true, false]);
  });

  await test('dim: barge-in on an answer — your words keep it dim; when they become no turn it restores', () => {
    const t = run([[0, 'assistant'], [500, 'user'], [600, null], [900, 'none']]);
    assert.deepEqual(t.map(([, d]) => d), [true, true, true, false]);
  });

  await test('dim: deadline() says when to look again', () => {
    const d = new DimTimeline();
    d.update('thinking', 0);
    assert.equal(d.deadline(), THINKING_DIM_MS);
    d.update('assistant', 1200);
    assert.equal(d.deadline(), null);
    d.update('none', 2000);
    assert.equal(d.deadline(), 2000 + QUIET_BRIGHT_MS);
  });

  await test('dim (review): after an AI line the document is bright 1.5 s later on its own; "Show email" / a tap lifts it at once; a short email read in place is never dimmed', () => {
    const t = new DimTimeline();
    t.update('assistant', 0);
    assert.equal(t.dimmed(10), true);
    t.update('none', 2000);
    assert.equal(t.dimmed(2000 + QUIET_BRIGHT_MS - 1), true, 'still the AI\'s moment');
    assert.equal(t.dimmed(2000 + QUIET_BRIGHT_MS), false, 'bright 1.5 s after the last audible line');
    assert.equal(t.deadline() === null || t.deadline() <= 2000 + QUIET_BRIGHT_MS, true, 'one timer, due then');
    const u = new DimTimeline();
    u.update('assistant', 0);
    u.update('none', 1000);
    u.lift(1200);
    assert.equal(u.dimmed(1201), false, 'the user brought the document forward');
    const b = new DimTimeline();
    b.update('document', 0);
    assert.equal(b.dimmed(5), false, 'a read in place is the document itself');
  });
}
