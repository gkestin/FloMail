/**
 * C3 pure pieces of the focus screen: attention (VOICE-UX §10), the choreographer (displayed card ≠
 * app focus, §2/§7), the action bar's slots (≤ 1 emphasized, §5), swap directions (L11).
 */
export async function run({ test, load, assert }) {
  const { AttentionTracker, ATTENTION_WINDOW_MS, OVERRIDE_IDLE_MS, INTERACTION_EVENTS } = await load('src/lib/voice/attention.ts');
  const { Choreographer, ACK_SWAP_FALLBACK_MS } = await load('src/lib/voice/choreographer.ts');
  const { actionsFor } = await load('src/components/voice/focus/model.ts');
  const vm = await load('src/lib/agent/view-model.ts');

  await test('attention: Brief only while visible with an interaction in the last 30 s; switches only at item boundaries', () => {
    let now = 0;
    const a = new AttentionTracker({ now: () => now, openedByTap: true });
    assert.equal(a.mode, 'screen', 'opened by a tap: Brief');
    now = ATTENTION_WINDOW_MS + 1;
    assert.equal(a.live(), 'eyes-free');
    assert.equal(a.mode, 'screen', 'no switch mid-item');
    assert.equal(a.boundary(), 'eyes-free', 'switches at the item boundary');
    a.interaction();
    assert.equal(a.mode, 'eyes-free');
    assert.equal(a.boundary(), 'screen');
    a.setVisible(false);
    assert.equal(a.mode, 'eyes-free', 'hidden is never looking');
    const b = new AttentionTracker({ now: () => 0, openedByTap: false });
    assert.equal(b.mode, 'eyes-free', 'not opened by a tap: Full');
  });

  await test('M6: attention counts touch, wheel, key and pointer-down — never scroll events (follow-scroll and the swap reset are the app\'s own)', () => {
    assert.deepEqual([...INTERACTION_EVENTS].sort(), ['keydown', 'pointerdown', 'touchstart', 'wheel']);
    assert.ok(!INTERACTION_EVENTS.includes('scroll'));
    // a shorter window (dev harness) is honoured
    let now = 0;
    const a = new AttentionTracker({ now: () => now, openedByTap: true, windowMs: 2000 });
    now = 2001;
    assert.equal(a.live(), 'eyes-free');
  });

  await test('attention: a manual override applies at once and lasts until hidden or 2 min without interaction', () => {
    let now = 0;
    const a = new AttentionTracker({ now: () => now, openedByTap: true });
    a.setOverride('eyes-free');
    assert.equal(a.mode, 'eyes-free');
    assert.equal(a.manual, true);
    now = 60_000;
    assert.equal(a.boundary(), 'eyes-free', 'the override holds over the auto rule');
    now = 60_000 + OVERRIDE_IDLE_MS + 1;
    assert.equal(a.manual, false);
    a.setOverride('screen');
    a.setVisible(false);
    assert.equal(a.manual, false);
  });

  function rig() {
    const swaps = [];
    const timers = [];
    const c = new Choreographer({ setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return () => { t.live = false; }; }, onSwap: (s) => swaps.push(s) });
    const fire = () => timers.filter((t) => t.live).forEach((t) => { t.live = false; t.fn(); });
    return { c, swaps, timers, fire };
  }

  await test('choreographer: after an ack the card changes when the ack is HEARD, not when focus moves', () => {
    const { c, swaps } = rig();
    c.target('A', 'fade');
    c.ack();
    c.target('B', 'up');
    assert.equal(c.displayed, 'A', 'still A until the ack is heard');
    c.boundary({ type: 'start', key: 'x', kind: 'intro', cut: false });
    assert.equal(c.displayed, 'A');
    c.boundary({ type: 'cue', key: 'ack', kind: 'ack', cut: false });
    assert.deepEqual(swaps.map((s) => [s.from, s.to, s.direction, s.cause]), [[undefined, 'A', 'fade', 'immediate'], ['A', 'B', 'up', 'ack']]);
  });

  await test('choreographer: no ack (skip, tap) → at once; an ack heard before the focus event → at once; a silent ack → fallback', () => {
    const r = rig();
    r.c.target('A', 'fade');
    r.c.target('B', 'left');
    assert.equal(r.c.displayed, 'B');
    r.c.ack();
    r.c.boundary({ type: 'cue', key: 'ack', kind: 'ack', cut: true });
    r.c.target('C', 'up');
    assert.equal(r.c.displayed, 'C', 'the ack was already heard (or cut)');
    r.c.ack();
    r.c.target('D', 'up');
    assert.equal(r.c.displayed, 'C');
    assert.equal(r.timers.at(-1).ms, ACK_SWAP_FALLBACK_MS);
    r.fire();
    assert.equal(r.c.displayed, 'D');
    assert.equal(r.swaps.at(-1).cause, 'fallback');
  });

  await test('choreographer: rapid input completes what is waiting (L3); a tap is immediate even while an ack waits', () => {
    const r = rig();
    r.c.target('A', 'fade');
    r.c.ack();
    r.c.target('B', 'up');
    r.c.flush();
    assert.equal(r.c.displayed, 'B');
    r.c.ack();
    r.c.target('C', 'up');
    r.c.target('X', 'fade', { immediate: true });
    assert.equal(r.c.displayed, 'X');
    r.c.boundary({ type: 'cue', key: 'ack', kind: 'ack', cut: false });
    assert.equal(r.c.displayed, 'X', 'the stale pending change was dropped');
  });

  await test('action bar: fixed slots, at most one emphasized; none while reading or sending; inbox Start', () => {
    const ctxs = [
      { kind: 'email', category: 'noise', hasUnsubscribe: true },
      { kind: 'email', category: 'needs_you' },
      { kind: 'email', category: 'fyi' },
      { kind: 'email' },
      { kind: 'email', inInbox: false },
      { kind: 'email', draft: true },
      { kind: 'email', sending: true },
      { kind: 'email', reading: true },
      { kind: 'inbox' },
    ];
    const primaries = ctxs.map((c) => actionsFor(c).primary);
    assert.deepEqual(primaries, ['archive', 'reply', 'archive', 'archive', 'move_to_inbox', 'send', null, null, 'start']);
    assert.deepEqual(actionsFor({ kind: 'email', category: 'noise', hasUnsubscribe: true }).secondary, ['unsubscribe', 'snooze']);
    assert.deepEqual(actionsFor({ kind: 'email', category: 'needs_you', reading: true }).secondary, ['reply', 'archive', 'snooze'], 'same buttons in the same places, no emphasis');
    for (const c of ctxs) {
      const set = actionsFor(c);
      assert.ok(set.secondary.length <= 3);
      assert.ok(!set.secondary.includes(set.primary));
    }
  });

  await test('hints (§13): each at most 3 times across sessions, once per session; storage that throws is survived', async () => {
    const { HintBook, HINT_MAX_SHOWS } = await load('src/components/voice/focus/hints.ts');
    const store = new Map();
    const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    let shows = 0;
    for (let session = 0; session < 5; session++) {
      const book = new HintBook(storage);
      if (book.take('undo')) shows += 1;
      assert.equal(book.take('undo'), false, 'once per session');
    }
    assert.equal(shows, HINT_MAX_SHOWS);
    const broken = new HintBook({ getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    assert.equal(broken.take('read'), true);
    assert.equal(new HintBook(null).take('snooze'), true);
  });

  await test('swap direction (L11): done leaves up, skip left, previous right, undo reverses, a tap fades', async () => {
    const { swapDirection } = await load('src/lib/voice/choreographer.ts');
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'focus', focus: { folder: 'inbox', queue: ['a', 'b', 'c'], index: 0, queueSource: 'voice', threadId: 'a' } });
    assert.equal(swapDirection('a', 'b', s), 'left');
    assert.equal(swapDirection('b', 'a', s), 'right');
    s = vm.applyUIEvent(s, { type: 'action', action: 'archive', threadIds: ['a'], label: 'Archived' });
    assert.equal(swapDirection('a', 'b', s), 'up');
    assert.equal(swapDirection(undefined, 'b', s), 'fade');
    s = vm.applyUIEvent(s, { type: 'undone', label: 'Archived', threadIds: ['a'], refocused: true });
    assert.equal(swapDirection('b', 'a', s), 'undo');
  });
}
