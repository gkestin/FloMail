/**
 * Focus-screen scenarios for the tools layer (docs/VOICE-TOOLS.md §13–14, milestones C1–C6), run by
 * e2e-focus.mjs. Tools fixtures (`tools:`) are the server's partial contracts completed by e2e-tools.mjs;
 * `extraTurns` are this file's own turns in the same event shapes.
 */

const SEARCH_TURN = (text, extra = {}) => ({
  request: { text },
  events: [
    { type: 'tool_started', name: 'search_mail', label: 'Searching mail…', callId: 'toolu_slow', readOnly: true, spokenLabel: 'One sec — searching your mail.' },
    { type: 'tool_status', callId: 'toolu_slow', label: 'Searching all mail for Maya · lab…' },
    { type: 'tool_finished', name: 'search_mail', label: 'Searching all mail for Maya · lab…', ok: true, callId: 'toolu_slow', trace: 'Searched all mail: from Maya Chen, about “lab” → 0 results', __delayMs: extra.finishAfterMs ?? 8200 },
    { type: 'speak', kind: 'canned', text: 'Nothing from Maya about a lab.' },
    { type: 'turn_metrics', metrics: { path: 'model', totalMs: 0 } },
    { type: 'turn_done' },
  ],
});

export function toolsScenarios({ sleep, trace, waitTrace, turnsDone, shot, framesOk }) {
  const type = async (page, text) => {
    await page.keyboard.press('/');
    await page.fill('[data-testid="vf-input"]', text);
    await page.keyboard.press('Enter');
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  };
  const attr = (page, sel, name) => page.evaluate(([s, n]) => document.querySelector(s)?.getAttribute(n) ?? null, [sel, name]);
  const text = (page, sel) => page.evaluate((s) => document.querySelector(s)?.textContent ?? null, sel);
  const requests = (page) => page.evaluate(() => window.__requests.map((r) => r.request));
  const primaries = (page) => page.evaluate(() => [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent));

  return [
    // ── C1 ──────────────────────────────────────────────────────────────────
    {
      id: 'tools-slow-full',
      fixture: 'archive-intro-cached',
      attention: 'full',
      extraTurns: [SEARCH_TURN('Find the email from Maya about the lab.')],
      title: 'C1 · Full, a slow search: the status line has the label; at 3 s the spokenLabel is an AI status line in the lane (T9); "Still looking." at 7 s; the trace is in the Done list',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Find the email from Maya about the lab.', 1400);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'turn_request' && /maya/i.test(e.text || ''))`, 10_000);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'filler')`, 6000);
        await page.waitForSelector('[data-testid="vf-lane-ai"][data-role="status"]', { timeout: 3000 }).catch(() => undefined);
        await sleep(350);
        await shot(page, 'tools-t9-slow-full', desktop);
        const tr = await trace(page);
        const req = tr.find((e) => e.type === 'turn_request' && /maya/i.test(e.text || ''));
        const fillers = tr.filter((e) => e.type === 'filler');
        const firstAt = fillers[0] && req ? fillers[0].t - req.t : null;
        results.push({ name: 'the spoken status comes at ~3 s after the end of the turn (not before)', pass: fillers[0]?.text === 'One sec — searching your mail.' && firstAt !== null && firstAt >= 2800 && firstAt <= 3700, detail: firstAt !== null ? `${Math.round(firstAt)} ms` : 'none' });
        const status = await text(page, '[data-testid="vf-status"]');
        const caption = await text(page, '[data-testid="vf-lane-ai"][data-role="status"]');
        results.push({ name: 'T9: the lane says it in words (an AI status line), the status line keeps the tool label', pass: !!caption && /one sec/i.test(caption) && status === 'Searching all mail for Maya · lab…', detail: `${status} | ${caption}` });
        await waitTrace(page, `(t) => t.filter((e) => e.type === 'filler').length >= 2`, 6000);
        const second = (await trace(page)).filter((e) => e.type === 'filler')[1];
        results.push({ name: '"Still looking." at ~7 s', pass: second?.text === 'Still looking.' && !!req && second.t - req.t >= 6800 && second.t - req.t <= 7800, detail: second && req ? `${Math.round(second.t - req.t)} ms` : 'none' });
        await waitTrace(page, turnsDone(2), 12_000);
        const dom = await page.evaluate(() => window.__dom);
        const caption2 = dom.filter((d) => d.caption);
        results.push({ name: 'no dock caption in any frame (V2 §4.3)', pass: caption2.length === 0, detail: `${caption2.length} frames` });
        await page.click(desktop ? '[data-testid="vf-rail-done"]' : '[data-testid="vf-done"]');
        await page.waitForSelector('[data-testid="vf-trace"]', { timeout: 3000 }).catch(() => undefined);
        const traceLine = await text(page, '[data-testid="vf-trace"]');
        results.push({ name: 'T8: the run is in the Done list in human words', pass: traceLine === 'Searched all mail: from Maya Chen, about “lab” → 0 results', detail: traceLine ?? 'none' });
        await shot(page, 'tools-done-trace', desktop);
        return results;
      },
    },
    {
      id: 'tools-brief-quiet',
      fixture: 'archive-intro-cached',
      phoneOnly: true,
      extraTurns: [SEARCH_TURN('Find the email from Maya about the lab.', { finishAfterMs: 4500 })],
      title: 'C1 · Brief, the same slow search: the status line only — nothing spoken before the result',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Find the email from Maya about the lab.', 1400);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'turn_request' && /maya/i.test(e.text || ''))`, 10_000);
        await sleep(1500);
        const status = await text(page, '[data-testid="vf-status"]');
        results.push({ name: 'after 1 s the status line says what it is doing, in words', pass: status === 'Searching all mail for Maya · lab…', detail: status });
        await shot(page, 'tools-t1-searching', desktop);
        await waitTrace(page, turnsDone(2), 10_000);
        results.push({ name: 'no spoken status in Brief', pass: !(await trace(page)).some((e) => e.type === 'filler') });
        return results;
      },
    },
    {
      id: 'tools-never-mind',
      tools: 'tools-cancelled-read-only',
      phoneOnly: true,
      turns: (fx, base) => [
        base[0],
        // the search the user calls off: it would report only after 6 s
        { request: { text: 'Find the email from Maya about the lab.' }, events: SEARCH_TURN('x', { finishAfterMs: 6000 }).events },
        // the fixture's server-side abort: tool_started, tool_status, then turn_done without a finish
        base[1],
      ],
      title: 'C1 · "Never mind" is a control word: the running search is dropped at once (no turn to the brain, no late result); a server-aborted run closes with turn_done',
      async run({ page, flux }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Find the email from Maya about the lab.', 1300);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'turn_request' && /maya/i.test(e.text || ''))`, 10_000);
        await sleep(800);
        const before = (await requests(page)).length;
        flux.say('Never mind.', 600);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'dismissed')`, 6000);
        await sleep(400);
        results.push({ name: '"never mind" goes nowhere (no turn request)', pass: (await requests(page)).length === before });
        const state = await attr(page, '[data-testid="vf-status"]', 'data-state');
        results.push({ name: 'the search stops: the dock is back to listening', pass: state === 'listening', detail: state });
        await sleep(6500);
        const tr = await trace(page);
        results.push({ name: 'the dropped run never reports back (no late "Nothing from Maya")', pass: !tr.some((e) => e.type === 'event' && e.event === 'tool_finished') && !(await page.evaluate(() => document.body.innerText.includes('Nothing from Maya'))) });
        // the fixture: aborted on the server, no tool_finished, the turn still ends
        flux.say('Find the email from Maya about the lab.', 1300);
        await waitTrace(page, turnsDone(3), 15_000);
        await sleep(500);
        const status = await text(page, '[data-testid="vf-status"]');
        results.push({ name: 'a server-aborted read-only run: no failure, the status line lets go', pass: status === 'Listening' && !(await page.$('[data-testid="vf-pin"][data-kind="failure"]')), detail: status });
        return results;
      },
    },
    // ── C2 ──────────────────────────────────────────────────────────────────
    {
      id: 'tools-unsubscribe',
      tools: 'tools-offer-accept',
      attention: 'full',
      title: 'C2 · Unsubscribe: the card leaves at once; "Unsubscribing · from Klarna · Also archive 2 · Undo" is pinned; the offer rides on the row; its tap runs accept_offer',
      turns: (fx, base) => [
        ...base,
        // the row's "Also archive 2" tap: the offer's card action, answered like "yes"
        { request: { event: 'card_action', voice: { cardAction: { kind: 'accept_offer' } } }, events: base[2].events },
      ],
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Unsubscribe from these.', 1100);
        await page.waitForSelector('[data-testid="vf-pin"][data-kind="pending"]', { timeout: 10_000 }).catch(() => undefined);
        await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-maya')`, 10_000);
        await waitTrace(page, turnsDone(2), 15_000);
        await sleep(300);
        await shot(page, 'tools-t8-unsubscribe-pending', desktop);
        const row = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: 'the pending row: "Unsubscribing · from Klarna · Also archive 2 · Undo"', pass: !!row && /Unsubscribing/.test(row) && /Klarna/.test(row) && /Also archive 2/.test(row) && /Undo/.test(row), detail: row });
        results.push({ name: 'the card left at once (Maya is on screen)', pass: (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-maya' });
        const prim = await primaries(page);
        results.push({ name: 'the offer is on the row, not a second primary in the action bar', pass: !prim.some((p) => /archive 2/i.test(p)) && prim.length <= 1, detail: prim.join(',') });
        await page.click('[data-testid="vf-pending-offer"]');
        await waitTrace(page, turnsDone(3), 10_000);
        const req = (await requests(page)).find((r) => r.voice?.cardAction?.kind === 'accept_offer');
        results.push({ name: 'the tap sends the offer\'s card action (accept_offer + its id)', pass: !!req?.voice.cardAction.ref, detail: JSON.stringify(req?.voice?.cardAction ?? null) });
        await sleep(400);
        const slot = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: 'the pending unsubscribe stays pinned while it waits (the batch receipt does not displace it)', pass: !!slot && /Unsubscribing/.test(slot), detail: slot });
        results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(await page.evaluate(() => window.__dom)) });
        return results;
      },
    },
    {
      id: 'tools-unsubscribe-commit',
      tools: 'tools-unsubscribe-commit',
      phoneOnly: true,
      commitMs: 3000,
      title: 'C2 · The pending unsubscribe commits at its time from the client, silently (the row goes; Done says "Unsubscribed")',
      async run({ page, flux }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Unsubscribe from these.', 1100);
        await page.waitForSelector('[data-testid="vf-pin"][data-kind="pending"]', { timeout: 10_000 });
        const shownAt = Date.now();
        await page.waitForFunction(() => window.__commits.length > 0, null, { timeout: 8000 }).catch(() => undefined);
        const after = Date.now() - shownAt;
        results.push({ name: 'the client commits at commitAt (POST commit-pending)', pass: (await page.evaluate(() => window.__commits.length)) === 1 && after >= 2000, detail: `${after} ms` });
        await sleep(600);
        const slot = await attr(page, '[data-testid="vf-pin"]', 'data-kind');
        results.push({ name: 'the row is gone and nothing replaced it (silent)', pass: slot === null, detail: slot ?? 'none' });
        const tr = await trace(page);
        const said = tr.filter((e) => e.type === 'event' && e.event === 'speak' && e.t > (tr.find((x) => x.type === 'commit_pending')?.t ?? Infinity));
        results.push({ name: 'nothing spoken for the commit', pass: said.length === 0, detail: `${said.length}` });
        await page.click('[data-testid="vf-done"]');
        const done = await text(page, '[data-testid="vf-done-sheet"]');
        results.push({ name: 'the Done list says "Unsubscribed"', pass: !!done && /Unsubscribed/.test(done), detail: done?.slice(0, 80) });
        return results;
      },
    },
    {
      id: 'tools-unsubscribe-z',
      tools: 'tools-unsubscribe-cancel',
      title: 'C2 · One undo rule: Z with a pending unsubscribe stops IT (card_action undo with the pending id); the email comes back',
      turns: (fx, base) => [base[0], base[1], { request: { event: 'card_action', voice: { cardAction: { kind: 'undo' } } }, events: base[2].events }],
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Unsubscribe from these.', 1100);
        await page.waitForSelector('[data-testid="vf-pin"][data-kind="pending"]', { timeout: 10_000 });
        await waitTrace(page, turnsDone(2), 15_000);
        const rowId = await attr(page, '[data-testid="vf-pin"][data-kind="pending"]', 'data-id');
        await page.keyboard.press('z');
        await waitTrace(page, turnsDone(3), 10_000);
        const undo = await page.evaluate(() => window.__voiceTrace.find((e) => e.type === 'card_action' && e.kind === 'undo') ?? null);
        results.push({ name: 'Z sends card_action undo naming the pending item (no threadId)', pass: !!undo && !!rowId && undo.undoId === rowId && !undo.threadId, detail: `${undo?.undoId} vs row ${rowId}` });
        await waitTrace(page, `(t) => t.filter((e) => e.type === 'displayed' && e.threadId === 'fx-klarna').length >= 2`, 8000);
        await sleep(400);
        results.push({ name: 'Klarna is back on screen; the row is gone', pass: (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-klarna' && (await attr(page, '[data-testid="vf-pin"]', 'data-kind')) !== 'pending' });
        await shot(page, 'tools-unsubscribe-undone', desktop);
        return results;
      },
    },
    {
      id: 'tools-undo-newest-pending',
      fixture: 'archive-intro-cached',
      phoneOnly: true,
      attention: 'full',
      extraTurns: [
        { request: { text: 'Reply saying office hours are Tuesday.' }, events: [{ type: 'draft', draft: { threadId: 'fx-parth', to: ['parth@example.edu'], subject: 'Re: Thanks for the class', type: 'reply', body: 'Hi Parth — office hours are Tuesday.\n\nGreg' } }, { type: 'speak', kind: 'canned', text: 'Send it to Parth?' }, { type: 'turn_done' }] },
        { request: { text: 'Send it.' }, events: [{ type: 'send_pending', pending: { draftId: 'd1', threadId: 'fx-parth', to: ['parth@example.edu'], subject: 'Re: Thanks for the class', commitAt: 0, createdAt: 0 } }, { type: 'speak', kind: 'ack', text: 'Sending.', earcon: 'sent', ref: { threadId: 'fx-parth' } }, { type: 'turn_done' }] },
        { request: { text: 'Unsubscribe me from Klarna.' }, events: [{ type: 'pending_action', pending: { id: 'unsub-k', kind: 'unsubscribe', threadId: 'fx-klarna', label: 'Unsubscribing from Klarna', commitAt: 0 } }, { type: 'speak', kind: 'ack', text: 'Unsubscribing from Klarna.', earcon: 'done', ref: { threadId: 'fx-klarna' } }, { type: 'turn_done' }] },
        { request: { text: 'Undo.' }, events: [{ type: 'pending_cancelled', id: 'unsub-k', kind: 'unsubscribe' }, { type: 'undone', kind: 'unsubscribe', label: 'Unsubscribing from Klarna', threadIds: ['fx-klarna'], refocused: false }, { type: 'speak', kind: 'ack', text: 'Stopped the Klarna unsubscribe — say undo again to stop the send.', earcon: 'undo', ref: { threadId: 'fx-klarna' } }, { type: 'turn_done' }] },
      ],
      actions: { undo_send: [{ type: 'send_cancelled', draftId: 'd1' }] },
      commitMs: 60_000,
      title: 'M2 · "Undo" with a send AND a newer pending unsubscribe: the unsubscribe stops first (the server names it); the send is not cancelled by the client guard',
      async run({ page, flux }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        await type(page, 'Reply saying office hours are Tuesday.');
        await waitTrace(page, turnsDone(2), 10_000);
        await type(page, 'Send it.');
        await waitTrace(page, turnsDone(3), 10_000);
        await type(page, 'Unsubscribe me from Klarna.');
        await waitTrace(page, turnsDone(4), 10_000);
        await sleep(300);
        results.push({ name: 'the newest pending item (the unsubscribe) is the pinned row', pass: (await attr(page, '[data-testid="vf-pin"]', 'data-kind')) === 'pending' });
        flux.say('Undo.', 500);
        await waitTrace(page, turnsDone(5), 10_000);
        await sleep(500);
        const undoSends = await page.evaluate(() => window.__actions.filter((a) => a.kind === 'undo_send').length);
        results.push({ name: 'the client guard did not fire undo_send (interim "undo" left to the server)', pass: undoSends === 0, detail: `${undoSends}` });
        results.push({ name: '"Undo." went to the server as a turn', pass: (await requests(page)).some((r) => r.text && /undo/i.test(r.text)) });
        const sending = (await attr(page, '[data-testid="vf-pin"]', 'data-kind')) === 'sending' || !!(await page.$('[data-testid="vf-draft-footer"] [data-testid="vf-undo-send"]'));
        results.push({ name: 'the send is still pending ("Sending · Undo" — on the draft footer while the draft is on screen, else the outcome row)', pass: sending });
        return results;
      },
    },
    {
      id: 'tools-offer-primary',
      fixture: 'archive-intro-cached',
      phoneOnly: true,
      extraTurns: [
        {
          request: { text: 'Anything else from Klarna?' },
          events: [
            { type: 'speak', kind: 'canned', text: 'Three more from Klarna. Archive them?' },
            { type: 'offer', offer: { id: 'of-k', label: 'Archive 3 from Klarna', cardAction: { kind: 'accept_offer', ref: 'of-k' } } },
            { type: 'turn_done' },
          ],
        },
        {
          request: { event: 'card_action', voice: { cardAction: { kind: 'accept_offer', ref: 'of-k' } } },
          events: [
            { type: 'offer', offer: null },
            { type: 'action', action: 'batch', threadIds: ['fx-registrar', 'fx-jordan', 'fx-ana'], label: 'Archived 3 from Klarna', undo: { id: 'u-b', expiresAt: 4102444800000 } },
            { type: 'speak', kind: 'ack', text: '', earcon: 'done' },
            { type: 'turn_done' },
          ],
        },
      ],
      title: 'C2 · An offer is the one primary ("Archive 3 from Klarna" · No thanks); its tap runs it',
      async run({ page, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        await type(page, 'Anything else from Klarna?');
        await waitTrace(page, turnsDone(2), 10_000);
        await sleep(400);
        await shot(page, 'tools-offer-primary', desktop);
        const prim = await primaries(page);
        results.push({ name: 'the offer is the primary, "No thanks" the secondary', pass: prim.length === 1 && prim[0] === 'Archive 3 from Klarna' && !!(await page.$('[data-testid="vf-action-no_thanks"]')), detail: prim.join(',') });
        await page.click('[data-testid="vf-action-offer"]');
        await waitTrace(page, turnsDone(3), 10_000);
        await sleep(300);
        const slot = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: 'its card action ran: the receipt "Archived 3 from Klarna"; the primary is the email\'s again', pass: !!slot && /Archived 3/.test(slot) && !(await primaries(page)).includes('Archive 3 from Klarna'), detail: slot });
        return results;
      },
    },
    // ── C3 ──────────────────────────────────────────────────────────────────
    {
      id: 'tools-results-card',
      tools: 'tools-back-stack',
      title: 'C3 · Results card ("3 results", filter line, rows with badges, no primary when not confident); a row opens "2 of 3 results"; Back → results → the email',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Find the email from Maya about the lab.', 1500);
        await page.waitForSelector('[data-testid="vf-results"]', { timeout: 10_000 }).catch(() => undefined);
        await waitTrace(page, turnsDone(2), 10_000);
        await sleep(400);
        await shot(page, 'tools-t2-results', desktop);
        const rows = await page.$$('[data-testid="vf-result-row"]');
        const filt = await text(page, '[data-testid="vf-filter-line"]');
        const pos = await text(page, '[data-testid="vf-position"]');
        const badges = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-result-row"]')].map((r) => r.querySelector(`span[class*="badge"]`)?.textContent ?? ''));
        results.push({ name: 'the results card: 3 rows, the filter line, "3 results"', pass: rows.length === 3 && filt === 'Maya Chen · “lab” · all mail · 3' && pos === '3 results', detail: `${rows.length} · ${filt} · ${pos}` });
        results.push({ name: 'badges: the archived ones say so', pass: badges[0] === '' && badges[1] === 'Archived' && badges[2] === 'Archived', detail: badges.join('|') });
        results.push({ name: 'not confident: no primary; Open · Refine', pass: (await primaries(page)).length === 0 && !!(await page.$('[data-testid="vf-action-open_first"]')) && !!(await page.$('[data-testid="vf-action-refine"]')) });
        await page.click('[data-testid="vf-result-row"][data-ref="r2"]');
        await waitTrace(page, turnsDone(3), 10_000);
        await sleep(500);
        const req = (await requests(page)).find((r) => r.voice?.cardAction?.kind === 'open_result');
        results.push({ name: 'the tap is card_action open_result {resultsId, ref r2}', pass: req?.voice.cardAction.ref === 'r2' && /^res-/.test(req.voice.cardAction.resultsId || ''), detail: JSON.stringify(req?.voice?.cardAction ?? null) });
        await shot(page, 'tools-t3-result-open', desktop);
        results.push({ name: 'the result is on screen as "2 of 3 results"', pass: (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-maya-rubric' && (await text(page, '[data-testid="vf-position"]')) === '2 of 3 results' });
        results.push({ name: 'an archived result offers Move to inbox', pass: (await primaries(page))[0] === 'Move to inbox' });
        flux.say('Back.', 500);
        await waitTrace(page, turnsDone(4), 10_000);
        await sleep(500);
        results.push({ name: '"Back." → the results card (one level up)', pass: !!(await page.$('[data-testid="vf-results"]')) });
        flux.say('Back.', 500);
        await waitTrace(page, turnsDone(5), 10_000);
        await waitTrace(page, `(t) => t.filter((e) => e.type === 'displayed' && e.threadId === 'fx-parth').length >= 2`, 8000);
        await sleep(400);
        results.push({ name: '"Back." again → the email the user left; the stepper is "N to go" again', pass: (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-parth' && !!(await page.$('[data-testid="vf-togo"]')) });
        results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(await page.evaluate(() => window.__dom)) });
        return results;
      },
    },
    {
      id: 'tools-ordinal',
      tools: 'tools-ordinal-open',
      phoneOnly: true,
      title: 'C3 · "Open the second one." → r2 as "2 of 3 results"; the stepper ‹ walks to r1, ‹ again goes back to the results',
      turns: (fx, base) => [
        ...base,
        { request: { event: 'card_action', voice: { cardAction: { kind: 'previous', threadId: 'fx-maya-rubric' } } }, events: [
          { type: 'focus', focus: { ...base[2].events.find((e) => e.type === 'focus').focus, threadId: 'fx-maya-lab', index: 0 } },
          { type: 'navigate', target: { kind: 'thread', threadId: 'fx-maya-lab' } },
          { type: 'item', header: { ...base[2].events.find((e) => e.type === 'item').header, threadId: 'fx-maya-lab', subject: 'December lab schedule + room change', inInbox: true } },
          { type: 'turn_done' },
        ] },
        { request: { event: 'card_action', voice: { cardAction: { kind: 'back' } } }, events: [base[1].events.find((e) => e.type === 'focus'), { type: 'speak', kind: 'canned', text: 'Back to the three results.' }, { type: 'turn_done' }] },
      ],
      async run({ page, flux }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say('Find the email from Maya about the lab.', 1500);
        await waitTrace(page, turnsDone(2), 10_000);
        flux.say('Open the second one.', 900);
        await waitTrace(page, turnsDone(3), 10_000);
        await sleep(400);
        results.push({ name: '"2 of 3 results"', pass: (await text(page, '[data-testid="vf-position"]')) === '2 of 3 results' });
        await page.click('[data-testid="vf-prev"]');
        await waitTrace(page, turnsDone(4), 10_000);
        await sleep(400);
        results.push({ name: '‹ walks the results: "1 of 3 results"', pass: (await text(page, '[data-testid="vf-position"]')) === '1 of 3 results' });
        await page.click('[data-testid="vf-prev"]');
        await waitTrace(page, turnsDone(5), 10_000);
        await sleep(400);
        const req = (await requests(page)).at(-1);
        results.push({ name: '‹ at the first result is "back" (card_action back) → the results card', pass: req?.voice?.cardAction?.kind === 'back' && !!(await page.$('[data-testid="vf-results"]')) });
        return results;
      },
    },
    {
      id: 'tools-queue',
      tools: 'tools-search-queue',
      title: 'C3 · Full, 5 hits: queue mode — "1 of 5 results", next walks, Back returns to the results card',
      attention: 'full',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say('Find emails from the registrar.', 1200);
        await waitTrace(page, turnsDone(2), 12_000);
        await sleep(400);
        results.push({ name: 'the best match opens as "1 of 5 results"', pass: (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-reg-1' && (await text(page, '[data-testid="vf-position"]')) === '1 of 5 results' });
        await shot(page, 'tools-queue-1of5', desktop);
        flux.say('Next.', 500);
        await waitTrace(page, turnsDone(3), 10_000);
        await sleep(500);
        results.push({ name: '"Next." → "2 of 5 results"', pass: (await text(page, '[data-testid="vf-position"]')) === '2 of 5 results' });
        flux.say('Back.', 500);
        await waitTrace(page, turnsDone(4), 10_000);
        await sleep(500);
        results.push({ name: '"Back." → the results card, "5 results"', pass: !!(await page.$('[data-testid="vf-results"]')) && (await text(page, '[data-testid="vf-position"]')) === '5 results' });
        return results;
      },
    },
    {
      id: 'tools-catch-up',
      tools: 'tools-catch-up',
      attention: 'full',
      title: 'C3 · "What\'s new since this morning?": a catch-up queue ("1 of 2 new"); ‹ shows its card ("Since 9:00", needs you first, FYI as one batch row)',
      turns: (fx, base) => [
        base[0],
        base[1],
        { request: { event: 'card_action', voice: { cardAction: { kind: 'back' } } }, events: [
          { type: 'focus', focus: { ...base[1].events.find((e) => e.type === 'focus').focus.stack[1], stack: [base[1].events.find((e) => e.type === 'focus').focus.stack[0]] } },
          { type: 'speak', kind: 'canned', text: 'Back to the two new ones.' },
          { type: 'turn_done' },
        ] },
      ],
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say("What's new since this morning?", 1300);
        await waitTrace(page, turnsDone(2), 12_000);
        await sleep(400);
        results.push({ name: 'Dana first (needs you), "1 of 2 new"', pass: (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-dana' && (await text(page, '[data-testid="vf-position"]')) === '1 of 2 new' });
        await page.click('[data-testid="vf-prev"]');
        await waitTrace(page, turnsDone(3), 10_000);
        await sleep(500);
        await shot(page, 'tools-t7-catch-up', desktop);
        const title = await text(page, '[data-testid="vf-results-title"]');
        results.push({ name: 'the catch-up card: "Since 9:00"-style title, needs-you rows, FYI as one batch row with "Archive all"', pass: !!title && /^Since /.test(title) && (await page.$$('[data-testid="vf-result-row"]')).length === 1 && !!(await page.$('[data-testid="vf-fyi-archive"]')), detail: title });
        results.push({ name: 'primary Start', pass: (await primaries(page))[0] === 'Start' });
        return results;
      },
    },
    {
      id: 'tools-archive-fyi',
      tools: 'tools-catch-up-archive-fyi',
      attention: 'full',
      title: 'C0.1 · Catch-up: the FYI row\'s "Archive all" is one card action archive_rows {refs} → one receipt "Archived 2 · Undo"; "Undo." brings both back',
      turns: (fx, base) => [
        base[0],
        base[1],
        // ‹ at the first result: back to the catch-up card (where the FYI row is)
        { request: { event: 'card_action', voice: { cardAction: { kind: 'back' } } }, events: [
          { type: 'focus', focus: { ...base[1].events.find((e) => e.type === 'focus').focus.stack[1], stack: [base[1].events.find((e) => e.type === 'focus').focus.stack[0]] } },
          { type: 'speak', kind: 'canned', text: 'Back to the three new ones.', ref: { resultsId: 'res-zig1rl' } },
          { type: 'turn_done' },
        ] },
        base[2],
        base[3],
      ],
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say("What's new since this morning?", 1300);
        await waitTrace(page, turnsDone(2), 15_000);
        await page.click('[data-testid="vf-prev"]');
        await waitTrace(page, turnsDone(3), 10_000);
        await page.waitForSelector('[data-testid="vf-fyi-archive"]', { timeout: 8000 });
        await page.click('[data-testid="vf-fyi-archive"]');
        await waitTrace(page, turnsDone(4), 10_000);
        const req = (await requests(page)).find((r) => r.voice?.cardAction?.kind === 'archive_rows');
        results.push({ name: '"Archive all" is card_action archive_rows with the FYI rows\' refs', pass: JSON.stringify(req?.voice.cardAction.refs) === JSON.stringify(['r2', 'r3']), detail: JSON.stringify(req?.voice?.cardAction ?? null) });
        await sleep(400);
        const slot = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: 'one receipt "Archived 2 · Undo"', pass: !!slot && /Archived 2/.test(slot) && /Undo/.test(slot), detail: slot });
        await shot(page, 'tools-archive-fyi', desktop);
        flux.say('Undo.', 500);
        await waitTrace(page, turnsDone(5), 10_000);
        await sleep(300);
        const after = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: '"Undo." brings both back as one', pass: !!after && /Back in inbox/.test(after), detail: after });
        return results;
      },
    },
    {
      id: 'tools-row-t1',
      tools: 'tools-search-card',
      attention: 'full',
      phoneOnly: true,
      turns: (fx, base) => {
        const results = base[1].events.find((e) => e.type === 'results').results;
        const id = results.id;
        return [
          base[0],
          { ...base[1], events: base[1].events.filter((e) => !(e.type === 'speak' || e.type === 'turn_metrics' || e.type === 'turn_done')).concat([
            { type: 'speak', kind: 'canned', text: 'Three from Maya about the lab:', ref: { resultsId: id } },
            { type: 'speak', kind: 'canned', text: 'Tuesday, the December lab schedule;', ref: { resultsId: id, row: 'r1', threadId: 'fx-maya-lab' } },
            { type: 'speak', kind: 'canned', text: 'November 3rd, the lab report rubric;', ref: { resultsId: id, row: 'r2', threadId: 'fx-maya-rubric' } },
            { type: 'speak', kind: 'canned', text: 'and September, the safety training.', ref: { resultsId: id, row: 'r3', threadId: 'fx-maya-safety' } },
            { type: 'turn_done' },
          ]) },
        ];
      },
      title: 'C0.1 · Full labels on the results card: the T1 bar moves r1 → r2 → r3 with the audio (speak.ref.row), one at a time',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say('Find the email from Maya about the lab.', 1500);
        await page.waitForSelector('[data-testid="vf-results"]', { timeout: 10_000 }).catch(() => undefined);
        const seen = [];
        let shotTaken = false;
        const until = Date.now() + 12_000;
        while (Date.now() < until) {
          const row = await page.evaluate(() => document.querySelector('[data-testid="vf-result-row"][data-t1="1"]')?.getAttribute('data-ref') ?? null);
          if (row && seen.at(-1) !== row) seen.push(row);
          if (row === 'r2' && !shotTaken) {
            await shot(page, 'tools-row-t1', desktop);
            shotTaken = true;
          }
          if (await page.evaluate(() => (window.__voiceTrace || []).filter((e) => e.type === 'turn_end').length >= 2 && document.querySelector('[data-testid="vf-status"]')?.getAttribute('data-state') === 'listening')) break;
          await sleep(40);
        }
        const order = seen;
        results.push({ name: 'the bar follows the lines in order: r1, r2, r3', pass: JSON.stringify(order) === JSON.stringify(['r1', 'r2', 'r3']), detail: order.join(' → ') });
        const tr = await trace(page);
        const firstLabel = tr.find((e) => e.type === 'boundary' && e.boundary === 'start' && e.kind === 'canned' && /Tuesday/.test(e.key || ''));
        results.push({ name: 'never more than one T1 element', ...framesOk(await page.evaluate(() => window.__dom)) });
        void firstLabel;
        await sleep(300);
        results.push({ name: 'when the lines are over, no row keeps the bar', pass: !(await page.$('[data-testid="vf-result-row"][data-t1="1"]')) });
        return results;
      },
    },
    // ── C4 / C5 ─────────────────────────────────────────────────────────────
    {
      id: 'tools-web',
      tools: 'tools-web-page',
      title: 'C4/C5 · An unrelated web question → an "AI · web" turn with its sources row (no answer sheet), the email live; "Open the second one." → page document; Read → reader with page reports',
      turns: (fx, base) => [
        ...base,
        { request: { text: 'What does it say about Friday?' }, events: [{ type: 'speak', kind: 'canned', text: 'Sunny, 47 degrees.' }, { type: 'turn_done' }] },
      ],
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say("What's the weather in Boston tomorrow?", 1500);
        await page.waitForSelector('[data-testid="vf-lane-ai"][data-speaking]', { timeout: 10_000 }).catch(() => undefined);
        await waitTrace(page, turnsDone(2), 10_000);
        await sleep(600);
        if (await page.$('[data-testid="vf-lane-line"]')) await page.click('[data-testid="vf-lane-line"]');
        await sleep(300);
        await shot(page, 'tools-t4-web-answer', desktop);
        const answer = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-lane-ai"]')].map((e) => e.textContent).find((t) => /rain until mid-afternoon/.test(t)) ?? null);
        const asked = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-lane-user"]')].some((e) => /What's the weather/.test(e.textContent)));
        const sources = await page.$$('[data-testid="vf-lane-ai"] [data-testid="vf-source"]');
        results.push({ name: 'V2 §6: the question and an "AI · web" turn with the top 3 sources (no answer sheet)', pass: !!answer && /AI · web/.test(answer) && asked && sources.length === 3 && !(await page.$('[data-testid="vf-answer-sheet"]')), detail: `${sources.length} sources · ${answer?.slice(0, 60)}` });
        results.push({ name: 'the email stays live: its identity and action bar are on screen', pass: !!(await page.$('[data-testid="vf-subject"]')) && (await primaries(page)).length === 1 });
        results.push({ name: 'nothing landed inside the email document', pass: !(await page.$('[data-voice-document] [data-lane-item]')) });
        flux.say('Open the second one.', 900);
        await page.waitForSelector('[data-testid="vf-page"]', { timeout: 10_000 }).catch(() => undefined);
        await waitTrace(page, turnsDone(3), 10_000);
        await sleep(500);
        await shot(page, 'tools-t6-page', desktop);
        results.push({ name: 'the page card: host, title, "web page", headings and a list', pass: (await text(page, '[data-testid="vf-page-title"]')) === 'Boston, MA 10-Day Weather Forecast' && (await text(page, '[data-testid="vf-position"]')) === 'web page' && (await page.$$('[data-testid="vf-page"] li')).length === 2 });
        results.push({ name: 'one way back ("Back to email"), no ›', pass: (await text(page, '[data-testid="vf-action-back"]')) === 'Back to email' && (await page.$eval('[data-testid="vf-skip"]', (b) => b.disabled)) });
        flux.say('Read it.', 600);
        await page.waitForSelector('[data-testid="vf-reading"]', { timeout: 10_000 }).catch(() => undefined);
        await sleep(2500);
        await shot(page, 'tools-page-reading', desktop);
        results.push({ name: 'the reader reads the page', pass: !!(await page.$('[data-testid="vf-reading"][data-state="reading"]')) });
        flux.say('What does it say about Friday?', 1300);
        await waitTrace(page, turnsDone(5), 10_000);
        const req = (await requests(page)).find((r) => r.text && /friday/i.test(r.text));
        results.push({ name: 'the next turn reports the page read (voice.reading source "page", pageRef w2)', pass: req?.voice?.reading?.source === 'page' && req.voice.reading.pageRef === 'w2', detail: JSON.stringify(req?.voice?.reading ?? null) });
        results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(await page.evaluate(() => window.__dom)) });
        return results;
      },
    },
    {
      id: 'tools-web-note',
      fixture: 'archive-intro-cached',
      phoneOnly: true,
      extraTurns: [
        {
          request: { text: 'Is Jefferson 256 still the physics lab room?' },
          events: [
            { type: 'tool_started', name: 'web', label: 'Searching the web…', callId: 'tw', readOnly: true },
            { type: 'web_results', id: 'web-j', query: 'Jefferson 256 physics lab', aboutThreadId: 'fx-parth', results: [{ ref: 'w1', title: 'Spring schedule', host: 'physics.harvard.edu', url: 'https://physics.harvard.edu/schedule', date: '2026-10-02' }] },
            { type: 'tool_finished', name: 'web', label: 'Searching the web…', ok: true, callId: 'tw', trace: 'Searched the web: “Jefferson 256 physics lab” → 4 results' },
            { type: 'assistant_text', text: 'Yes — the department’s spring schedule still lists Jefferson 256.', final: false, threadId: 'fx-parth', webId: 'web-j' },
            { type: 'assistant_text', text: 'Yes — the department’s spring schedule still lists Jefferson 256.', final: true, threadId: 'fx-parth', webId: 'web-j' },
            { type: 'turn_done' },
          ],
        },
      ],
      title: 'C4 · A web question about the email: an "AI · web" turn in its conversation with its sources row',
      async run({ page, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        await type(page, 'Is Jefferson 256 still the physics lab room?');
        await waitTrace(page, turnsDone(2), 10_000);
        await sleep(2500);
        await shot(page, 'tools-t5-web-note', desktop);
        if (await page.$('[data-testid="vf-lane-line"]')) await page.click('[data-testid="vf-lane-line"]');
        await sleep(300);
        const note = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-lane-ai"]')].map((e) => e.textContent).find((t) => /Jefferson 256/.test(t)) ?? null);
        const asked = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-lane-user"]')].some((e) => /Is Jefferson 256/.test(e.textContent)));
        results.push({ name: 'your words, then the "AI · web" answer with its source', pass: !!note && asked && /AI · web/.test(note) && /physics\.harvard\.edu/.test(note), detail: note });
        results.push({ name: 'no answer sheet', pass: !(await page.$('[data-testid="vf-answer-sheet"]')) });
        return results;
      },
    },
    {
      id: 'tools-read-aside',
      fixture: 'read-start-resume',
      phoneOnly: true,
      extraTurns: [
        {
          request: { text: 'Find her other lab emails.' },
          events: [
            { type: 'tool_started', name: 'search_mail', label: 'Searching mail…', callId: 'tr', readOnly: true },
            { type: 'tool_status', callId: 'tr', label: 'Searching all mail for Maya · lab…', __delayMs: 30 },
            { type: 'results', results: { id: 'res-read', kind: 'search', filterLine: 'Maya Chen · “lab” · all mail · 7', query: { person: 'Maya', about: 'lab' }, rows: [
              { ref: 'r1', threadId: 'fx-maya', messageId: 'fx-maya-m1', from: { name: 'Maya Chen', email: 'maya@example.edu' }, date: Date.now() - 86_400_000, subject: 'December lab schedule + room change', label: 'December lab schedule', snippet: '', messageCount: 1, unread: false, hasAttachments: false, badges: ['this'] },
              { ref: 'r2', threadId: 'fx-rubric', messageId: 'fx-rubric-m1', from: { name: 'Maya Chen', email: 'maya@example.edu' }, date: Date.now() - 20 * 86_400_000, subject: 'Re: Lab report rubric', label: 'Lab report rubric', snippet: '', messageCount: 1, unread: false, hasAttachments: false, badges: ['archived'] },
              { ref: 'r3', threadId: 'fx-safety', messageId: 'fx-safety-m1', from: { name: 'Maya Chen', email: 'maya@example.edu' }, date: Date.now() - 70 * 86_400_000, subject: 'Lab safety training', label: 'Lab safety training', snippet: '', messageCount: 1, unread: false, hasAttachments: false, badges: ['archived'] },
            ], total: 7, hasMore: true, confident: false, mode: 'card', at: 0 }, __delayMs: 1800 },
            { type: 'tool_finished', name: 'search_mail', label: 'Searching all mail for Maya · lab…', ok: true, callId: 'tr' },
            { type: 'speak', kind: 'canned', text: 'Seven from Maya about the lab: the schedule, the rubric, the safety training.' },
            { type: 'turn_done' },
          ],
        },
      ],
      title: 'C4 · A search asked mid-read: the status line says what it does; ≤ 3 hit chips under the reply in the lane; the focus never moves',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(400);
        flux.say('Read it.', 700);
        await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 15_000 }).catch(() => undefined);
        await sleep(2000);
        flux.say('Find her other lab emails.', 1200);
        await page.waitForFunction(() => /Searching all mail for Maya/.test(document.querySelector('[data-testid="vf-status"]')?.textContent ?? ''), null, { timeout: 8000 }).catch(() => undefined);
        const working = await text(page, '[data-testid="vf-status"]');
        results.push({ name: 'while it works, the status line says what it is doing', pass: working === 'Searching all mail for Maya · lab…', detail: working });
        await waitTrace(page, turnsDone(3), 15_000);
        if (await page.$('[data-testid="vf-lane-line"]')) await page.click('[data-testid="vf-lane-line"]');
        await sleep(400);
        await shot(page, 'tools-read-aside-hits', desktop);
        const chips = await page.$$('[data-testid="vf-lane-chip"]');
        results.push({ name: 'V2: the hits are ≤ 3 chips under the reply in the lane', pass: chips.length === 3, detail: `${chips.length} chips` });
        results.push({ name: 'the focus did not move (still reading Maya)', pass: (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-maya' && !!(await page.$('[data-testid="vf-reading"]')) });
        return results;
      },
    },
    // ── C6 ──────────────────────────────────────────────────────────────────
    {
      id: 'tools-receipts',
      tools: 'tools-label',
      title: 'C6 · "Label this Physics 101." → "Filed under Physics 101 · Undo"; an ambiguous label asks, changes nothing; a VIP saved shows "Saved · Maya is a VIP"',
      turns: (fx, base) => [
        ...base,
        { request: { text: 'Make Maya a VIP.' }, events: [{ type: 'notice', text: 'Saved: Maya is a VIP' }, { type: 'speak', kind: 'ack', text: '', earcon: 'done' }, { type: 'turn_done' }] },
      ],
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say('Label this Physics 101.', 1100);
        await waitTrace(page, turnsDone(2), 10_000);
        await sleep(300);
        await shot(page, 'tools-receipt-label', desktop);
        const slot = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: 'receipt "Filed under Physics 101 · Undo"; the card stays', pass: !!slot && /Filed under Physics 101/.test(slot) && /Undo/.test(slot) && (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-maya', detail: slot });
        flux.say('Label it physics.', 900);
        await waitTrace(page, turnsDone(3), 10_000);
        results.push({ name: 'the question ("Physics 101 or Physics 201?") changes nothing', pass: !(await page.$('[data-testid="vf-pin"][data-kind="failure"]')) });
        flux.say('Make Maya a VIP.', 900);
        await waitTrace(page, turnsDone(4), 10_000);
        await sleep(300);
        const vip = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: '"Saved · Maya is a VIP · Edit" in the outcome slot', pass: !!vip && /Saved/.test(vip) && /Maya is a VIP/.test(vip), detail: vip });
        await shot(page, 'tools-receipt-vip', desktop);
        return results;
      },
    },
    {
      id: 'tools-follow-up',
      tools: 'tools-follow-up',
      phoneOnly: true,
      attention: 'full',
      title: 'C6 · "Remind me if Parth doesn\'t reply in three days." → "Reminder Mon 11 AM if no reply · Undo"; "Undo." → "Reminder removed" (nothing moves)',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say("Remind me if Parth doesn't reply in three days.", 1800);
        await waitTrace(page, turnsDone(2), 10_000);
        await sleep(300);
        const slot = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: 'receipt "Reminder Mon 11 AM if no reply · Undo"', pass: !!slot && /Reminder Mon 11 AM if no reply/.test(slot) && /Undo/.test(slot), detail: slot });
        await shot(page, 'tools-receipt-follow-up', desktop);
        flux.say('Undo.', 500);
        await waitTrace(page, turnsDone(3), 10_000);
        await sleep(300);
        const after = await text(page, '[data-testid="vf-pin"]');
        results.push({ name: 'undo: "Reminder removed"; the email stays', pass: !!after && /Reminder removed/.test(after) && (await attr(page, '[data-testid="voice-focus"]', 'data-displayed')) === 'fx-sent', detail: after });
        return results;
      },
    },
    {
      id: 'tools-send-remind',
      tools: 'tools-send-remind-undo',
      attention: 'full',
      title: 'C6 · A reminder on a pending send rides on its row ("Sending · to Parth · reminder Mon · Undo"); "Undo." takes the reminder off first',
      async run({ page, flux, desktop }) {
        const results = [];
        await waitTrace(page, turnsDone(1), 30_000);
        await sleep(300);
        flux.say('Reply saying Thursday at two works.', 1500);
        await waitTrace(page, turnsDone(2), 12_000);
        flux.say('Send it.', 600);
        await waitTrace(page, turnsDone(3), 10_000);
        flux.say("Remind me if he doesn't reply in three days.", 1700);
        await waitTrace(page, turnsDone(4), 10_000);
        await sleep(300);
        // V2: while the draft is on screen the pending send is its footer (else the outcome row).
        const sendRow = async () => (await text(page, '[data-testid="vf-draft-footer"]')) ?? (await text(page, '[data-testid="vf-pin"]'));
        const row = await sendRow();
        results.push({ name: 'one row: "Sending to … · reminder Mon · Undo"', pass: !!row && /Sending/.test(row) && /reminder Mon/.test(row) && /Undo/.test(row), detail: row });
        await shot(page, 'tools-send-remind', desktop);
        flux.say('Undo.', 500);
        await waitTrace(page, turnsDone(5), 10_000);
        await sleep(300);
        const after = await sendRow();
        results.push({ name: 'undo removes the reminder; the send stays pending', pass: !!after && /Sending/.test(after) && !/reminder/.test(after), detail: after });
        return results;
      },
    },
  ];
}
