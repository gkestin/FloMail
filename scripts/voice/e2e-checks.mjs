/**
 * Assertions for scripts/voice/e2e.mjs = the sync contract (docs/VOICE-V3.md §3).
 * Inputs per run: the engine trace (window.__voiceTrace), DOM samples taken every
 * 40 ms together with the audio positions (playback clock), the final probe, and
 * what the mock vendors saw. Every check returns { name, pass, detail }.
 */
import { voiceTiming } from './e2e-mocks.mjs';

const nonWs = (s) => (s || '').replace(/\s+/g, '').length;
const squash = (s) => (s || '').replace(/\s+/g, ' ').trim();
const of = (trace, type) => trace.filter((e) => e.type === type);
const check = (name, pass, detail = '') => ({ name, pass: !!pass, detail: pass ? '' : detail });

/** The first spoken turn: its final, its request, and the trace after it. */
function spokenTurn(trace, nth = 0) {
  const finals = trace.filter((e) => e.type === 'final' && e.source === 'voice' && e.send);
  const final = finals[nth];
  if (!final) return null;
  const finalIndex = trace.indexOf(final);
  const request = trace.slice(finalIndex).find((e) => e.type === 'turn_request' && e.text !== undefined);
  return { final, finalIndex, request, requestIndex: request ? trace.indexOf(request) : -1 };
}

const userItems = (sample) => sample.items.filter((i) => i.kind === 'user');
/** Agent text on screen: captions + read-aloud paragraphs (without the "— interrupted" marker). */
const agentText = (sample) =>
  sample.items
    .filter((i) => i.kind === 'assistant' || i.kind === 'reading')
    .map((i) => (i.kind === 'assistant' ? i.text : i.parts.map((p) => p.text.replace(/ — interrupted$/, '')).join(' ')))
    .join(' ');

// ── order: interim → final → (same text) request → events ─────────────────────
export function checkOrder(run, { live = false, expectText = 'Archive it.' } = {}) {
  const { trace, dom } = run;
  const turn = spokenTurn(trace);
  if (!turn) return [check('a spoken utterance became a turn', false, 'no final in the trace')];
  const out = [];

  const interimsBefore = trace.slice(0, turn.finalIndex).filter((e) => e.type === 'interim');
  const firstInterimDom = dom.find((s) => userItems(s).some((u) => u.interim === 'true' && u.text.trim()));
  const firstFinalDom = dom.find((s) => userItems(s).some((u) => u.interim === 'false'));
  out.push(
    check(
      'interim text is on screen before the final',
      interimsBefore.length > 0 && firstInterimDom && firstFinalDom && firstInterimDom.t < firstFinalDom.t,
      `interims before final: ${interimsBefore.length}; DOM interim at ${firstInterimDom?.t}, final at ${firstFinalDom?.t}`,
    ),
  );

  const lastUser = userItems(dom.at(-1)).at(-1 - (spokenCount(trace) - 1)) ?? userItems(dom.at(-1))[0];
  const firstUserFinal = firstFinalDom ? userItems(firstFinalDom).find((u) => u.interim === 'false') : null;
  out.push(
    check(
      'what is shown is what is sent (bubble text === turn request text)',
      turn.request && turn.request.text === turn.final.text && firstUserFinal && firstUserFinal.text === turn.request.text,
      `bubble ${JSON.stringify(firstUserFinal?.text)} final ${JSON.stringify(turn.final.text)} request ${JSON.stringify(turn.request?.text)}`,
    ),
  );
  void lastUser;

  // Nothing of the turn may be applied before the final user item exists.
  const firstEventIndex = trace.findIndex((e, i) => i > turn.finalIndex && e.type === 'event');
  const eventsWhileHearing = trace.slice(trace.indexOf(interimsBefore[0] ?? turn.final), turn.finalIndex).filter((e) => e.type === 'event' && !e.muted);
  const firstAgentDom = dom.find((s) => {
    const users = userItems(s);
    return users.length > 0 && s.items.slice(s.items.indexOf(users[0])).some((i) => i.kind === 'tool' || i.kind === 'action' || i.kind === 'assistant' || i.kind === 'reading');
  });
  const domOrderOk = firstAgentDom ? userItems(firstAgentDom)[0].interim === 'false' : false;
  const kinds = dom.at(-1).items.map((i) => i.kind);
  const u = kinds.indexOf('user');
  const sequenceOk = u >= 0 && ['tool', 'action', 'assistant'].every((k) => kinds.indexOf(k, u) > u) && kinds.indexOf('tool', u) < kinds.indexOf('action', u) && kinds.indexOf('action', u) < kinds.indexOf('assistant', u);
  out.push(
    check(
      'order: final utterance → request → tool chip → receipt → caption (one stream, arrival order)',
      turn.requestIndex > turn.finalIndex && firstEventIndex > turn.requestIndex && eventsWhileHearing.length === 0 && domOrderOk && sequenceOk,
      `final#${turn.finalIndex} request#${turn.requestIndex} firstEvent#${firstEventIndex} eventsWhileHearing=${eventsWhileHearing.length} domOrderOk=${domOrderOk} kinds=${kinds.join(',')}`,
    ),
  );

  out.push(check('the request leaves with the end-of-turn decision (≤ 50 ms)', turn.request && turn.request.t - turn.final.t <= 50, `${turn.request ? Math.round(turn.request.t - turn.final.t) : '?'} ms`));

  const states = of(trace, 'state').filter((e) => e.t >= (interimsBefore[0]?.t ?? turn.final.t) - 1).map((e) => e.state);
  const wanted = ['hearing', 'thinking', 'acting', 'speaking', 'listening'];
  let at = 0;
  for (const s of states) if (s === wanted[at]) at += 1;
  const domStates = new Set(dom.map((s) => s.state));
  out.push(check('state is always visible: hearing → thinking → acting → speaking → listening', at === wanted.length && wanted.every((s) => domStates.has(s)), `trace states: ${states.join('>')}; DOM saw: ${[...domStates].join(',')}`));

  if (live) out.push(check(`the recognizer heard the command (${JSON.stringify(turn.final.text)})`, /archive/i.test(turn.final.text), turn.final.text));
  else out.push(check(`transcript is the spoken words (${JSON.stringify(expectText)})`, turn.final.text === expectText, turn.final.text));
  return out;
}

function spokenCount(trace) {
  return trace.filter((e) => e.type === 'final' && e.source === 'voice').length;
}

// ── captions never ahead of audio ─────────────────────────────────────────────
/** Per utterance: every character the vendor will speak and when it starts (from the alignment the page received). */
function truthFromAlignment(trace) {
  const utterances = new Map();
  for (const e of of(trace, 'tts_audio')) {
    if (!e.alignment) continue;
    const u = utterances.get(e.utteranceId) ?? { chars: [], startMs: [] };
    u.chars.push(...e.alignment.chars);
    u.startMs.push(...e.alignment.startMs);
    utterances.set(e.utteranceId, u);
  }
  return utterances;
}

/**
 * No timestamps (Aura): the mock speaks with a known timing model, so the truth
 * is that model applied to exactly what the page asked it to say (`tts_feed`).
 */
function truthFromFeed(trace) {
  const text = new Map();
  for (const e of of(trace, 'tts_feed')) text.set(e.utteranceId, `${text.get(e.utteranceId) ?? ''}${e.text} `);
  const utterances = new Map();
  for (const [id, spoken] of text) {
    const timing = voiceTiming(spoken);
    utterances.set(id, { chars: timing.chars, startMs: timing.startMs });
  }
  return utterances;
}

/** Non-space characters the audio allows at `playedMs` (+tolerance), completing the word in progress. */
function allowedAt(truth, playedMs, toleranceMs) {
  let started = 0;
  while (started < truth.startMs.length && truth.startMs[started] <= playedMs + toleranceMs) started += 1;
  if (started === 0) return 0;
  let end = started;
  while (end < truth.chars.length && !/\s/.test(truth.chars[end - 1]) && !/\s/.test(truth.chars[end])) end += 1;
  return nonWs(truth.chars.slice(0, end).join(''));
}

export function checkCaptions(run, { alignment, live = false }) {
  const { dom, trace, probe } = run;
  const exact = alignment;
  // A real vendor without timestamps offers no ground truth for the middle of an utterance.
  if (live && !exact) return checkCaptionEdges(run);
  const truths = exact ? truthFromAlignment(trace) : truthFromFeed(trace);
  const toleranceMs = exact ? 25 : 200;
  const finished = new Set();
  const lastPosition = new Map();
  let worst = { ahead: -Infinity };
  let lagWorst = 0;
  let firstShown = null;
  let samples = 0;
  // An utterance the failed provider never delivered (no audio) allows nothing.
  const truthOf = (id, position) => (!exact && position && position.receivedMs === 0 ? { chars: [], startMs: [] } : truths.get(id));
  for (const sample of dom) {
    const positions = sample.audio?.positions ?? {};
    for (const id of lastPosition.keys()) if (!(id in positions)) finished.add(id);
    for (const [id, p] of Object.entries(positions)) lastPosition.set(id, p);
    let allowed = 0;
    let lagging = 0;
    let known = true;
    for (const id of new Set([...finished, ...Object.keys(positions)])) {
      const truth = truthOf(id, positions[id] ?? lastPosition.get(id));
      if (!truth) {
        known = false;
        continue;
      }
      if (finished.has(id) && !(id in positions)) {
        // Played to the end, or cut by a barge-in: what it reached is what may stay on screen.
        const last = lastPosition.get(id);
        const reached = last.playedMs >= last.receivedMs - 80 ? nonWs(truth.chars.join('')) : allowedAt(truth, last.playedMs, toleranceMs);
        allowed += reached;
        lagging += reached;
      } else {
        allowed += allowedAt(truth, positions[id].playedMs, toleranceMs);
        lagging += allowedAt(truth, positions[id].playedMs - 700, 0);
      }
    }
    if (!known) continue;
    const shown = nonWs(agentText(sample));
    if (shown > 0 && firstShown === null) firstShown = { t: sample.t, played: Object.values(positions).some((p) => p.playedMs > 0) || finished.size > 0 };
    samples += 1;
    if (shown - allowed > worst.ahead) worst = { ahead: shown - allowed, t: Math.round(sample.t), shown, allowed };
    lagWorst = Math.max(lagWorst, lagging - shown);
  }
  const transcript = probe.transcript.filter((i) => i.kind === 'assistant' || i.kind === 'reading');
  const fullText = transcript.map((i) => (i.kind === 'assistant' ? i.text : i.parts.join(' '))).join(' ');
  const interrupted = Object.values(probe.reveals).some((r) => r.status === 'interrupted');
  const out = [
    check(
      `captions never run ahead of the audio (${exact ? 'vendor alignment' : 'no timestamps: within 200 ms + the word being spoken'}; ${samples} samples)`,
      samples > 20 && worst.ahead <= 0,
      `worst: ${worst.shown} chars shown when the audio allowed ${worst.allowed} at t=${worst.t}`,
    ),
    check('nothing of a reply is shown before its audio starts', firstShown && firstShown.played, JSON.stringify(firstShown)),
    check(`captions keep up with the voice (never more than ${exact ? '0.7 s' : '0.7 s + estimate'} behind)`, lagWorst <= (exact ? 12 : 40), `fell ${lagWorst} characters behind`),
  ];
  if (!interrupted) {
    out.push(check('when the audio ends the full text is on screen', nonWs(agentText(dom.at(-1))) === nonWs(fullText), `${nonWs(agentText(dom.at(-1)))} of ${nonWs(fullText)} characters shown`));
    const readingOrder = dom.every((s) => s.items.filter((i) => i.kind === 'reading').every((r) => r.parts.filter((p) => p.reveal === 'speaking').length <= 1));
    const sawReading = dom.some((s) => s.items.some((i) => i.kind === 'reading' && i.parts.some((p) => p.reveal === 'speaking')));
    out.push(check('read-aloud follows the audio one paragraph at a time', readingOrder && sawReading, `one-at-a-time=${readingOrder} sawReading=${sawReading}`));
  }
  return out;
}

/** What can be asserted without per-character truth: nothing before the audio, everything after it. */
function checkCaptionEdges(run) {
  const { dom, trace, probe } = run;
  const firstAudio = trace.find((e) => e.type === 'audio_started');
  const firstShown = dom.find((s) => nonWs(agentText(s)) > 0);
  const transcript = probe.transcript.filter((i) => i.kind === 'assistant' || i.kind === 'reading');
  const fullText = transcript.map((i) => (i.kind === 'assistant' ? i.text : i.parts.join(' '))).join(' ');
  return [
    check('nothing of a reply is shown before its audio starts', !!firstAudio && !!firstShown && firstShown.t >= firstAudio.t - 60, `first caption at ${firstShown?.t}, first audio at ${firstAudio?.t}`),
    check('when the audio ends the full text is on screen', nonWs(agentText(dom.at(-1))) === nonWs(fullText), `${nonWs(agentText(dom.at(-1)))} of ${nonWs(fullText)} characters shown`),
  ];
}

// ── metrics ───────────────────────────────────────────────────────────────────
export function checkMetrics(run) {
  const { trace, timings } = run;
  const turn = spokenTurn(trace);
  const last = of(trace, 'metrics')
    .filter((e) => e.client.turnId === turn?.request?.turnId)
    .at(-1);
  const c = last?.client ?? {};
  const numbers = ['requestMs', 'firstEventMs', 'firstTextMs', 'firstAudioMs'].every((k) => Number.isFinite(c[k]));
  const ordered = numbers && c.requestMs <= c.firstEventMs && c.firstEventMs <= c.firstTextMs && c.firstTextMs <= c.firstAudioMs;
  const openRequest = trace.find((e) => e.type === 'turn_request' && e.event === 'open');
  return [
    check('every turn is measured: heard→sent, first event, first text, first audio, providers', numbers && ordered && c.sttProvider && c.ttsProvider && Number.isFinite(c.utteranceMs), JSON.stringify(c)),
    check('the latency line is on screen', /heard→sent \d+ ms · first event \d+ ms · first audio \d+ ms/.test(timings || ''), String(timings)),
    check("the previous turn's client timings ride on the next request (voice.client)", turn?.request?.voice?.client?.turnId === openRequest?.turnId && !!openRequest, JSON.stringify(turn?.request?.voice?.client)),
    check('server timings arrive as turn_metrics', !!last?.server && last.server.path === 'model', JSON.stringify(last?.server)),
  ];
}

// ── barge-in ──────────────────────────────────────────────────────────────────
/**
 * `twoCommits`: the recogniser must deliver "Stop." and "Skip this one." as two
 * finals (Scribe does, live): the first is handled locally, the second is the turn.
 * Either shape is accepted everywhere else — what matters is that the words that
 * are SENT are exactly the words that were finalized for sending.
 */
export function checkBargeIn(run, { live = false, twoCommits = false }) {
  const { trace, dom, probe } = run;
  const barge = trace.find((e) => e.type === 'barge_in' && (e.reason === 'stopword' || e.reason === 'voice'));
  if (!barge) return [check('the user interrupted the agent by voice', false, 'no barge_in in the trace')];
  const bargeIndex = trace.indexOf(barge);
  const heard = trace.slice(0, bargeIndex).findLast((e) => e.type === 'stt_interim' || e.type === 'stt_final');
  const stopped = trace.slice(bargeIndex).find((e) => e.type === 'audio_stopped');
  const sinceHeard = trace.slice(trace.indexOf(heard));
  const out = [];
  out.push(check('the agent was speaking when the user spoke', of(trace, 'state').filter((e) => e.t < barge.t).at(-1)?.state === 'speaking', `state before: ${of(trace, 'state').filter((e) => e.t < barge.t).at(-1)?.state}`));

  const ms = stopped && heard ? stopped.t - heard.t : Infinity;
  // Independent of the engine's own bookkeeping: the playback clock stops advancing.
  const after = dom.filter((s) => s.t > barge.t + 250 && s.t < barge.t + 1500);
  const cancelledIds = Object.keys(dom.findLast((s) => s.t <= barge.t)?.audio?.positions ?? {});
  const frozen = cancelledIds.every((id) => {
    const values = after.map((s) => s.audio?.positions?.[id]?.playedMs).filter((v) => v !== undefined);
    return values.every((v) => v === values[0]);
  });
  const silent = after.length > 5 && after.every((s) => s.audio?.playing === false);
  out.push(check(`barge-in stops playback within 250 ms of the words arriving (${Number.isFinite(ms) ? Math.round(ms) : '?'} ms)`, ms <= 250 && frozen && silent, `stopped after ${ms} ms; clock frozen=${frozen}; silent=${silent} (${after.length} samples)`));

  if (!live) out.push(check('"stop" acts on the INTERIM text', barge.reason === 'stopword' && heard?.type === 'stt_interim', `reason=${barge.reason} trigger=${heard?.type} ${JSON.stringify(heard?.text)}`));

  // The caption is cut to what was heard and marked.
  const end = dom.at(-1);
  const cut = Object.entries(probe.reveals).filter(([, r]) => r.status === 'interrupted');
  const marked = end.items.some((i) => i.interrupted || i.parts.some((p) => / — interrupted$/.test(p.text)));
  const transcript = Object.fromEntries(probe.transcript.filter((i) => i.kind === 'assistant').map((i) => [i.id, i.text]));
  const cutCaption = end.items.find((i) => i.kind === 'assistant' && i.reveal === 'interrupted');
  const isPrefix = cutCaption ? (transcript[cutCaption.id] || '').startsWith(cutCaption.text) && cutCaption.text.length < (transcript[cutCaption.id] || '').length : marked;
  out.push(check('the caption is cut to what was spoken and marked "— interrupted"', cut.length > 0 && marked && isPrefix, `interrupted reveals=${cut.length} marked=${marked} prefix=${isPrefix} caption=${JSON.stringify(cutCaption?.text)}`));

  const next = trace.slice(bargeIndex).find((e) => e.type === 'turn_request');
  // Flux ends the turn once ("Stop. Skip this one."). Scribe commits twice: "Stop." is answered
  // locally (no turn), "Skip this one." is the turn.
  const finals = trace.slice(bargeIndex).filter((e) => e.type === 'final' && e.source === 'voice');
  const final = finals.find((e) => e.send);
  const local = final ? finals.slice(0, finals.indexOf(final)) : finals;
  const heardAll = squash([...local, ...(final ? [final] : [])].map((e) => e.text).join(' '));
  const shownOfCutTurn = squash(
    end.items
      .filter((i) => (i.kind === 'assistant' && i.reveal !== 'static') || i.kind === 'reading')
      .filter((i) => i.kind === 'reading' || i.reveal === 'interrupted' || i.reveal === 'done')
      .slice(1) // the greeting belongs to the opening turn
      .map((i) => (i.kind === 'assistant' ? i.text : i.parts.map((p) => p.text.replace(/ — interrupted$/, '')).join(' ')))
      .join(' '),
  );
  const spoken = squash(next?.voice?.interrupted?.spokenText);
  out.push(
    check(
      'the next turn tells the brain what was actually heard (voice.interrupted.spokenText === the cut captions)',
      !!next && spoken.length > 0 && spoken === squash(barge.spokenText) && shownOfCutTurn.startsWith(spoken.slice(0, 40)),
      `spokenText=${JSON.stringify(spoken.slice(0, 80))} shown=${JSON.stringify(shownOfCutTurn.slice(0, 80))}`,
    ),
  );
  out.push(
    check(
      `the interrupting words become the next turn, verbatim${local.length ? ` ("${local.map((e) => e.text).join(' ')}" handled locally, "${final?.text}" sent)` : ''}`,
      !!next && !!final && next.text === final.text && local.every((e) => !e.send) && (live || heardAll === 'Stop. Skip this one.') && (!twoCommits || (local.length === 1 && local[0].text === 'Stop.' && final.text === 'Skip this one.')),
      `finals=${JSON.stringify(finals.map((e) => [e.text, e.send]))} request=${JSON.stringify(next?.text)}`,
    ),
  );

  // The turn in flight was aborted client-side: none of its later words reach the screen or the speaker.
  const aborted = sinceHeard.find((e) => e.type === 'turn_end');
  const lateSpeech = trace.slice(bargeIndex, next ? trace.indexOf(next) : undefined).filter((e) => e.type === 'event' && !e.muted && (e.event === 'assistant_text' || e.event === 'speak'));
  const neverShown = !end.items.some((i) => /MUST-NOT-APPEAR/.test(i.text) || i.parts.some((p) => /MUST-NOT-APPEAR/.test(p.text)));
  out.push(check('the turn in flight is aborted; nothing more of it is shown or spoken', aborted?.outcome === 'aborted' && lateSpeech.length === 0 && neverShown, `turn_end=${aborted?.outcome} lateSpeech=${lateSpeech.length} neverShown=${neverShown}`));

  const captions = live && probe.tts !== 'elevenlabs' ? [] : checkCaptions(run, { alignment: probe.tts === 'elevenlabs', live }).slice(0, 1);
  return [...out, ...captions];
}

// ── screen reader output ───────────────────────────────────────────────────────
/** One status region; the transcript is not live; the announcer only ever holds final, unspoken items. */
export function checkA11y(run) {
  const { dom, a11y, probe } = run;
  const regions = new Set(dom.map((s) => s.statusRegions));
  const interims = new Set(dom.flatMap((s) => s.items.filter((i) => i.kind === 'user').map((i) => i.text.trim())));
  const captions = probe.transcript.filter((i) => i.kind === 'assistant').map((i) => i.text);
  const announced = [...new Set(dom.map((s) => (s.announce ?? '').trim()).filter(Boolean))];
  const allowed = new Set(probe.transcript.filter((i) => i.kind === 'action' || i.kind === 'notice').map((i) => (i.kind === 'action' ? i.label : i.text)));
  const leaked = announced.filter((text) => !allowed.has(text) || interims.has(text) || captions.includes(text));
  return [
    check(
      'screen reader: ONE status region, the transcript is not live, only final unspoken items are announced (never interim words or captions)',
      regions.size === 1 && regions.has(1) && a11y?.transcriptLive === 'off' && a11y?.transcriptRelevant === null && a11y?.announcerLive === 'polite' && announced.length >= 1 && leaked.length === 0,
      `status regions=${[...regions]} transcript aria-live=${a11y?.transcriptLive} aria-relevant=${a11y?.transcriptRelevant} announced=${JSON.stringify(announced)} leaked=${JSON.stringify(leaked)}`,
    ),
  ];
}

// ── provider fallback ─────────────────────────────────────────────────────────
export function checkFallback(run, { kind, from, to, notice }) {
  const { trace, dom, probe } = run;
  const sw = trace.find((e) => e.type === 'provider_switch' && e.kind === kind);
  const retry = trace.find((e) => e.type === 'grant_request' && (e.exclude?.[kind] ?? []).includes(from));
  const notices = dom.at(-1).items.filter((i) => i.kind === 'notice').map((i) => i.text);
  const spoke = trace.some((e) => e.type === 'audio_started' && e.t > (sw?.t ?? Infinity));
  return [
    check(`${from} fails → the client asks again with exclude and switches to ${to}`, sw?.from === from && sw?.to === to && !!retry && probe[kind] === to, `switch=${JSON.stringify(sw)} retry=${!!retry} now=${probe[kind]}`),
    check('the fallback is announced once on screen', notices.filter((n) => notice.test(n)).length === 1, JSON.stringify(notices)),
    check('the session keeps working on the fallback provider', spoke && trace.some((e) => e.type === 'final' && e.send), `audio after switch=${spoke}`),
  ];
}

// ── controls ──────────────────────────────────────────────────────────────────
export function checkControls(run) {
  const { trace, dom, marks, vendorLog, probe } = run;
  const requests = of(trace, 'turn_request');
  const typed = trace.filter((e) => e.type === 'final' && e.source === 'typed');
  const out = [];
  out.push(check('a typed turn goes through the same stream and is spoken', typed.length === 2 && requests[1]?.text === 'Summarize this one' && trace.some((e) => e.type === 'audio_started' && e.t > typed[0].t), `typed=${typed.length} request=${JSON.stringify(requests[1]?.text)}`));

  const tap = trace.find((e) => e.type === 'barge_in' && e.reason === 'tap');
  const stopped = tap ? trace.slice(trace.indexOf(tap)).find((e) => e.type === 'audio_stopped') : null;
  const cut = dom.find((s) => s.t > (marks.tap ?? Infinity) && s.items.some((i) => i.interrupted));
  out.push(check('tapping the mic while the agent speaks interrupts it (audio stops, caption cut)', !!tap && !!stopped && stopped.t - marks.tap <= 250 && !!cut && tap.cut === true, `tap→stop ${stopped && marks.tap ? Math.round(stopped.t - marks.tap) : '?'} ms cut=${!!cut}`));

  const afterPause = dom.filter((s) => s.t > marks.pause + 400 && s.t < marks.resume);
  const fluxClosed = vendorLog.filter((v) => v.vendor === 'flux' && v.event === 'connect').length === 2; // one before the pause, one after the resume
  const audioWhilePaused = trace.filter((e) => e.type === 'tts_audio' && e.t > marks.pause && e.t < marks.resume).length;
  out.push(check('Pause closes the mic and the sockets; the chip says so', afterPause.length > 5 && afterPause.every((s) => s.state === 'paused') && fluxClosed && audioWhilePaused === 0, `paused samples=${afterPause.length} states=${[...new Set(afterPause.map((s) => s.state))]} fluxConnects=${vendorLog.filter((v) => v.vendor === 'flux' && v.event === 'connect').length} audio=${audioWhilePaused}`));

  const beforeResume = dom.findLast((s) => s.t < marks.resume);
  const reply = probe.transcript.filter((i) => i.kind === 'assistant').at(-1)?.text ?? '';
  const shownWhilePaused = beforeResume ? beforeResume.items.filter((i) => i.kind === 'assistant').at(-1)?.text : '';
  out.push(check('a typed turn while paused is answered as text (no audio, full caption at once)', requests[2]?.text === 'And the next one' && reply.length > 0 && shownWhilePaused === reply, `request=${JSON.stringify(requests[2]?.text)} shown=${JSON.stringify((shownWhilePaused || '').slice(0, 40))}`));

  const opens = requests.filter((r) => r.event === 'open').length;
  out.push(check('Resume reconnects and listens again, without a second greeting', of(trace, 'ready').length === 2 && opens === 1 && probe.state === 'listening', `ready=${of(trace, 'ready').length} opens=${opens} state=${probe.state}`));
  return out;
}
