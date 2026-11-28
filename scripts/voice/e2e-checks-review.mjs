/**
 * Assertions for the scenarios that reproduce the review findings
 * (scripts/voice/e2e.mjs: echo, undo, idle, inbox). Same inputs and result shape
 * as e2e-checks.mjs.
 */
const of = (trace, type) => trace.filter((e) => e.type === type);
const check = (name, pass, detail = '') => ({ name, pass: !!pass, detail: pass ? '' : detail });
const lastState = (trace, before = Infinity) => of(trace, 'state').filter((e) => e.t < before).at(-1)?.state;

// ── finding 1: echo ───────────────────────────────────────────────────────────
export function checkEcho(run) {
  const { trace, dom, vendorLog, probe, marks } = run;
  // Everything the mock recogniser "heard" of the agent: interims, and the final of each echoed turn.
  const leaked = vendorLog.filter((v) => v.vendor === 'flux' && v.event === 'echo');
  const leakEnds = vendorLog.filter((v) => v.vendor === 'flux' && v.event === 'EchoEndOfTurn');
  // The long sentence is one provider turn: its interims are the ones that end up as its final text.
  const longEnd = leakEnds.find((v) => /which\.$/.test(v.text));
  const long = longEnd ? leaked.filter((v) => longEnd.text.startsWith(v.text)) : [];
  const spanMs = long.length ? long.at(-1).t - long[0].t : 0;
  const leakedText = longEnd?.text ?? '';
  const out = [];
  out.push(
    check(
      `one long sentence of the agent leaked into the recogniser for ${(spanMs / 1000).toFixed(1)} s, with "reply", "send" and "no" in it (${long.length} interims)`,
      spanMs > 6000 && long.length >= 15 && /\breply\b/.test(leakedText) && /\bsend\b/.test(leakedText) && /\bno\b/.test(leakedText),
      `span=${spanMs} interims=${long.length} end=${!!longEnd}`,
    ),
  );

  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const ignored = of(trace, 'ignored');
  const missedInterims = leaked.filter((v) => !ignored.some((e) => e.reason === 'echo' && !e.final && same(e.text, v.text)));
  const missedFinals = leakEnds.filter((v) => !ignored.some((e) => e.reason === 'echo' && e.final && same(e.text, v.text)));
  const other = ignored.filter((e) => e.reason !== 'echo');
  out.push(
    check(
      `all ${leaked.length} leaked interims and the ${leakEnds.length} late finals were recognised as echo — and traced, not dropped silently`,
      leaked.length > 0 && leakEnds.length >= 2 && missedInterims.length === 0 && missedFinals.length === 0 && other.length === 0,
      `not recognised: interims=${JSON.stringify(missedInterims.map((v) => v.text.slice(-40)))} finals=${JSON.stringify(missedFinals.map((v) => v.text.slice(-40)))} other=${JSON.stringify(other.map((e) => [e.reason, e.text]))}`,
    ),
  );

  const barges = of(trace, 'barge_in');
  const reply = probe.transcript.filter((i) => i.kind === 'assistant').find((i) => i.text.startsWith('Archived.'));
  const shown = dom.at(-1).items.find((i) => i.kind === 'assistant' && i.id === reply?.id);
  out.push(
    check(
      'the agent never interrupted itself: no barge-in, the reply was spoken to its last word',
      barges.length === 0 && !!reply && shown?.text === reply.text && shown?.reveal === 'done' && probe.reveals[reply.id]?.status === 'done',
      `barge_in=${JSON.stringify(barges.map((b) => b.reason))} caption=${shown?.reveal} ${JSON.stringify((shown?.text ?? '').slice(-40))}`,
    ),
  );

  const bubbles = [...new Set(dom.flatMap((s) => s.items.filter((i) => i.kind === 'user').map((i) => i.text.trim().toLowerCase().replace(/[.…]+$/, ''))))];
  const requests = of(trace, 'turn_request').filter((r) => r.text !== undefined);
  out.push(
    check(
      'none of the echo was ever shown as the user\'s words or sent to the brain',
      bubbles.every((b) => 'archive it'.startsWith(b)) && requests.length === 2 && requests.every((r) => r.text === 'Archive it.'),
      `bubbles=${JSON.stringify(bubbles)} requests=${JSON.stringify(requests.map((r) => r.text))}`,
    ),
  );

  const second = trace.filter((e) => e.type === 'final' && e.source === 'voice').at(-1);
  const firstInterim = trace.find((e) => e.type === 'interim' && e.t > (marks.replyEnded ?? Infinity));
  const stopped = trace.findLast((e) => e.type === 'audio_stopped' && e.t < (firstInterim?.t ?? 0));
  const gap = firstInterim && stopped ? Math.round(firstInterim.t - stopped.t) : NaN;
  const lastUser = dom.at(-1).items.filter((i) => i.kind === 'user').at(-1);
  out.push(
    check(
      `"Archive it." right after the agent said "Archived…" is shown and sent verbatim (first word admitted ${gap} ms after the audio stopped)`,
      second?.text === 'Archive it.' && second.send === true && requests[1]?.t >= second.t && lastUser?.text === 'Archive it.' && lastUser.interim === 'false' && firstInterim?.text.toLowerCase().startsWith('archive'),
      `final=${JSON.stringify(second)} bubble=${JSON.stringify(lastUser)} firstInterim=${JSON.stringify(firstInterim?.text)}`,
    ),
  );
  return out;
}

// ── finding 2: "Stop!" while a send is pending ─────────────────────────────────
export function checkUndoSend(run) {
  const { trace, dom, probe, marks } = run;
  const pending = trace.find((e) => e.type === 'event' && e.event === 'send_pending');
  const undo = trace.find((e) => e.type === 'undo_send');
  const out = [];
  out.push(check('a send was inside its undo window and the agent was talking when the user said "Stop!"', !!pending && dom.some((s) => s.pendingSend) && lastState(trace, marks.stop) === 'speaking', `pending=${!!pending} state at stop=${lastState(trace, marks.stop)}`));
  if (!undo) return [...out, check('"Stop!" undoes the pending send', false, 'no undo_send in the trace')];

  const heard = trace.find((e) => e.type === 'stt_interim' && e.t > marks.stop);
  const final = trace.find((e) => e.type === 'final' && e.t > marks.stop);
  const actions = of(trace, 'action_request');
  const barge = trace.find((e) => e.type === 'barge_in' && e.t > marks.stop);
  out.push(
    check(
      `the undo fires on the INTERIM word, ${Math.round(undo.t - (heard?.t ?? NaN))} ms after it arrived — before the utterance is even final`,
      !!heard && undo.t - heard.t <= 100 && !!final && undo.t < final.t && actions.length === 1 && actions[0].kind === 'undo_send' && barge?.reason === 'stopword',
      `interim=${heard?.t} undo=${undo.t} final=${final?.t} actions=${actions.length} barge=${barge?.reason}`,
    ),
  );

  const requests = of(trace, 'turn_request');
  out.push(check('no model turn for it: "Stop!" is answered by the undo itself', requests.length === 2 && final?.text === 'Stop!' && final.send === false, `turn requests=${requests.length} final=${JSON.stringify(final)}`));

  const result = trace.find((e) => e.type === 'undo_result');
  const applied = trace.filter((e) => e.type === 'event' && e.t >= undo.t).map((e) => e.event);
  const bannerGone = dom.filter((s) => s.t > (result?.t ?? Infinity) + 200);
  out.push(
    check(
      'the result is shown at once: send cancelled, draft back, the "Sending…" banner gone',
      result?.ok === true && applied.includes('send_cancelled') && applied.includes('draft') && bannerGone.length > 5 && bannerGone.every((s) => !s.pendingSend) && probe.pendingSend === false && probe.draft === true,
      `result=${JSON.stringify(result)} applied=${applied} banner after=${bannerGone.filter((s) => s.pendingSend).length} probe=${probe.pendingSend}/${probe.draft}`,
    ),
  );

  const line = 'Okay — not sent. The draft is still here.';
  const fed = of(trace, 'tts_feed').filter((e) => e.t > undo.t).map((e) => e.text).join(' ');
  const caption = dom.at(-1).items.find((i) => i.kind === 'assistant' && i.text === line);
  const audio = trace.find((e) => e.type === 'audio_started' && e.t > (result?.t ?? Infinity));
  out.push(check(`and spoken: "${line}"`, fed === line && caption?.reveal === 'done' && !!audio, `fed=${JSON.stringify(fed)} caption=${caption?.reveal} audio=${!!audio}`));

  const bad = probe.transcript.filter((i) => i.kind === 'sent' || (i.kind === 'notice' && i.level === 'error'));
  out.push(check('the send never went out: nothing committed after the window closed, no error', !!marks.afterCommitTime && bad.length === 0 && of(trace, 'fatal').length === 0, JSON.stringify(bad)));
  return out;
}

// ── finding 3 (+6: started on the inbox, +14): auto-pause ──────────────────────
export function checkAutoPause(run) {
  const { trace, dom, vendorLog, probe, marks } = run;
  const [idle, hidden] = of(trace, 'auto_pause');
  const open = of(trace, 'turn_request').find((r) => r.event === 'open');
  const out = [];
  out.push(check('voice mode starts on the inbox: header "Inbox", the opening turn carries no thread', !!open && open.focus?.threadId === undefined && dom.find((s) => s.title)?.title === 'inbox', `focus=${JSON.stringify(open?.focus)} title=${dom.find((s) => s.title)?.title}`));
  if (!idle) return [...out, check('the session pauses itself when idle', false, 'no auto_pause in the trace')];

  const lastActivity = trace.filter((e) => e.t < idle.t && (e.type === 'audio_stopped' || e.type === 'ready')).at(-1);
  const quiet = idle.t - (lastActivity?.t ?? 0);
  out.push(check(`nobody spoke for 3 s (setting) → the session paused itself after ${(quiet / 1000).toFixed(1)} s`, idle.reason === 'idle' && quiet >= 2900 && quiet <= 4500, `reason=${idle.reason} quiet=${Math.round(quiet)}`));

  const paused = dom.filter((s) => s.t > marks.idlePause + 300 && s.t < marks.quietEnd);
  const closes = (vendor) => vendorLog.filter((v) => v.vendor === vendor && v.event === 'close').length;
  out.push(
    check(
      'auto-pause is a real Pause: no live microphone track, both sockets closed, nothing reaches the recogniser',
      paused.length > 10 && paused.every((s) => s.audio?.micTracks === 0 && s.audio?.connections.stt === false && s.audio?.connections.tts === false) && closes('flux') >= 1 && closes('eleven') >= 1 && marks.micBytesWhilePaused === 0,
      `samples=${paused.length} micTracks=${[...new Set(paused.map((s) => s.audio?.micTracks))]} flux closes=${closes('flux')} eleven closes=${closes('eleven')} mic bytes while paused=${marks.micBytesWhilePaused}`,
    ),
  );

  const notices = probe.transcript.filter((i) => i.kind === 'notice').map((i) => i.text);
  out.push(
    check(
      'the chip says "Paused — tap to resume" and a line in the transcript says why',
      paused.every((s) => s.state === 'paused' && s.label === 'Paused — tap to resume') && notices.includes('Paused after 3 seconds of quiet — tap the mic to resume.'),
      `labels=${[...new Set(paused.map((s) => s.label))]} notices=${JSON.stringify(notices)}`,
    ),
  );

  const live = dom.filter((s) => s.t > marks.resumed && s.t < marks.hidden);
  const connects = (vendor) => vendorLog.filter((v) => v.vendor === vendor && v.event === 'connect').length;
  const opens = of(trace, 'turn_request').filter((r) => r.event === 'open').length;
  out.push(
    check(
      'ONE tap resumes: listening again on new connections with the mic open, and no second greeting',
      live.length > 3 && live.every((s) => s.state === 'listening' && s.audio?.micTracks === 1 && s.audio?.connections.stt && s.audio?.connections.tts) && connects('flux') === 2 && connects('eleven') === 2 && opens === 1,
      `samples=${live.length} states=${[...new Set(live.map((s) => s.state))]} flux connects=${connects('flux')} eleven connects=${connects('eleven')} greetings=${opens}`,
    ),
  );

  const hiddenFor = hidden ? hidden.t - marks.hidden : NaN;
  out.push(
    check(
      `a hidden tab pauses on its own, shorter limit (1.5 s here, 60 s in the app): paused ${(hiddenFor / 1000).toFixed(1)} s after the tab was hidden`,
      hidden?.reason === 'hidden' && hiddenFor >= 1400 && hiddenFor <= 2600 && probe.state === 'paused' && probe.audio.micTracks === 0 && notices.some((n) => /in the background — tap the mic to resume/.test(n)),
      `reason=${hidden?.reason} after=${Math.round(hiddenFor)} state=${probe.state} micTracks=${probe.audio.micTracks}`,
    ),
  );
  out.push(check('the mic-track invariant held on every pause (no leak had to be cleaned up)', of(trace, 'mic_leak').length === 0, JSON.stringify(of(trace, 'mic_leak'))));
  return out;
}

// ── findings 6 and 13: navigation ──────────────────────────────────────────────
export function checkInboxNavigation(run) {
  const { trace, dom, vendorLog, probe, marks } = run;
  const requests = of(trace, 'turn_request');
  const out = [];
  const before = dom.find((s) => s.title);
  const inInbox = dom.filter((s) => s.t > marks.inInbox && s.t < marks.byHand);
  const everywhere = dom.filter((s) => s.t > marks.inInbox);
  out.push(
    check(
      'the brain said navigate {inbox}: the thread closes and voice mode shows "Inbox"',
      before?.title === 'thread' && inInbox.length > 10 && inInbox.every((s) => s.title === 'inbox') && of(trace, 'event').some((e) => e.event === 'navigate'),
      `before=${before?.title} after=${[...new Set(inInbox.map((s) => s.title))]}`,
    ),
  );

  const states = of(trace, 'state').map((e) => e.state);
  const connects = (vendor) => vendorLog.filter((v) => v.vendor === vendor && v.event === 'connect').length;
  const closes = vendorLog.filter((v) => v.event === 'close').length;
  out.push(
    check(
      'the voice session survived it: same microphone, same sockets, never off or paused',
      !states.some((s) => s === 'idle' || s === 'paused' || s === 'error') && of(trace, 'ready').length === 1 && connects('flux') === 1 && connects('eleven') === 1 && closes === 0 && everywhere.every((s) => s.audio?.micTracks === 1 && s.audio?.connections.stt && s.audio?.connections.tts),
      `states=${[...new Set(states)]} ready=${of(trace, 'ready').length} flux=${connects('flux')} eleven=${connects('eleven')} closes=${closes} micTracks=${[...new Set(everywhere.map((s) => s.audio?.micTracks))]}`,
    ),
  );

  const line = dom.at(-1).items.find((i) => i.kind === 'assistant' && i.text === 'Back in the inbox. Two are unread.');
  out.push(check('its line is spoken to the end after the navigation', line?.reveal === 'done', `caption=${JSON.stringify(line)}`));

  const focusChanges = requests.filter((r) => r.event === 'focus_changed');
  const spoken = requests.filter((r) => r.text !== undefined);
  const first = focusChanges[0];
  const intro = dom.at(-1).items.find((i) => i.kind === 'assistant' && i.text === 'Parth Nikumbh, about Thanksgiving dinner.');
  out.push(
    check(
      'navigation the brain asked for is not reported back to it; a thread the user opens by hand is, and gets its intro',
      focusChanges.filter((r) => r.t < marks.byHand).length === 0 && first?.t >= marks.byHand && first.focus?.threadId === 't2' && intro?.reveal === 'done' && spoken[0]?.focus?.threadId === 't1' && spoken[1]?.text === 'Next.' && spoken[1].focus?.threadId === 't2',
      `focus_changed=${JSON.stringify(focusChanges.map((r) => [Math.round(r.t - marks.byHand), r.focus?.threadId]))} spoken=${JSON.stringify(spoken.map((r) => [r.text, r.focus?.threadId ?? null]))}`,
    ),
  );

  // Finding 13: "next" on the last thread changed nothing; its marker must not swallow the next navigation by hand.
  const noop = of(trace, 'event').filter((e) => e.event === 'navigate' && e.t > marks.byHand).length === 1 && dom.filter((s) => s.t > marks.noop && s.t < marks.byHandAgain).every((s) => s.title === 'thread');
  const again = focusChanges.filter((r) => r.t >= marks.byHandAgain);
  const klarna = dom.at(-1).items.find((i) => i.kind === 'assistant' && i.text === 'Klarna, a promotion.');
  out.push(
    check(
      'a navigation that changed nothing ("next" on the last thread) does not swallow the next one by hand: that thread is introduced too',
      noop && focusChanges.length === 2 && again.length === 1 && again[0].focus?.threadId === 't1' && probe.threadId === 't1' && klarna?.reveal === 'done',
      `noop=${noop} focus_changed=${JSON.stringify(focusChanges.map((r) => r.focus?.threadId))} thread=${probe.threadId} intro=${klarna?.reveal}`,
    ),
  );
  return out;
}
