/**
 * The tools layer, client side (docs/VOICE-TOOLS.md §13–14): tool runs by callId, failures from
 * `what`, read-only runs not waited for, late finishes ignored, the client-side spoken status (T6),
 * Done-list traces (T8), "never mind"; offers and pending items; results, web, pages.
 */
export async function run({ test, load, assert, root }) {
  await runC1({ test, load, assert });
  await runFixtures({ test, load, assert, root });
  await runReview({ test, load, assert, root });
}

async function runC1({ test, load, assert }) {
  const vm = await load('src/lib/agent/view-model.ts');
  const { TurnRunner } = await load('src/lib/voice/turn-runner.ts');
  const { StatusFiller, FILLER_FIRST_MS, FILLER_SECOND_MS, STILL_LOOKING } = await load('src/lib/voice/status-filler.ts');
  const { isDismissal } = await load('src/lib/voice/barge.ts');

  const voice = () => vm.initialAgentView('voice');
  const apply = (s, ...events) => events.reduce((st, e) => vm.applyUIEvent(st, e), s);
  const header = (threadId, name, extra = {}) => ({ threadId, from: { name, email: `${name.toLowerCase().split(' ')[0]}@x.edu` }, subject: 'S', date: 0, snippet: '', messageCount: 1, unread: false, starred: false, hasAttachments: false, latestMessageId: 'm', inInbox: true, ...extra });
  const tools = (s) => s.transcript.filter((it) => it.kind === 'tool');

  // ── C1: tool events by callId ─────────────────────────────────────────────
  await test('C1: parallel runs are told apart by callId; tool_status refines the label; the status line follows the runs still out', () => {
    let s = voice();
    s = apply(
      s,
      { type: 'tool_started', name: 'search_mail', label: 'Searching mail…', callId: 'c1', readOnly: true, spokenLabel: 'One sec — searching your mail.' },
      { type: 'tool_started', name: 'web', label: 'Searching the web…', callId: 'c2', readOnly: true },
      { type: 'tool_status', callId: 'c1', label: 'Searching all mail for Maya · lab…' },
    );
    assert.deepEqual(tools(s).map((t) => [t.callId, t.label, t.status]), [['c1', 'Searching all mail for Maya · lab…', 'running'], ['c2', 'Searching the web…', 'running']]);
    assert.equal(s.status, 'Searching the web…', 'the newest run is the status');
    s = apply(s, { type: 'tool_finished', name: 'web', label: 'Searching the web…', ok: true, callId: 'c2' });
    assert.equal(s.status, 'Searching all mail for Maya · lab…', 'back to the run still out');
    assert.equal(tools(s)[0].status, 'running', 'the other run of the same name is not closed by name');
    s = apply(s, { type: 'tool_finished', name: 'search_mail', label: 'Searching mail…', ok: true, callId: 'c1', trace: 'Searched all mail: from Maya Chen, about “lab” → 3 results' });
    assert.equal(s.status, null);
    assert.deepEqual(tools(s).map((t) => t.status), ['done', 'done']);
    assert.equal(tools(s)[0].trace, 'Searched all mail: from Maya Chen, about “lab” → 3 results');
    // a repeated start of the same run only refreshes it
    s = apply(s, { type: 'tool_started', name: 'navigate', label: 'Opening…', callId: 'c3' }, { type: 'tool_started', name: 'navigate', label: 'Opening r2…', callId: 'c3' });
    assert.equal(tools(s).length, 3);
    assert.equal(tools(s)[2].label, 'Opening r2…');
  });

  await test('C1: T8 — every run with a trace lands in the Done list (between the handled emails), failures muted', () => {
    let s = voice();
    s = apply(
      s,
      { type: 'tool_started', name: 'search_mail', label: 'Searching mail…', callId: 'c1', readOnly: true },
      { type: 'tool_finished', name: 'search_mail', label: 'Searching mail…', ok: true, callId: 'c1', trace: 'Searched all mail: from Maya Chen → 3 results' },
      { type: 'tool_started', name: 'mail_act', action: 'label', label: 'Filing…', callId: 'c2', threadId: 't1' },
      { type: 'tool_finished', name: 'mail_act', action: 'label', label: 'Filing…', ok: false, callId: 'c2', threadId: 't1', what: "label Maya's email", trace: 'Tried to label Maya’s email Physics 101' },
    );
    assert.deepEqual(s.voice.traces.map((t) => [t.text, t.ok]), [['Searched all mail: from Maya Chen → 3 results', true], ['Tried to label Maya’s email Physics 101', false]]);
  });

  await test('C1: failures come from tool_finished.what ("Couldn\'t label Maya\'s email"); an ok run of the same tool + email ends it; other emails stay', () => {
    let s = voice();
    s = apply(s, { type: 'item', header: header('t1', 'Maya Chen') }, { type: 'item', header: header('t2', 'Parth Nikumbh') });
    s = apply(
      s,
      { type: 'tool_started', name: 'mail_act', action: 'archive', label: 'Archiving…', callId: 'a1', threadId: 't1' },
      { type: 'tool_finished', name: 'mail_act', action: 'archive', label: 'Archiving…', ok: false, callId: 'a1', threadId: 't1', what: "archive Maya's email", retry: { kind: 'archive', threadId: 't1', retry: true } },
      { type: 'tool_started', name: 'mail_act', action: 'archive', label: 'Archiving…', callId: 'a2', threadId: 't2' },
      { type: 'tool_finished', name: 'mail_act', action: 'archive', label: 'Archiving…', ok: false, callId: 'a2', threadId: 't2', what: "archive Parth's email" },
    );
    assert.deepEqual(s.voice.failures.map((f) => [f.what, f.who ?? null, f.threadId]), [["Couldn't archive Maya's email", null, 't1'], ["Couldn't archive Parth's email", null, 't2']]);
    // a failed search without `what` is not an outcome-slot failure (the turn says so)
    s = apply(s, { type: 'tool_started', name: 'search_mail', label: 'Searching…', callId: 's1', readOnly: true }, { type: 'tool_finished', name: 'search_mail', label: 'Searching…', ok: false, callId: 's1' });
    assert.equal(s.voice.failures.length, 2);
    // the retry worked: same tool (mail_act:archive), same email
    s = apply(s, { type: 'tool_started', name: 'mail_act', action: 'archive', label: 'Archiving…', callId: 'a3', threadId: 't1' }, { type: 'tool_finished', name: 'mail_act', action: 'archive', label: 'Archiving…', ok: true, callId: 'a3', threadId: 't1' });
    assert.deepEqual(s.voice.failures.map((f) => f.threadId), ['t2']);
    // another tool's success on t2 does not end its archive failure
    s = apply(s, { type: 'tool_started', name: 'mail_act', action: 'star', label: 'Starring…', callId: 'a4', threadId: 't2' }, { type: 'tool_finished', name: 'mail_act', action: 'star', label: 'Starring…', ok: true, callId: 'a4', threadId: 't2' });
    assert.equal(s.voice.failures.length, 1);
  });

  await test('C1: §14.11 — after an abort the client ignores a late tool_finished (no failure, no trace, no receipt); a skipped call is not a failure', () => {
    let s = voice();
    s = apply(s, { type: 'tool_started', name: 'search_mail', label: 'Searching mail…', callId: 'c1', readOnly: true });
    s = vm.settleInterruptedTurn(s);
    assert.equal(tools(s)[0].status, 'cancelled');
    const late = apply(s, { type: 'tool_finished', name: 'search_mail', label: 'Searching mail…', ok: false, callId: 'c1', what: 'search your mail', trace: 'Searched all mail → 0 results' });
    assert.equal(late, s, 'ignored whole');
    s = apply(s, { type: 'tool_started', name: 'mail_act', action: 'archive', label: 'Archiving…', callId: 'c2', threadId: 't1' }, { type: 'tool_finished', name: 'mail_act', action: 'archive', label: 'Archiving…', ok: false, callId: 'c2', skipped: true });
    assert.equal(tools(s)[1].status, 'cancelled');
    assert.equal(tools(s)[1].skipped, true);
    assert.equal(s.voice.failures.length, 0);
    assert.equal(s.voice.turn.failed, false);
  });

  // ── C1: the runner does not wait for read-only runs ───────────────────────
  function runner(script) {
    const applied = [];
    const ends = [];
    const r = new TurnRunner({
      streamTurn: async function* (_request, signal) {
        for (const step of script) {
          await new Promise((resolve) => setTimeout(resolve, step.delayMs ?? 1));
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          yield step.event;
        }
      },
      apply: (event, info) => applied.push(`${event.type}${event.callId ? `:${event.callId}` : ''}${info.muted ? ':muted' : ''}`),
      onStart: () => undefined,
      onEnd: (_turn, outcome) => ends.push(outcome),
    });
    return { r, applied, ends };
  }

  await test('C1: interrupted while only read-only runs are out → aborted at once (not drained); their late finish never lands', async () => {
    const { r, applied, ends } = runner([
      { event: { type: 'tool_started', name: 'search_mail', label: 'Searching…', callId: 's1', readOnly: true } },
      { delayMs: 60, event: { type: 'tool_finished', name: 'search_mail', label: 'Searching…', ok: true, callId: 's1' } },
      { event: { type: 'turn_done' } },
    ]);
    r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'Find Maya.' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    r.interrupt();
    assert.equal(r.busy, false, 'no drain for a read-only run');
    assert.deepEqual(ends, ['aborted']);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.deepEqual(applied, ['tool_started:s1']);
  });

  await test('C1: a change still drains (its receipt lands) even with a read-only run beside it; a finish for a run never started is dropped', async () => {
    const { r, applied, ends } = runner([
      { event: { type: 'tool_started', name: 'search_mail', label: 'Searching…', callId: 's1', readOnly: true } },
      { event: { type: 'tool_started', name: 'mail_act', label: 'Archiving…', callId: 'a1' } },
      { delayMs: 20, event: { type: 'tool_finished', name: 'nope', label: 'x', ok: true, callId: 'zz' } },
      { event: { type: 'action', action: 'archive', threadIds: ['t1'], label: 'Archived' } },
      { event: { type: 'tool_finished', name: 'mail_act', label: 'Archiving…', ok: true, callId: 'a1' } },
      { event: { type: 'tool_finished', name: 'search_mail', label: 'Searching…', ok: true, callId: 's1' } },
      { event: { type: 'turn_done' } },
    ]);
    r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 8));
    r.interrupt();
    assert.equal(r.busy, true, 'draining for the archive');
    await r.whenIdle(1000);
    assert.deepEqual(applied, ['tool_started:s1', 'tool_started:a1', 'action:muted', 'tool_finished:a1:muted']);
    assert.deepEqual(ends, ['aborted']);
  });

  // ── C1: the client-side spoken status (T6, §13.15) ────────────────────────
  function filler({ speak = true } = {}) {
    const clock = { t: 0 };
    const timers = [];
    const said = [];
    const gate = { ok: speak };
    const f = new StatusFiller({
      now: () => clock.t,
      setTimer: (fn, ms) => {
        const timer = { at: clock.t + ms, fn, live: true };
        timers.push(timer);
        return () => (timer.live = false);
      },
      canSpeak: () => gate.ok,
      say: (text) => said.push([clock.t, text]),
    });
    const advance = (to) => {
      clock.t = to;
      for (const timer of timers) if (timer.live && timer.at <= to) {
        timer.live = false;
        timer.fn();
      }
    };
    return { f, clock, said, gate, advance };
  }

  await test('T6: Full — the spokenLabel at 3 s after the end of the turn, "Still looking." at 7 s; counted from the end of speech', () => {
    const x = filler();
    x.clock.t = 400; // the tool started 400 ms after the user stopped talking
    x.f.start('c1', 'One sec — searching the web.', 0);
    x.advance(2999);
    assert.deepEqual(x.said, []);
    x.advance(FILLER_FIRST_MS);
    x.advance(FILLER_SECOND_MS);
    assert.deepEqual(x.said, [[3000, 'One sec — searching the web.'], [7000, STILL_LOOKING]]);
  });

  await test('T6: dropped when the result arrives first; not said over other speech (said at 7 s instead); Brief / audible = canSpeak false', () => {
    const a = filler();
    a.f.start('c1', 'One sec — searching your mail.', 0);
    a.advance(2500);
    a.f.finish('c1');
    a.advance(8000);
    assert.deepEqual(a.said, [], 'the result came first');
    const b = filler();
    b.f.start('c1', 'One sec — searching your mail.', 0);
    b.gate.ok = false; // something is playing at 3 s
    b.advance(3000);
    b.gate.ok = true;
    b.advance(7000);
    assert.deepEqual(b.said, [[7000, 'One sec — searching your mail.']], 'the label, never "Still looking." first');
    const c = filler({ speak: false });
    c.f.start('c1', 'One sec.', 0);
    c.advance(9000);
    assert.deepEqual(c.said, []);
    const d = filler();
    d.f.start('c1', undefined, 0);
    d.advance(9000);
    assert.deepEqual(d.said, [], 'no spokenLabel, nothing to say');
    // two runs: one finishing leaves the other's filler armed; reset (turn over) drops everything
    const e = filler();
    e.f.start('c1', 'One sec — searching your mail.', 0);
    e.f.start('c2', 'One sec — searching the web.', 0);
    e.f.finish('c1');
    e.advance(3000);
    assert.deepEqual(e.said, [[3000, 'One sec — searching the web.']]);
    e.f.reset();
    e.advance(8000);
    assert.equal(e.said.length, 1);
  });

  await test('§14.1: with a reminder riding on the pending send, a plain "undo" goes to the server (reminder first); "stop" / "cancel" still stop the send at once', async () => {
    const { SendGuard } = await load('src/lib/voice/send-guard.ts');
    let undos = 0;
    const g = new SendGuard({ pending: () => true, reminder: () => true, undo: async () => void (undos += 1) });
    assert.equal(g.heard('Undo'), false);
    assert.equal(g.finish('Undo.', true), true, 'the brain gets "Undo." (the server removes the reminder)');
    assert.equal(undos, 0);
    assert.equal(g.heard('Stop'), true);
    assert.equal(g.finish('Stop.', true), false);
    assert.equal(undos, 1);
    const plain = new SendGuard({ pending: () => true, undo: async () => void (undos += 1) });
    assert.equal(plain.heard('Undo'), true, 'no reminder: "undo" stops the send as before');
  });

  await test('§13.14: "never mind" / "forget it" are control words — only as the whole utterance', () => {
    for (const t of ['Never mind.', 'nevermind', 'Oh, never mind.', 'Forget it.', 'forget about it', 'Okay, forget it then.', 'Never mind, thanks.']) assert.equal(isDismissal(t), true, t);
    for (const t of ['Never mind the dean, archive it.', 'Forget it — reply instead.', "Don't forget it.", 'Mind the gap.', 'never']) assert.equal(isDismissal(t), false, t);
  });
}

// ── C2–C6: the tools fixtures (scripts/voice/fixtures/contract/tools) replayed through the reducer ──
export async function runFixtures({ test, load, assert, root }) {
  const vm = await load('src/lib/agent/view-model.ts');
  const { completeToolsFixture, loadToolsFixture } = await import(`${root}/scripts/voice/e2e-tools.mjs`);
  const dir = `${root}/scripts/voice/fixtures/contract`;
  /** Replays a tools fixture; `after[i]` checks the state after turn i (commits are applied after the last turn). */
  function replay(name, after = {}) {
    const fx = loadToolsFixture(dir, name);
    const { turns, commits } = completeToolsFixture(fx);
    let state = vm.initialAgentView('voice');
    const states = [];
    turns.forEach((turn, i) => {
      const req = turn.request;
      if (req.text) state = vm.commitLiveUser(state, req.text, req.voice?.displayedThreadId);
      for (const event of turn.events) state = vm.applyUIEvent(state, event);
      states.push(state);
      after[i]?.(state);
    });
    for (const c of commits) for (const event of c.events) state = vm.applyUIEvent(state, event);
    return { state, states };
  }

  await test('C3: search → the results card is the focus card; its trace is in the Done list; it is the most recent list', () => {
    replay('tools-search-card', {
      1: (s) => {
        const id = Object.keys(s.voice.results)[0];
        assert.equal(s.voice.focusCard, `results:${id}`);
        assert.equal(s.voice.focusThreadId, null);
        assert.deepEqual(s.voice.lastList, { kind: 'mail', id });
        assert.equal(s.voice.results[id].rows.length, 3);
        assert.deepEqual(s.voice.results[id].rows.map((r) => r.badges[0]), ['inbox', 'archived', 'archived']);
        assert.deepEqual(s.voice.traces.map((t) => t.text), ['Searched all mail: from Maya Chen, about “lab” → 3 results']);
        assert.ok(!s.voice.lane.some((x) => x.kind === 'sources'), 'the focus moved: no hit chips under an answer');
      },
    });
  });

  await test('C3: back via the focus stack — result → results card → the email left; results_closed marks the set', () => {
    replay('tools-back-stack', {
      2: (s) => {
        assert.equal(s.voice.focusCard, 'fx-maya-rubric');
        assert.equal(s.focus.queueSource, 'results');
        assert.equal(s.focus.stack.length, 2);
      },
      3: (s) => assert.match(s.voice.focusCard, /^results:/),
      4: (s) => {
        assert.equal(s.voice.focusCard, 'fx-parth');
        assert.equal(Object.values(s.voice.results)[0].closed, true);
      },
    });
  });

  await test('C3: queue mode and catch-up — the results are walked one email at a time; past the end the triage queue is back', () => {
    replay('tools-search-queue', {
      1: (s) => assert.deepEqual([s.voice.focusCard, s.focus.index, s.focus.queue.length], ['fx-reg-1', 0, 5]),
      2: (s) => assert.equal(s.voice.focusCard, 'fx-reg-2'),
      3: (s) => assert.match(s.voice.focusCard, /^results:/),
    });
    replay('tools-catch-up', {
      1: (s) => {
        const set = Object.values(s.voice.results)[0];
        assert.equal(set.kind, 'catch_up');
        assert.equal(s.voice.focusCard, 'fx-dana');
      },
      3: (s) => {
        assert.equal(s.voice.focusCard, 'fx-parth');
        assert.equal(s.focus.queueSource, 'voice');
      },
    });
  });

  const aiOf = (s, key) => s.transcript.find((t) => t.id === key)?.text;

  await test('C4/C5 (v2): an unrelated web answer is an AI turn "AI · web" under its own divider (no answer sheet); opening a source is the page document; Read is a page plan', () => {
    replay('tools-web-page', {
      1: (s) => {
        const line = s.voice.lane.filter((x) => x.kind === 'assistant').at(-1);
        assert.deepEqual([line.label, line.role, line.webId, aiOf(s, line.key)], ['AI · web', 'answer', s.voice.lastList.id, 'Tomorrow in Boston: rain until mid-afternoon and a high near 41.']);
        assert.equal(line.subject, `web:${line.webId}`, 'filed under the web question, not "about this email"');
        const before = s.voice.lane[s.voice.lane.indexOf(line) - 1];
        assert.equal(before.kind, 'user', 'your words moved under the web divider with it');
        assert.equal(s.voice.web[line.webId].results.length, 3);
        assert.deepEqual(s.voice.lastList?.kind, 'web');
        assert.equal(s.voice.routes[line.key], 'answer');
      },
      2: (s) => {
        assert.equal(s.voice.focusCard, 'page:w2');
        assert.equal(s.voice.focusThreadId, null);
        assert.deepEqual(s.voice.pages.w2.plan.messages[0].blocks.map((b) => b.kind), ['heading', 'paragraph', 'heading', 'list_item', 'list_item', 'paragraph']);
      },
      3: (s) => assert.equal(s.voice.cards['page:w2'].reading.plan.source, 'page'),
    });
  });

  await test('C4 (v2): a web answer ABOUT the email is an "AI · web" line in its conversation; an unrelated one while reading is "AI · web" in its own group', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'focus', focus: { folder: 'inbox', threadId: 't1', queue: ['t1'], index: 0, queueSource: 'voice', handled: [] } });
    s = vm.commitLiveUser(s, 'Is Jefferson 256 still the lab room?', 't1');
    s = vm.applyUIEvent(s, { type: 'web_results', id: 'web-a', query: 'Jefferson 256 physics lab', aboutThreadId: 't1', results: [{ ref: 'w1', title: 'Spring schedule', host: 'physics.harvard.edu', url: 'https://physics.harvard.edu/x', date: '2026-10-02' }] });
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Yes — the spring schedule still lists it.', final: true, threadId: 't1', webId: 'web-a' });
    let line = s.voice.lane.filter((x) => x.kind === 'assistant').at(-1);
    assert.deepEqual([line.label, line.webId, line.subject, aiOf(s, line.key)], ['AI · web', 'web-a', 'email:t1', 'Yes — the spring schedule still lists it.']);
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    s = vm.commitLiveUser(s, 'Will it rain tomorrow?', 't1');
    s = vm.applyUIEvent(s, { type: 'web_results', id: 'web-b', query: 'rain tomorrow', aboutThreadId: null, results: [] });
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Probably not', final: false, threadId: null, webId: 'web-b' });
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Probably not — a 10% chance.', final: true, threadId: null, webId: 'web-b' });
    line = s.voice.lane.filter((x) => x.kind === 'assistant').at(-1);
    assert.deepEqual([line.label, line.subject, aiOf(s, line.key)], ['AI · web', 'web:web-b', 'Probably not — a 10% chance.'], 'its words keep arriving in the same line');
  });

  await test('C4 (v2): a search during a read (the focus did not move) leaves ≤ 3 hit chips under the reply in the lane', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'focus', focus: { folder: 'inbox', threadId: 't1', queue: ['t1'], index: 0, queueSource: 'voice', handled: [] } });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    s = vm.commitLiveUser(s, 'Find Maya’s lab emails.', 't1');
    const rows = ['a', 'b', 'c', 'd'].map((x, i) => ({ ref: `r${i + 1}`, threadId: `m-${x}`, messageId: `m-${x}-1`, from: { name: 'Maya Chen', email: 'maya@x.edu' }, date: 0, subject: `Lab ${x}`, label: `Lab ${x}`, snippet: '', messageCount: 1, unread: false, hasAttachments: false, badges: ['inbox'] }));
    s = vm.applyUIEvent(s, { type: 'results', results: { id: 'res-x', kind: 'search', filterLine: 'Maya Chen · “lab” · all mail · 9', query: {}, rows, total: 9, hasMore: true, confident: false, mode: 'card', at: 0 } });
    s = vm.applyUIEvent(s, { type: 'speak', kind: 'canned', text: 'Nine from Maya: Tuesday, Lab a; …' });
    s = vm.applyUIEvent(s, { type: 'turn_done' });
    const src = s.voice.lane.filter((x) => x.kind === 'sources').at(-1);
    assert.deepEqual(src.mail.map((m) => [m.ref, m.resultsId]), [['r1', 'res-x'], ['r2', 'res-x'], ['r3', 'res-x']]);
    assert.equal(s.voice.focusCard, 't1');
  });

  await test('C2: unsubscribe — the card leaves at once, the pending row is pinned with the offer riding on it ("Also archive 2"), not the action bar; "yes" withdraws it', () => {
    replay('tools-offer-accept', {
      1: (s) => {
        assert.equal(s.voice.pending.length, 1);
        const p = s.voice.pending[0];
        assert.equal(p.alsoArchive, 2);
        assert.equal(p.offerId, s.voice.offer.id);
        assert.equal(vm.offerPrimary(s, Date.now()), null, 'the offer rides on the pending row');
        const slot = vm.outcomeSlot(s, Date.now());
        assert.deepEqual([slot.type, slot.offer?.label], ['pending', 'Also archive 2 from Klarna']);
        assert.equal(s.voice.cards['fx-klarna'].handled.action, 'unsubscribe');
        assert.deepEqual(s.voice.done.map((d) => [d.threadId, d.what]), [['fx-klarna', 'Unsubscribing']]);
        assert.equal(s.voice.focusCard, 'fx-maya');
      },
      2: (s) => {
        assert.equal(s.voice.offer, null);
        assert.equal(s.voice.receipt.what, 'Archived 2 from Klarna');
      },
    });
  });

  await test('C2: an offer on its own is the action bar primary until withdrawn or a minute old; "No thanks" drops it', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'offer', offer: { id: 'of-1', label: 'Archive 3 from Klarna', cardAction: { kind: 'accept_offer', ref: 'of-1' } } });
    assert.equal(vm.offerPrimary(s, Date.now())?.label, 'Archive 3 from Klarna');
    assert.equal(vm.offerPrimary(s, Date.now() + vm.OFFER_MS + 1), null);
    assert.equal(vm.declineOffer(s).voice.offer, null);
    assert.equal(vm.applyUIEvent(s, { type: 'offer', offer: null }).voice.offer, null);
  });

  await test('C2: the pending unsubscribe commits silently (row gone, Done "Unsubscribed", no receipt); undo stops it ("Unsubscribe stopped") and names the order', () => {
    const { state } = replay('tools-unsubscribe-commit');
    assert.equal(state.voice.pending.length, 0);
    assert.deepEqual(state.voice.done.map((d) => d.what), ['Unsubscribed']);
    assert.equal(state.voice.receipt, null, 'the commit says and shows nothing');
    replay('tools-unsubscribe-archive-undo', {
      2: (s) => assert.equal(vm.outcomeSlot(s, Date.now()).type, 'pending', 'pinned over the archive receipt'),
      3: (s) => {
        assert.equal(s.voice.pending.length, 0);
        assert.deepEqual([s.voice.receipt.what, s.voice.receipt.who], ['Unsubscribe stopped', 'Klarna']);
        assert.equal(s.voice.done.find((d) => d.threadId === 'fx-klarna').undone, true);
        assert.equal(s.voice.done.find((d) => d.threadId === 'fx-maya').undone, false);
      },
      4: (s) => assert.equal(s.voice.done.find((d) => d.threadId === 'fx-maya').undone, true),
    });
    replay('tools-unsubscribe-cancel', { 1: (s) => assert.equal(s.voice.focusCard, 'fx-maya'), 2: (s) => assert.equal(s.voice.focusCard, 'fx-klarna') });
  });

  await test('C6: a reminder on a pending send rides on its row; undo takes the reminder off first; label and follow-up receipts', () => {
    replay('tools-send-remind-undo', {
      3: (s) => {
        const slot = vm.outcomeSlot(s, Date.now());
        assert.equal(slot.type, 'sending');
        assert.equal(slot.pending.followUp.label, 'Reminder Monday 11 AM if no reply');
      },
      4: (s) => assert.equal(vm.outcomeSlot(s, Date.now()).pending.followUp, undefined),
    });
    replay('tools-label', {
      1: (s) => {
        assert.deepEqual([s.voice.receipt.what, s.voice.receipt.action], ['Filed under Physics 101', 'label']);
        assert.equal(s.voice.cards['fx-maya'].handled, undefined, 'the card stays');
      },
    });
    replay('tools-follow-up', {
      1: (s) => assert.equal(s.voice.receipt.what, 'Reminder Mon 11 AM if no reply'),
      2: (s) => {
        assert.equal(s.voice.receipt.what, 'Reminder removed');
        assert.equal(s.voice.cards['fx-sent'].header.inInbox, true, 'undoing a reminder moves nothing');
      },
    });
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'notice', text: 'Saved: Maya is a VIP' });
    assert.deepEqual([s.voice.receipt.kind, s.voice.receipt.what, s.voice.receipt.who], ['preference', 'Saved', 'Maya is a VIP']);
  });

  await test('C1: a read-only run aborted on the server (no tool_finished) is closed by turn_done — nothing failed, nothing traced', () => {
    replay('tools-cancelled-read-only', {
      1: (s) => {
        const tool = s.transcript.filter((it) => it.kind === 'tool').at(-1);
        assert.equal(tool.status, 'cancelled');
        assert.equal(s.status, null);
        assert.equal(s.voice.failures.length, 0);
        assert.equal(s.voice.traces.length, 0);
      },
    });
  });
}

// ── review round: pending commits by id, newest pending first, no inferred failures, rows in the speech ──
export async function runReview({ test, load, assert, root }) {
  const vm = await load('src/lib/agent/view-model.ts');
  const { PendingCommitter, COMMIT_RETRY_MS, COMMIT_BUSY_MS } = await load('src/lib/voice/pending-commits.ts');
  const { completeToolsFixture, loadToolsFixture } = await import(`${root}/scripts/voice/e2e-tools.mjs`);

  function committer(answers) {
    const clock = { t: 0 };
    const timers = [];
    const calls = [];
    const answered = [];
    const c = new PendingCommitter({
      now: () => clock.t,
      setTimer: (fn, ms) => {
        const timer = { at: clock.t + ms, fn, live: true };
        timers.push(timer);
        return () => (timer.live = false);
      },
      commit: async (kind, id) => {
        calls.push([clock.t, id]);
        const a = answers[id]?.shift();
        if (a instanceof Error) throw a;
        return a ?? { status: 'done', events: [{ type: 'pending_committed', id, kind }] };
      },
      answer: (id, r) => answered.push([id, r.status]),
    });
    const advance = async (to) => {
      for (;;) {
        const next = timers.filter((x) => x.live && x.at <= to).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        clock.t = next.at;
        next.live = false;
        next.fn();
        await new Promise((r) => setImmediate(r));
      }
      clock.t = to;
    };
    return { c, clock, calls, answered, advance };
  }

  await test('M1: each pending item has its own timer and commits with its id at its own time; a row that goes takes its timer with it', async () => {
    const x = committer({});
    x.c.sync([{ id: 'a', kind: 'unsubscribe', commitAt: 10_000 }, { id: 'b', kind: 'unsubscribe', commitAt: 14_000 }]);
    await x.advance(10_000);
    assert.deepEqual(x.calls, [[10_000, 'a']]);
    x.c.sync([{ id: 'b', kind: 'unsubscribe', commitAt: 14_000 }]);
    await x.advance(13_999);
    assert.equal(x.calls.length, 1, 'b waits for its own commitAt (its undo window is whole)');
    await x.advance(14_000);
    assert.deepEqual(x.calls.map((c) => c[1]), ['a', 'b']);
    // undone before its time: no commit ever
    const y = committer({});
    y.c.sync([{ id: 'c', kind: 'unsubscribe', commitAt: 10_000 }]);
    y.c.sync([]);
    await y.advance(60_000);
    assert.deepEqual(y.calls, []);
  });

  await test('M1: a retry (network error, retrying, busy) re-arms THAT item only — it never commits the next one early', async () => {
    const x = committer({ a: [new Error('offline'), { status: 'retrying', events: [], commitAt: 40_000 }, { status: 'busy', events: [] }] });
    x.c.sync([{ id: 'a', kind: 'unsubscribe', commitAt: 10_000 }]);
    await x.advance(10_000);
    // the first try failed on the network; the row for a is undone, b arrives with its own window
    x.c.sync([{ id: 'b', kind: 'unsubscribe', commitAt: 30_000 }]);
    await x.advance(29_999);
    assert.deepEqual(x.calls, [[10_000, 'a']], 'a\'s retry died with its row; b is not committed early');
    await x.advance(30_000);
    assert.deepEqual(x.calls.map((c) => c[1]), ['a', 'b']);
    // retrying with the server's new time; then busy → look again a little later
    const y = committer({ a: [{ status: 'retrying', events: [], commitAt: 40_000 }, { status: 'busy', events: [] }] });
    y.c.sync([{ id: 'a', kind: 'unsubscribe', commitAt: 10_000 }]);
    await y.advance(10_000);
    await y.advance(39_999);
    assert.equal(y.calls.length, 1, 'waits for the server\'s new commitAt');
    await y.advance(40_000);
    assert.equal(y.calls.length, 2);
    await y.advance(40_000 + COMMIT_BUSY_MS);
    assert.deepEqual(y.calls.map((c) => c[0]), [10_000, 40_000, 40_000 + COMMIT_BUSY_MS]);
    assert.ok(COMMIT_RETRY_MS > COMMIT_BUSY_MS);
  });

  await test('M1: settlePending — "gone" drops the row and its Done-list Undo; a new commitAt moves both', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'pending_action', pending: { id: 'p1', kind: 'unsubscribe', threadId: 't1', label: 'Unsubscribing from Klarna', commitAt: 10_000 } });
    s = vm.applyUIEvent(s, { type: 'pending_action', pending: { id: 'p2', kind: 'unsubscribe', threadId: 't2', label: 'Unsubscribing from Shop', commitAt: 12_000 } });
    assert.equal(vm.outcomeSlot(s, Date.now()).pending.id, 'p2', 'the slot shows the newest; the Done list has both');
    assert.equal(s.voice.done.filter((d) => d.undo).length, 2);
    let t = vm.settlePending(s, 'p2', { commitAt: 50_000 });
    assert.equal(t.voice.pending.find((p) => p.id === 'p2').commitAt, 50_000);
    assert.equal(t.voice.done.find((d) => d.undo?.id === 'p2').undo.expiresAt, 50_000);
    t = vm.settlePending(t, 'p2', { gone: true });
    assert.deepEqual(t.voice.pending.map((p) => p.id), ['p1']);
    assert.equal(t.voice.done.find((d) => d.threadId === 't2').undo, undefined);
    assert.equal(vm.outcomeSlot(t, Date.now()).pending.id, 'p1');
  });

  await test('M2: the newest pending item comes first — a newer unsubscribe makes the send guard stand down; an older one does not', () => {
    const send = { type: 'send_pending', pending: { draftId: 'd1', to: ['p@x.edu'], subject: 'Re', commitAt: Date.now() + 30_000, createdAt: Date.now() } };
    const unsub = { type: 'pending_action', pending: { id: 'p1', kind: 'unsubscribe', threadId: 't1', label: 'Unsubscribing from Klarna', commitAt: Date.now() + 10_000 } };
    const sendThenUnsub = [send, unsub].reduce((st, e) => vm.applyUIEvent(st, e), vm.initialAgentView('voice'));
    assert.equal(vm.newerPending(sendThenUnsub)?.id, 'p1', 'the unsubscribe is newer: "undo" is the server\'s (it stops the unsubscribe and names it)');
    assert.equal(vm.outcomeSlot(sendThenUnsub, Date.now()).type, 'pending');
    // Server-clock order (the unsubscribe was created 3 s before the send), whatever the arrival order —
    // a resync can deliver pending_action after send_pending.
    const older = { ...unsub, pending: { ...unsub.pending, commitAt: send.pending.createdAt - 3_000 + 10_000 } };
    let unsubThenSend = [older, send].reduce((st, e) => vm.applyUIEvent(st, e), vm.initialAgentView('voice'));
    assert.equal(vm.newerPending(unsubThenSend), null, 'the send is newer: the guard keeps it');
    const resynced = [send, older].reduce((st, e) => vm.applyUIEvent(st, e), vm.initialAgentView('voice'));
    assert.equal(vm.newerPending(resynced), null, 'arrival order after a resync does not make the older unsubscribe "newest"');
    // every row counts, not just the last one; a retry moving commitAt keeps the item's creation time
    const newer = { type: 'pending_action', pending: { id: 'p2', kind: 'unsubscribe', threadId: 't2', label: 'Unsubscribing from Substack', commitAt: send.pending.createdAt + 2_000 + 10_000 } };
    let both = [newer, send, older].reduce((st, e) => vm.applyUIEvent(st, e), vm.initialAgentView('voice'));
    assert.equal(vm.newerPending(both)?.id, 'p2', 'the newest row by server time wins even when it is not last');
    both = vm.applyUIEvent(both, { ...newer, pending: { ...newer.pending, commitAt: newer.pending.commitAt + 60_000 } });
    assert.equal(both.voice.pending.find((p) => p.id === 'p2').createdAt, newer.pending.commitAt - 10_000);
    assert.equal(vm.outcomeSlot(unsubThenSend, Date.now()).type, 'sending');
    // a reminder added to the same send keeps its time
    const again = vm.applyUIEvent(unsubThenSend, { ...send, pending: { ...send.pending, followUp: { dueAt: 1, label: 'Reminder Mon' } } });
    assert.equal(again.voice.sendAt, unsubThenSend.voice.sendAt);
  });

  await test('gate refusal: a held run (ok false, no what, no retry) is not a failure — nothing inferred from the tool or its words', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'tool_started', name: 'archive_email', label: 'Archiving…', callId: 'g1', threadId: 't1' });
    s = vm.applyUIEvent(s, { type: 'tool_finished', name: 'archive_email', label: 'Archiving…', ok: false, callId: 'g1', threadId: 't1', summary: "Couldn't archive: the user did not ask for it" });
    assert.equal(s.voice.failures.length, 0);
    s = vm.applyUIEvent(s, { type: 'tool_started', name: 'mail_act', action: 'archive', label: 'Archiving…', callId: 'g2', threadId: 't1' });
    s = vm.applyUIEvent(s, { type: 'tool_finished', name: 'mail_act', action: 'archive', label: 'Archiving…', ok: false, callId: 'g2', threadId: 't1' });
    assert.equal(s.voice.failures.length, 0);
  });

  await test('C0.1: archive_rows — one batch receipt ("Archived 2"), undone as one; lines tied to rows carry {resultsId, row} for the T1 bar', () => {
    const fx = loadToolsFixture(`${root}/scripts/voice/fixtures/contract`, 'tools-catch-up-archive-fyi');
    const { turns } = completeToolsFixture(fx);
    let s = vm.initialAgentView('voice');
    const states = [];
    for (const t of turns) {
      if (t.request.text) s = vm.commitLiveUser(s, t.request.text);
      for (const e of t.events) s = vm.applyUIEvent(s, e);
      states.push(s);
    }
    assert.deepEqual(Object.values(states[1].voice.rowLines), [{ resultsId: 'res-zig1rl', row: 'r1' }], 'the intro of r1 names its row');
    assert.deepEqual([states[2].voice.receipt.what, states[2].voice.receipt.threadIds], ['Archived 2', ['fx-promo', 'fx-news']]);
    assert.ok(states[2].voice.receipt.undo, 'one undo');
    assert.equal(states[3].voice.receipt.kind, 'undone');
    assert.deepEqual(states[3].focus.handled, []);
  });
}
