/**
 * providers.ts + links.ts (grants, retries, fallback order, notices, recovery), metrics.ts,
 * turn-runner.ts (order, interruption, timeouts), idle.ts, nav-markers.ts, timeout.ts,
 * and the reducer's voice parts.
 */

const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeAdapter(provider, { failConnect, hasAlignment = false } = {}) {
  const listeners = {};
  const adapter = {
    provider,
    needsAudio: true,
    fullDuplex: true,
    hasAlignment,
    ready: false,
    closed: false,
    connect: async () => {
      if (failConnect) throw Object.assign(new Error(failConnect), { kind: 'unavailable' });
      adapter.ready = true;
    },
    on: (type, fn) => {
      (listeners[type] ??= []).push(fn);
      return () => (listeners[type] = listeners[type].filter((f) => f !== fn));
    },
    emit: (type, payload) => (listeners[type] ?? []).forEach((fn) => fn(payload)),
    close: () => {
      adapter.closed = true;
      adapter.ready = false;
    },
    sendAudio() {},
    forceEndOfTurn() {},
    beginUtterance() {},
    speak() {},
    endUtterance() {},
    cancel() {},
  };
  return adapter;
}

export async function run({ test, load, assert }) {
  const providers = await load('src/lib/voice/providers.ts');
  const { ProviderLinks, reasonOf } = await load('src/lib/voice/links.ts');
  const contract = await load('src/lib/voice/contract.ts');
  const { TurnMetricsRecorder, formatTimings } = await load('src/lib/voice/metrics.ts');
  const { TurnRunner, TURN_TIMEOUT_ERROR } = await load('src/lib/voice/turn-runner.ts');
  const { IdleWatch, autoPauseNotice } = await load('src/lib/voice/idle.ts');
  const { NavMarkers, NAV_MARKER_GRACE_MS, ANY_THREAD, NO_THREAD } = await load('src/lib/voice/nav-markers.ts');
  const { withTimeout } = await load('src/lib/voice/timeout.ts');
  const vm = await load('src/lib/agent/view-model.ts');
  const settings = await load('src/lib/voice-settings.ts');

  const prefs = { stt: 'auto', tts: 'auto', elevenLabsVoice: 'EL_VOICE', deepgramVoice: 'aura-2-thalia-en', speed: 1.1, voiceInterrupt: true, reflex: true, idlePauseMs: 300_000 };
  const sttGrant = (provider) => (provider === 'webspeech' ? { provider, lang: 'en-US' } : { provider, token: 't', expiresAt: Date.now() + 60_000, url: 'wss://x', model: 'm', eotThreshold: 0.6, eotTimeoutMs: 3000, vadSilenceSecs: 0.6, keyterms: [] });
  const ttsGrant = (provider, expiresIn = 15 * 60_000) => (provider === 'webspeech' ? { provider, lang: 'en-US' } : { provider, token: 't', expiresAt: Date.now() + expiresIn, url: 'wss://x', model: 'm', voiceId: 'v', sampleRate: 24000 });

  /** A token route that serves the first non-excluded provider of each order, like the server. */
  function server(order = { stt: ['deepgram-flux', 'elevenlabs-scribe'], tts: ['elevenlabs', 'deepgram-aura'] }) {
    const requests = [];
    const fetchGrants = async (request) => {
      requests.push(structuredClone(request));
      const s = order.stt.find((p) => !(request.exclude?.stt ?? []).includes(p));
      const t = order.tts.find((p) => !(request.exclude?.tts ?? []).includes(p));
      return { available: order, ...(request.want.includes('stt') && s ? { stt: sttGrant(s) } : {}), ...(request.want.includes('tts') && t ? { tts: ttsGrant(t) } : {}) };
    };
    return { requests, fetchGrants };
  }
  const broker = (fetchGrants, local = { stt: true, tts: true, lang: 'en-US' }, p = prefs) =>
    new providers.GrantBroker({ fetchGrants, sessionId: 'voice:1', prefs: () => p, threadId: () => 't1', local: () => local, now: () => Date.now(), sleep: async () => undefined });

  // ── provider order / grants ───────────────────────────────────────────────
  await test('provider order: Scribe → Flux → browser; ElevenLabs → Aura → system; excluded and unavailable ones are skipped', () => {
    assert.deepEqual([...contract.STT_PROVIDER_ORDER], ['elevenlabs-scribe', 'deepgram-flux', 'webspeech']);
    assert.deepEqual([...contract.TTS_PROVIDER_ORDER], ['elevenlabs', 'deepgram-aura', 'webspeech']);
    assert.equal(providers.nextProvider(contract.STT_PROVIDER_ORDER, new Set()), 'elevenlabs-scribe');
    assert.equal(providers.nextProvider(contract.STT_PROVIDER_ORDER, new Set(['elevenlabs-scribe'])), 'deepgram-flux');
    assert.equal(providers.nextProvider(contract.TTS_PROVIDER_ORDER, new Set(['elevenlabs']), ['elevenlabs', 'webspeech']), 'webspeech');
    assert.equal(providers.nextProvider(contract.TTS_PROVIDER_ORDER, new Set(['elevenlabs', 'deepgram-aura', 'webspeech'])), null);
  });

  await test('token request: session, thread, preferences; the voice follows the provider that will speak', async () => {
    const s = server();
    const b = broker(s.fetchGrants);
    const first = await b.request(['stt', 'tts']);
    assert.equal(first.stt.provider, 'deepgram-flux');
    assert.equal(first.tts.provider, 'elevenlabs');
    assert.deepEqual(s.requests[0], { sessionId: 'voice:1', want: ['stt', 'tts'], prefer: { stt: 'auto', tts: 'auto', ttsVoice: 'EL_VOICE', ttsSpeed: 1.1 }, threadId: 't1' });
    b.exclude('tts', 'elevenlabs');
    const second = await b.request(['tts']);
    assert.equal(second.tts.provider, 'deepgram-aura');
    assert.deepEqual(s.requests[1].exclude, { stt: [], tts: ['elevenlabs'] });
    assert.equal(s.requests[1].prefer.ttsVoice, 'aura-2-thalia-en');
    assert.equal(providers.ttsVoiceFor({ ...prefs, tts: 'deepgram-aura' }, new Set()), 'aura-2-thalia-en');
    assert.equal(providers.ttsVoiceFor({ ...prefs, tts: 'webspeech' }, new Set()), undefined);
  });

  await test('token route down or empty: the browser\'s own speech is the last resort (and only if it exists)', async () => {
    const down = broker(async () => {
      throw new Error('503');
    });
    const r = await down.request(['stt', 'tts']);
    assert.deepEqual(r.stt, { provider: 'webspeech', lang: 'en-US' });
    assert.deepEqual(r.tts, { provider: 'webspeech', lang: 'en-US', rate: 1.1 });
    assert.equal(r.routeError, '503');
    const none = broker(async () => ({ available: { stt: [], tts: [] } }), { stt: false, tts: false, lang: 'en-US' });
    assert.deepEqual(await none.request(['stt', 'tts']), { notes: [], routeError: undefined, stt: undefined, tts: undefined });
    // A server that ignores `exclude` cannot hand a failed provider back.
    const stubborn = broker(async () => ({ available: { stt: ['deepgram-flux'], tts: [] }, stt: sttGrant('deepgram-flux') }));
    stubborn.exclude('stt', 'deepgram-flux');
    assert.equal((await stubborn.request(['stt'])).stt.provider, 'webspeech');
  });

  // Reviewer finding 10: a failed token fetch is retried before the browser's own speech takes over.
  await test('token route: 3 tries with backoff, each retry flagged so the transport refreshes the ID token; success on a retry is not an error', async () => {
    const calls = [];
    const sleeps = [];
    const flaky = (failures) =>
      new providers.GrantBroker({
        fetchGrants: async (request, attempt) => {
          calls.push(attempt);
          if (calls.length <= failures) throw new Error('401 token expired');
          return { available: { stt: ['deepgram-flux'], tts: ['elevenlabs'] }, stt: sttGrant('deepgram-flux'), tts: ttsGrant('elevenlabs') };
        },
        sessionId: 'voice:1',
        prefs: () => prefs,
        threadId: () => undefined,
        local: () => ({ stt: true, tts: true, lang: 'en-US' }),
        now: () => Date.now(),
        sleep: async (ms) => void sleeps.push(ms),
      });
    const once = await flaky(1).request(['stt', 'tts']);
    assert.deepEqual(calls, [0, 1]); // attempt 1 = "refresh the ID token first"
    assert.deepEqual(sleeps, [300]);
    assert.equal(once.routeError, undefined);
    assert.equal(once.stt.provider, 'deepgram-flux');
    assert.equal(once.tts.provider, 'elevenlabs');

    calls.length = 0;
    sleeps.length = 0;
    const down = await flaky(99).request(['stt', 'tts']);
    assert.deepEqual(calls, [0, 1, 2]);
    assert.deepEqual(sleeps, [300, 900]);
    assert.equal(down.routeError, '401 token expired'); // …and only then the local fallback, flagged
    assert.equal(down.stt.provider, 'webspeech');
    assert.equal(providers.ROUTE_TRIES, 3);

    calls.length = 0;
    await flaky(99).request(['stt'], 1); // the background probe asks once
    assert.deepEqual(calls, [0]);
  });

  await test('spare TTS grant: pre-minted only for long-lived tokens, single use, dropped when the voice changes', async () => {
    const s = server();
    let current = { ...prefs };
    const b = new providers.GrantBroker({ fetchGrants: s.fetchGrants, sessionId: 'voice:1', prefs: () => current, threadId: () => undefined, local: () => ({ stt: true, tts: true, lang: 'en-US' }), now: () => Date.now() });
    b.premintTts(ttsGrant('deepgram-aura', 60_000)); // a 60 s JWT is not worth holding
    await tick();
    assert.equal(s.requests.length, 0);
    b.premintTts(ttsGrant('elevenlabs'));
    await tick();
    assert.equal(s.requests.length, 1);
    assert.equal(b.takeSpareTts().provider, 'elevenlabs');
    assert.equal(b.takeSpareTts(), null);
    b.premintTts(ttsGrant('elevenlabs'));
    await tick();
    current = { ...prefs, elevenLabsVoice: 'OTHER' };
    assert.equal(b.takeSpareTts(), null);
  });

  // ── links: connect, fall back, announce once ──────────────────────────────
  function links({ order, fail = {}, route } = {}) {
    const s = server(order);
    // `route.down`: the token route itself fails (finding 10).
    const fetchGrants = async (request, attempt) => {
      if (route?.down) {
        s.requests.push({ failed: true, want: request.want, attempt });
        throw new Error('Failed to fetch');
      }
      return s.fetchGrants(request);
    };
    const session = { owed: false, idle: true };
    const log = [];
    const created = [];
    const make = (grant) => {
      const adapter = fakeAdapter(grant.provider, { failConnect: fail[grant.provider], hasAlignment: grant.provider === 'elevenlabs' });
      created.push(adapter);
      return adapter;
    };
    const handler = (name) => (...args) => log.push([name, ...args.map((a) => (a && a.provider ? a.provider : a))]);
    const l = new ProviderLinks({
      broker: broker(fetchGrants),
      trace: () => undefined,
      createStt: make,
      createTts: make,
      handlers: {
        ...Object.fromEntries(['sttInterim', 'sttEndOfTurn', 'sttReplaced', 'sttReady', 'sttFailed', 'ttsAudio', 'ttsMark', 'ttsUtteranceDone', 'ttsLost', 'ttsReady', 'ttsSilent', 'notice'].map((n) => [n, handler(n)])),
        speechOwed: () => session.owed,
        idle: () => session.idle,
      },
    });
    return { l, log, created, requests: s.requests, session };
  }

  await test('links: both providers connect from one grant request', async () => {
    const { l, log, requests } = links();
    await l.open();
    assert.equal(requests.length, 2); // stt+tts, then the background spare TTS grant
    assert.deepEqual(requests[0].want, ['stt', 'tts']);
    assert.equal(l.stt.provider, 'deepgram-flux');
    assert.equal(l.tts.provider, 'elevenlabs');
    assert.deepEqual(log.filter((e) => e[0].endsWith('Ready')).map((e) => [e[0], e[1]]), [['sttReady', 'deepgram-flux'], ['ttsReady', 'elevenlabs']]);
  });

  await test('links: ElevenLabs unavailable mid-session (payment_required) → Aura, speech re-fed, one notice', async () => {
    const { l, log, created, requests } = links();
    await l.open();
    const el = created.find((a) => a.provider === 'elevenlabs');
    el.emit('error', { kind: 'unavailable', message: 'ElevenLabs voice: payment_required' });
    el.emit('error', { kind: 'unavailable', message: 'ElevenLabs voice: payment_required' });
    await tick();
    await tick();
    assert.equal(l.tts.provider, 'deepgram-aura');
    assert.equal(el.closed, true);
    assert.deepEqual(requests.at(-1).exclude, { stt: [], tts: ['elevenlabs'] });
    assert.equal(log.filter((e) => e[0] === 'ttsLost').length, 1);
    const notices = log.filter((e) => e[0] === 'notice');
    assert.deepEqual(notices, [['notice', 'tts:elevenlabs', "ElevenLabs voice isn't available (payment required) — speaking with Deepgram instead."]]);
  });

  await test('links: every vendor refuses → browser speech, each step announced; nothing at all → STT failure + captions only', async () => {
    const all = links({ fail: { 'deepgram-flux': 'Could not connect to Deepgram speech recognition', 'elevenlabs-scribe': 'quota_exceeded', elevenlabs: 'payment_required', 'deepgram-aura': 'Deepgram voice did not answer' } });
    await all.l.open();
    assert.equal(all.l.stt.provider, 'webspeech');
    assert.equal(all.l.tts.provider, 'webspeech');
    assert.deepEqual(all.log.filter((e) => e[0] === 'notice').map((e) => e[2]), [
      "Deepgram Flux isn't available (connection failed) — listening with ElevenLabs Scribe instead.",
      "ElevenLabs voice isn't available (payment required) — speaking with Deepgram instead.",
      "ElevenLabs Scribe isn't available (quota used up) — listening with the browser's speech recognition instead.",
      "Deepgram voice isn't available (connection failed) — speaking with the system voice instead.",
    ]);
    const none = links({ order: { stt: [], tts: [] }, fail: { webspeech: 'This browser has no speech recognition.' } });
    await none.l.open();
    assert.equal(none.l.stt, null);
    assert.ok(none.log.some((e) => e[0] === 'sttFailed'));
    assert.ok(none.log.some((e) => e[0] === 'ttsSilent'));
  });

  await test('links: a dropped STT socket reconnects with a fresh grant; one that keeps dropping is replaced', async () => {
    const { l, log, created, requests } = links();
    await l.open();
    const before = requests.length;
    created.find((a) => a.provider === 'deepgram-flux').emit('close', { code: 1006, expected: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(l.stt.provider, 'deepgram-flux');
    assert.notEqual(l.stt, created[0]);
    assert.equal(requests.length, before + 1);
    assert.equal(log.filter((e) => e[0] === 'sttReplaced').length, 1);
    l.stt.emit('close', { code: 1006, expected: false }); // second quick drop → treat the provider as unavailable
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(l.stt.provider, 'elevenlabs-scribe');
    assert.equal(log.filter((e) => e[0] === 'notice').length, 1);
    l.close();
    assert.equal(l.stt, null);
    assert.equal(l.tts, null);
  });

  // Reviewer finding 4: a lost voice connection is replaced at once while speech is owed.
  await test('links: TTS socket lost → the loss is reported first; reconnect immediately when speech is owed, lazily otherwise', async () => {
    const quiet = links();
    await quiet.l.open();
    await tick();
    const first = quiet.created.find((a) => a.provider === 'elevenlabs');
    first.emit('close', { code: 1006, expected: false }); // idle timeout after a reply: nobody is waiting
    await tick();
    assert.equal(quiet.l.tts, null);
    assert.equal(quiet.log.filter((e) => e[0] === 'ttsLost').length, 1);
    assert.equal(quiet.created.filter((a) => a.provider === 'elevenlabs').length, 1);
    await quiet.l.ensureTts(); // the user starts talking → reopened with the pre-minted grant
    assert.equal(quiet.l.tts.provider, 'elevenlabs');

    const owed = links();
    await owed.l.open();
    await tick();
    owed.session.owed = true; // mid-reply
    const dying = owed.created.find((a) => a.provider === 'elevenlabs');
    owed.log.length = 0;
    dying.emit('close', { code: 1006, expected: false });
    await tick();
    await tick();
    assert.deepEqual(owed.log.filter((e) => e[0] === 'ttsLost' || e[0] === 'ttsReady').map((e) => e[0]), ['ttsLost', 'ttsReady']);
    assert.notEqual(owed.l.tts, dying);
    assert.equal(owed.l.tts.ready, true);
    assert.equal(dying.closed, true);
    assert.deepEqual(owed.log.filter((e) => e[0] === 'notice'), []); // same provider: nothing to announce
  });

  await test('links: one TTS connect at a time — ensureTts during open() joins it instead of opening a second socket', async () => {
    const { l, created } = links();
    const opening = l.open();
    const joined = l.ensureTts(); // the greeting is already waiting for a voice
    await Promise.all([opening, joined]);
    assert.equal(created.filter((a) => a.provider === 'elevenlabs').length, 1);
    assert.equal(l.tts.ready, true);
  });

  // Reviewer finding 10: the route failing is never silent, and the session goes back to the server's providers.
  await test('links: token route down → browser speech WITH a notice; asked again in the background; back to the vendors between turns', async () => {
    const route = { down: true };
    const x = links({ route });
    await x.l.open();
    assert.equal(x.l.stt.provider, 'webspeech');
    assert.equal(x.l.tts.provider, 'webspeech');
    assert.equal(x.l.degraded, true);
    assert.deepEqual(x.requests.map((r) => r.attempt), [0, 1, 2]); // three tries before giving in
    assert.deepEqual(x.log.filter((e) => e[0] === 'notice').map((e) => e[2]), ["Voice services couldn't be reached (connection failed) — using this browser's own speech for now."]);

    // still down: nothing changes, no second notice
    await x.l.recover();
    assert.equal(x.l.stt.provider, 'webspeech');
    assert.equal(x.log.filter((e) => e[0] === 'notice').length, 1);

    // the route is back, but a turn is in flight: providers are not swapped under it
    route.down = false;
    x.session.idle = false;
    const before = x.requests.length;
    await x.l.recover();
    assert.equal(x.l.stt.provider, 'webspeech');
    assert.equal(x.requests.length, before, 'no grant is minted while it cannot be used');
    assert.equal(x.l.degraded, true);

    // between turns: switch back, tell the user, hand unfinished speech and the half-heard utterance over
    x.session.idle = true;
    x.log.length = 0;
    await x.l.recover();
    assert.equal(x.l.stt.provider, 'deepgram-flux');
    assert.equal(x.l.tts.provider, 'elevenlabs');
    assert.equal(x.l.degraded, false);
    assert.deepEqual(x.log.filter((e) => ['sttReplaced', 'ttsLost', 'sttReady', 'ttsReady'].includes(e[0])).map((e) => e[0]).sort(), ['sttReady', 'sttReplaced', 'ttsLost', 'ttsReady']);
    assert.deepEqual(x.log.filter((e) => e[0] === 'notice').map((e) => e[2]), ['Voice services are back.']);
    x.l.close();
  });

  await test('links: the route failing on a mid-session reconnect is announced too (it used to switch to browser speech silently)', async () => {
    const route = { down: false };
    const x = links({ route });
    await x.l.open();
    await tick();
    route.down = true;
    x.created.find((a) => a.provider === 'deepgram-flux').emit('close', { code: 1006, expected: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(x.l.stt.provider, 'webspeech');
    assert.deepEqual(x.log.filter((e) => e[0] === 'notice').map((e) => e[2]), ["Voice services couldn't be reached (connection failed) — using this browser's own speech for now."]);
    assert.equal(x.l.degraded, true);
    route.down = false;
    await x.l.recover();
    assert.equal(x.l.stt.provider, 'deepgram-flux');
    assert.equal(x.l.tts.provider, 'elevenlabs'); // the voice never left ElevenLabs: it is not reconnected
    assert.equal(x.log.filter((e) => e[0] === 'ttsLost').length, 0);
    x.l.close();
  });

  await test('notice reasons are short and human', () => {
    assert.equal(reasonOf('ElevenLabs voice: payment_required mock: paid plan required'), 'payment required');
    assert.equal(reasonOf(new Error('Deepgram closed the connection (1006)')), 'connection failed');
    assert.equal(reasonOf('ElevenLabs speech recognition: something odd happened'), 'something odd happened');
    assert.match(providers.fallbackNotice('stt', 'webspeech', null), /You can still type/);
    assert.match(providers.fallbackNotice('tts', 'webspeech', null), /shown as text/);
  });

  // ── metrics ───────────────────────────────────────────────────────────────
  await test('metrics: milliseconds since the end-of-turn decision, each recorded once', () => {
    const m = new TurnMetricsRecorder();
    m.begin({ turnId: 'a', sttProvider: 'deepgram-flux', ttsProvider: 'elevenlabs', endOfTurnAt: 1000, speechStartAt: 200, lastSpeechAt: 760 });
    m.requestSent(1004);
    m.firstEvent(1310);
    m.firstEvent(1999);
    m.firstText(1350);
    m.firstAudio(1620.4);
    m.markReflex(false);
    assert.deepEqual(m.current, { turnId: 'a', sttProvider: 'deepgram-flux', ttsProvider: 'elevenlabs', utteranceMs: 800, endpointMs: 240, requestMs: 4, firstEventMs: 310, firstTextMs: 350, firstAudioMs: 620 });
    assert.equal(formatTimings(m.current), 'heard→sent 4 ms · first event 310 ms · first audio 620 ms · deepgram-flux / elevenlabs');
    assert.equal(formatTimings(m.current, { path: 'reflex', totalMs: 90 }), 'heard→sent 4 ms · first event 310 ms · first audio 620 ms · instant · deepgram-flux / elevenlabs');
    m.markInterrupted();
    assert.equal(m.current.interrupted, true);
  });

  // ── turn runner ───────────────────────────────────────────────────────────
  function runner(script) {
    const applied = [];
    const ends = [];
    let aborted = false;
    const r = new TurnRunner({
      streamTurn: async function* (_request, signal) {
        signal.addEventListener('abort', () => (aborted = true));
        for (const step of script) {
          await new Promise((resolve) => setTimeout(resolve, step.delayMs ?? 1));
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          yield step.event;
        }
      },
      apply: (event, info) => applied.push(`${event.type}${info.muted ? ':muted' : ''}`),
      onStart: () => applied.push('start'),
      onEnd: (_turn, outcome) => ends.push(outcome),
    });
    return { r, applied, ends, isAborted: () => aborted };
  }
  const E = (type, extra = {}) => ({ event: { type, ...extra } });

  await test('turn runner: events are applied strictly in arrival order', async () => {
    const { r, applied, ends } = runner([E('tool_started', { name: 'a', label: 'A' }), E('action'), E('tool_finished', { name: 'a', label: 'A', ok: true }), E('assistant_text', { text: 'Done.', final: true }), E('turn_metrics'), E('turn_done')]);
    r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'Archive it.' });
    await r.whenIdle(1000);
    assert.deepEqual(applied, ['start', 'tool_started', 'action', 'tool_finished', 'assistant_text', 'turn_metrics', 'turn_done']);
    assert.deepEqual(ends, ['done']);
    assert.equal(r.busy, false);
  });

  await test('turn runner: interrupted while speaking → aborted at once, nothing more is applied', async () => {
    const { r, applied, ends, isAborted } = runner([E('assistant_text', { text: 'Next up ', final: false }), { delayMs: 30, event: { type: 'assistant_text', text: 'is Parth.', final: false } }, E('turn_done')]);
    r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(r.interrupt(), true);
    assert.deepEqual(ends, ['aborted']);
    assert.equal(isAborted(), true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(applied, ['start', 'assistant_text']);
  });

  await test('turn runner: interrupted while a tool runs → its receipt still lands, then the turn is aborted (no words, no new tools)', async () => {
    const { r, applied, ends } = runner([
      E('tool_started', { name: 'archive', label: 'Archiving…' }),
      { delayMs: 20, event: { type: 'action', action: 'archive', threadIds: ['t1'], label: 'Archived — Klarna' } },
      E('navigate'),
      E('tool_finished', { name: 'archive', label: 'Archived', ok: true }),
      E('assistant_text', { text: 'Archived. Next…', final: false }),
      E('tool_started', { name: 'draft', label: 'Drafting…' }),
      E('turn_done'),
    ]);
    r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'archive it' });
    await new Promise((resolve) => setTimeout(resolve, 8));
    r.interrupt();
    assert.equal(r.busy, true); // draining
    await r.whenIdle(1000);
    assert.deepEqual(applied, ['start', 'tool_started', 'action:muted', 'navigate:muted', 'tool_finished:muted']);
    assert.deepEqual(ends, ['aborted']);
  });

  await test('turn runner: a new turn replaces the one in flight; a stream that ends without turn_done still closes the turn', async () => {
    const a = runner([{ delayMs: 50, event: { type: 'assistant_text', text: 'late', final: true } }, E('turn_done')]);
    a.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'one' });
    a.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'two' });
    await a.r.whenIdle(1000);
    assert.deepEqual(a.ends, ['aborted', 'done']);
    assert.deepEqual(a.applied, ['start', 'start', 'assistant_text', 'turn_done']);
    const b = runner([E('assistant_text', { text: 'cut', final: false })]);
    b.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await b.r.whenIdle(1000);
    assert.deepEqual(b.applied, ['start', 'assistant_text', 'turn_done']);
  });

  // Reviewer finding 15: a turn that never answers does not leave the session "thinking" forever.
  function slowRunner(attempts, options = {}) {
    const applied = [];
    const ends = [];
    const retries = [];
    const requests = [];
    const r = new TurnRunner({
      streamTurn: async function* (request, signal) {
        requests.push(request);
        const script = attempts[Math.min(requests.length, attempts.length) - 1];
        for (const step of script) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, step.delayMs ?? 1);
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
          yield step.event;
        }
      },
      apply: (event, info) => applied.push(`${event.type}${info.muted ? ':muted' : ''}`),
      onStart: () => applied.push('start'),
      onEnd: (_turn, outcome, error) => ends.push([outcome, error]),
      onRetry: (turn) => retries.push(turn),
      eventTimeoutMs: options.eventTimeoutMs ?? 40,
      toolTimeoutMs: options.toolTimeoutMs ?? 150,
    });
    return { r, applied, ends, retries, requests };
  }
  const HANG = { delayMs: 60_000, event: { type: 'turn_done' } };

  await test('turn runner: no event at all within the timeout → the SAME request is sent once more; if that answers, the turn is normal', async () => {
    const x = slowRunner([[HANG], [E('assistant_text', { text: 'Archived.', final: true }), E('turn_done')]]);
    const request = { sessionId: 's', mode: 'voice', tz: 'UTC', text: 'Archive it.', voice: { turnId: 'turn-1', reflex: true } };
    x.r.start(request);
    await x.r.whenIdle(2000);
    assert.deepEqual(x.retries, [1]);
    assert.equal(x.requests.length, 2);
    assert.equal(x.requests[1], request); // same text, same voice.turnId: the server can tell it is a retry
    assert.deepEqual(x.applied, ['start', 'assistant_text', 'turn_done']);
    assert.deepEqual(x.ends, [['done', undefined]]);
  });

  await test('turn runner: still nothing after the retry → error (spoken by the engine); silence after some events → error, never a second run', async () => {
    const dead = slowRunner([[HANG]]);
    dead.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await dead.r.whenIdle(2000);
    assert.equal(dead.requests.length, 2);
    assert.deepEqual(dead.ends, [['error', TURN_TIMEOUT_ERROR]]);
    assert.equal(dead.r.busy, false);

    // An action already happened: re-sending the request could do it twice.
    const half = slowRunner([[E('action', { action: 'archive', threadIds: ['t1'], label: 'Archived' }), E('assistant_text', { text: 'Archived. Next', final: false }), HANG]]);
    half.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await half.r.whenIdle(2000);
    assert.equal(half.requests.length, 1);
    assert.deepEqual(half.retries, []);
    assert.deepEqual(half.applied, ['start', 'action', 'assistant_text']);
    assert.deepEqual(half.ends, [['error', TURN_TIMEOUT_ERROR]]);
  });

  await test('turn runner: a running tool gets the longer timeout; an interrupted turn is never retried; a slow but live stream is left alone', async () => {
    const tool = slowRunner([[E('tool_started', { name: 'search', label: 'Searching…' }), { delayMs: 90, event: { type: 'tool_finished', name: 'search', label: 'Searched', ok: true } }, E('turn_done')]]);
    tool.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await tool.r.whenIdle(2000);
    assert.deepEqual(tool.ends, [['done', undefined]]); // 90 ms of tool silence is fine (event timeout is 40 ms)

    const cut = slowRunner([[HANG]], { eventTimeoutMs: 60 });
    cut.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    cut.r.interrupt();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(cut.requests.length, 1);
    assert.deepEqual(cut.ends, [['aborted', undefined]]);

    const live = slowRunner([[{ delayMs: 25, event: { type: 'assistant_text', text: 'One ', final: false } }, { delayMs: 25, event: { type: 'assistant_text', text: 'two ', final: false } }, { delayMs: 25, event: { type: 'assistant_text', text: 'three.', final: false } }, { delayMs: 25, event: { type: 'turn_done' } }]]);
    live.r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x' });
    await live.r.whenIdle(2000);
    assert.deepEqual(live.ends, [['done', undefined]]); // 100 ms in total, never 40 ms without an event
    assert.equal(live.requests.length, 1);
  });

  await test('turn runner: keep-alive bytes (no events) keep a slow turn alive — the server heartbeats every 10 s while the model thinks', async () => {
    const applied = [];
    const ends = [];
    const requests = [];
    const r = new TurnRunner({
      // 150 ms of "thinking" with a keep-alive every 20 ms, then the reply (event timeout is 40 ms).
      streamTurn: async function* (request, signal, onActivity) {
        requests.push(request);
        for (let i = 0; i < 7; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          onActivity?.();
        }
        yield E('assistant_text', { text: 'Here you go.', final: true }).event;
        yield E('turn_done').event;
      },
      apply: (event) => applied.push(event.type),
      onStart: () => applied.push('start'),
      onEnd: (_turn, outcome, error) => ends.push([outcome, error]),
      onRetry: () => applied.push('retry'),
      eventTimeoutMs: 40,
      toolTimeoutMs: 150,
    });
    r.start({ sessionId: 's', mode: 'voice', tz: 'UTC', text: 'x', voice: { turnId: 'turn-ka', reflex: true } });
    await r.whenIdle(2000);
    assert.equal(requests.length, 1); // never re-sent
    assert.deepEqual(applied, ['start', 'assistant_text', 'turn_done']);
    assert.deepEqual(ends, [['done', undefined]]);
  });

  await test('withTimeout: a request that hangs fails with a clear message (and is aborted); a fast one is untouched', async () => {
    let aborted = false;
    await assert.rejects(
      withTimeout((signal) => new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new DOMException('Aborted', 'AbortError')); })), 20, 'The voice service did not answer in time.'),
      /did not answer in time/,
    );
    assert.equal(aborted, true);
    await assert.rejects(withTimeout(() => new Promise(() => undefined), 20, 'too slow'), /too slow/); // even if the request ignores the signal
    assert.equal(await withTimeout(async () => 'grants', 1000, 'x'), 'grants');
    await assert.rejects(withTimeout(async () => { throw new Error('403 forbidden'); }, 1000, 'x'), /403 forbidden/);
    assert.equal(reasonOf('The voice service did not answer in time.'), 'connection failed');
  });

  // ── auto-pause (reviewer finding 3) ────────────────────────────────────────
  await test('idle watch: pause after N minutes without anyone speaking; "never" never pauses; activity restarts the clock', () => {
    const cfg = { idle: 5 * 60_000, hidden: 60_000 };
    const w = new IdleWatch({ idleMs: () => cfg.idle, hiddenMs: () => cfg.hidden });
    w.touch(1000);
    assert.equal(w.due(1000 + 5 * 60_000 - 1), null);
    assert.equal(w.due(1000 + 5 * 60_000), 'idle');
    w.touch(200_000); // an admitted utterance, or the agent speaking
    assert.equal(w.due(1000 + 5 * 60_000), null);
    assert.equal(w.due(200_000 + 5 * 60_000), 'idle');
    cfg.idle = 2 * 60_000;
    assert.equal(w.due(200_000 + 2 * 60_000), 'idle');
    cfg.idle = 0; // "Never"
    assert.equal(w.due(10 ** 9), null);
  });

  await test('idle watch: a hidden tab pauses after 60 s without conversation; visible again resets; off in the native shell', () => {
    const cfg = { idle: 5 * 60_000, hidden: 60_000 };
    const w = new IdleWatch({ idleMs: () => cfg.idle, hiddenMs: () => cfg.hidden });
    w.touch(0);
    w.setHidden(true, 10_000);
    assert.equal(w.due(69_999), null);
    assert.equal(w.due(70_000), 'hidden');
    // the agent is still reading an email aloud in the background tab: not cut off mid-sentence
    w.touch(65_000);
    assert.equal(w.due(70_000), null);
    assert.equal(w.due(125_000), 'hidden');
    w.setHidden(false, 80_000);
    w.setHidden(true, 100_000);
    w.setHidden(true, 130_000); // repeated "hidden" events do not move the start
    assert.equal(w.due(159_999), null);
    assert.equal(w.due(160_000), 'hidden');
    cfg.hidden = 0; // native shell: the session lives on with the screen off
    assert.equal(w.due(200_000), null);
    assert.equal(autoPauseNotice('idle', 5 * 60_000), 'Paused after 5 minutes of quiet — tap to resume.');
    assert.equal(autoPauseNotice('idle', 60_000), 'Paused after 1 minute of quiet — tap to resume.');
    assert.match(autoPauseNotice('hidden', 0), /in the background — tap to resume/);
  });

  // ── navigation markers (reviewer finding 13) ───────────────────────────────
  await test('nav markers: a thread the brain opened is not reported back; a no-op navigation expires after the turn and cannot swallow one by hand', () => {
    const m = new NavMarkers();
    m.mark('t2'); // navigate {thread: t2}
    assert.equal(m.consume('t2', 1000), true); // t2 arrives on screen: the brain asked for it
    assert.equal(m.consume('t3', 1500), false); // the user opens t3 by hand → focus_changed
    assert.equal(m.size, 0);

    // "next" at the end of the list: nothing arrives. The turn ends; later the user opens a thread by hand.
    m.mark(ANY_THREAD);
    m.turnEnded(10_000);
    assert.equal(m.consume('t7', 10_000 + NAV_MARKER_GRACE_MS + 1), false, 'the stale marker must not swallow this');
    assert.equal(m.size, 0);

    // "go to the inbox" while already on the inbox: same.
    m.mark(NO_THREAD);
    m.turnEnded(20_000);
    m.turnEnded(23_000); // a later turn end does not extend it
    assert.equal(m.consume('t1', 20_000 + NAV_MARKER_GRACE_MS + 1), false);

    // A thread that is still loading when its (short) turn ends still counts as the brain's.
    m.mark(ANY_THREAD);
    m.turnEnded(30_000);
    assert.equal(m.consume('t4', 31_200), true);
    // While the turn runs a marker never expires (a long read-aloud before the thread arrives).
    m.mark('t9');
    assert.equal(m.consume('t9', 10 ** 9), true);
  });

  // ── reducer ───────────────────────────────────────────────────────────────
  await test('reducer: a "keep reading" batch starts at ref.part — the block knows where in the message it is', () => {
    let v = vm.initialAgentView('voice');
    const ref = { threadId: 't2', messageId: 'm2', parts: 55 };
    v = vm.applyUIEvent(v, { type: 'speak', kind: 'email', text: 'Paragraph forty-one.', label: 'Parth', ref: { ...ref, part: 40 } });
    v = vm.applyUIEvent(v, { type: 'speak', kind: 'email', text: 'Paragraph forty-two.', ref: { ...ref, part: 41 } });
    const block = v.transcript[0];
    assert.equal(block.kind, 'reading');
    assert.equal(block.firstPart, 40);
    assert.equal(block.total, 55);
    assert.equal(block.parts.length, 2);
    assert.equal(v.lastCaption.part, 1); // caption keys stay local to the block
  });

  await test('reducer: the live user bubble is ONE item — interim text in place, then final; echo is removed', () => {
    let s = vm.initialAgentView('voice');
    s = vm.setLiveUser(s, 'Archive');
    const id = s.liveUserId;
    s = vm.setLiveUser(s, 'Archive it');
    assert.deepEqual(s.transcript.map((i) => [i.kind, i.text, i.interim]), [['user', 'Archive it', true]]);
    s = vm.commitLiveUser(s, 'Archive it.');
    assert.deepEqual(s.transcript.map((i) => [i.id, i.text, i.interim]), [[id, 'Archive it.', undefined]]);
    assert.equal(s.liveUserId, null);
    s = vm.dropLiveUser(vm.setLiveUser(s, 'next up Parth'));
    assert.equal(s.transcript.length, 1);
    s = vm.commitLiveUser(s, 'Typed turn');
    assert.deepEqual(s.transcript.map((i) => i.text), ['Archive it.', 'Typed turn']);
  });

  await test('reducer: speak — canned/intro are the agent\'s caption; email/draft paragraphs form one reading block (voice) and are ignored in text mode', () => {
    let v = vm.initialAgentView('voice');
    v = vm.applyUIEvent(v, { type: 'assistant_text', text: 'Let me ', final: false });
    const streamKey = v.lastCaption.key;
    v = vm.applyUIEvent(v, { type: 'assistant_text', text: 'check.', final: false });
    assert.equal(v.lastCaption.key, streamKey);
    v = vm.applyUIEvent(v, { type: 'speak', kind: 'canned', text: 'Archived — Klarna promo.' });
    assert.notEqual(v.lastCaption.key, streamKey);
    assert.equal(v.streamingId, null);
    const ref = { threadId: 't2', messageId: 'm2', parts: 2 };
    v = vm.applyUIEvent(v, { type: 'speak', kind: 'email', text: 'First paragraph.', label: 'Parth', ref: { ...ref, part: 0 } });
    const readingId = v.lastCaption.itemId;
    assert.deepEqual(v.lastCaption, { itemId: readingId, part: 0, key: `${readingId}#0` });
    v = vm.applyUIEvent(v, { type: 'speak', kind: 'email', text: 'Second paragraph.', ref: { ...ref, part: 1 } });
    assert.deepEqual(v.lastCaption, { itemId: readingId, part: 1, key: `${readingId}#1` });
    v = vm.applyUIEvent(v, { type: 'speak', kind: 'draft', text: 'Hi Parth, sounds good.' });
    assert.deepEqual(v.transcript.map((i) => [i.kind, i.kind === 'reading' ? i.parts.length : i.text]), [['assistant', 'Let me check.'], ['assistant', 'Archived — Klarna promo.'], ['reading', 2], ['reading', 1]]);
    assert.equal(v.transcript[2].label, 'Parth');
    assert.equal(v.transcript[2].total, 2);

    let t = vm.initialAgentView();
    t = vm.applyUIEvent(t, { type: 'speak', kind: 'intro', text: 'Parth, about Thanksgiving.' });
    const before = t;
    t = vm.applyUIEvent(t, { type: 'speak', kind: 'email', text: 'First paragraph.' });
    assert.equal(t, before);
    assert.deepEqual(t.transcript.map((i) => [i.kind, i.text]), [['assistant', 'Parth, about Thanksgiving.']]);
  });

  await test('reducer: turn_metrics are kept; an interrupted turn stops streaming and marks tools that never reported', () => {
    let s = vm.initialAgentView('voice');
    s = vm.applyUIEvent(s, { type: 'turn_metrics', metrics: { path: 'reflex', totalMs: 80 } });
    assert.deepEqual(s.lastMetrics, { path: 'reflex', totalMs: 80 });
    s = vm.applyUIEvent(s, { type: 'tool_started', name: 'search_emails', label: 'Searching…' });
    s = vm.applyUIEvent(s, { type: 'assistant_text', text: 'Looking', final: false });
    s = vm.settleInterruptedTurn(s);
    assert.equal(s.busy, false);
    assert.equal(s.status, null);
    assert.equal(s.streamingId, null);
    assert.deepEqual(s.transcript.map((i) => [i.kind, i.status ?? i.streaming]), [['tool', 'cancelled'], ['assistant', false]]);
  });

  await test('voice settings: old stored settings gain the v3 fields with defaults; bad values are coerced', () => {
    // Stored settings from the v1 screen (tapReads, voiceUiV2) load harmlessly: the retired keys are dropped.
    const old = settings.coerceVoiceSettings({ voiceId: '21m00Tcm4TlvDq8ikWAM', voiceLabel: 'Rachel', speed: 1.2, useNaturalVoice: false, tapReads: false, voiceUiV2: false });
    assert.deepEqual(old, { voiceId: '21m00Tcm4TlvDq8ikWAM', voiceLabel: 'Rachel', speed: 1.2, useNaturalVoice: false, sttProvider: 'auto', ttsProvider: 'auto', deepgramVoice: 'aura-2-thalia-en', voiceInterrupt: true, instantCommands: true, showTimings: false, autoPauseMinutes: 1, settingsRev: 2 });
    const odd = settings.coerceVoiceSettings({ sttProvider: 'whisper', ttsProvider: 'deepgram-aura', deepgramVoice: 'aura-2-nope-en', voiceInterrupt: false, instantCommands: 'yes', showTimings: true });
    assert.equal(odd.sttProvider, 'auto');
    assert.equal(odd.ttsProvider, 'deepgram-aura');
    assert.equal(odd.deepgramVoice, 'aura-2-thalia-en');
    assert.equal(odd.voiceInterrupt, false);
    assert.equal(odd.instantCommands, true);
    assert.deepEqual(settings.voicePrefsFrom(odd), { stt: 'auto', tts: 'deepgram-aura', elevenLabsVoice: odd.voiceId, deepgramVoice: 'aura-2-thalia-en', speed: 1, voiceInterrupt: false, reflex: true, idlePauseMs: 60_000 });
    assert.equal(settings.migrateLegacyVoiceSettings({ speed: 1.5 }, null).sttProvider, 'auto');
    // "Auto-pause when idle": 1 / 2 / 5 / 15 minutes or never (0); anything else is the default (1)
    for (const minutes of [1, 2, 5, 15, 0]) assert.equal(settings.voicePrefsFrom(settings.coerceVoiceSettings({ autoPauseMinutes: minutes, settingsRev: 2 })).idlePauseMs, minutes * 60_000);
    for (const bad of [3, '5', null, 600]) assert.equal(settings.coerceVoiceSettings({ autoPauseMinutes: bad }).autoPauseMinutes, 1);
    // Saved before rev 2: a 5 was the old default (the whole object is saved on any change) → 1; a chosen 2 / 15 / never stays.
    assert.equal(settings.coerceVoiceSettings({ autoPauseMinutes: 5 }).autoPauseMinutes, 1);
    for (const kept of [2, 15, 0]) assert.equal(settings.coerceVoiceSettings({ autoPauseMinutes: kept }).autoPauseMinutes, kept);
    assert.equal(settings.coerceVoiceSettings({ autoPauseMinutes: 5, settingsRev: 2 }).autoPauseMinutes, 5);
  });
}
