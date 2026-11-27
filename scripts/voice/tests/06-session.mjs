/** providers.ts + links.ts (grants, fallback order, notices), metrics.ts, turn-runner.ts, the reducer's voice parts. */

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
  const { TurnRunner } = await load('src/lib/voice/turn-runner.ts');
  const vm = await load('src/lib/agent/view-model.ts');
  const settings = await load('src/lib/voice-settings.ts');

  const prefs = { stt: 'auto', tts: 'auto', elevenLabsVoice: 'EL_VOICE', deepgramVoice: 'aura-2-thalia-en', speed: 1.1, voiceInterrupt: true, reflex: true };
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
    new providers.GrantBroker({ fetchGrants, sessionId: 'voice:1', prefs: () => p, threadId: () => 't1', local: () => local, now: () => Date.now() });

  // ── provider order / grants ───────────────────────────────────────────────
  await test('provider order: Flux → Scribe → browser; ElevenLabs → Aura → system; excluded and unavailable ones are skipped', () => {
    assert.deepEqual([...contract.STT_PROVIDER_ORDER], ['deepgram-flux', 'elevenlabs-scribe', 'webspeech']);
    assert.deepEqual([...contract.TTS_PROVIDER_ORDER], ['elevenlabs', 'deepgram-aura', 'webspeech']);
    assert.equal(providers.nextProvider(contract.STT_PROVIDER_ORDER, new Set()), 'deepgram-flux');
    assert.equal(providers.nextProvider(contract.STT_PROVIDER_ORDER, new Set(['deepgram-flux'])), 'elevenlabs-scribe');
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
  function links({ order, fail = {} } = {}) {
    const s = server(order);
    const log = [];
    const created = [];
    const make = (grant) => {
      const adapter = fakeAdapter(grant.provider, { failConnect: fail[grant.provider], hasAlignment: grant.provider === 'elevenlabs' });
      created.push(adapter);
      return adapter;
    };
    const handler = (name) => (...args) => log.push([name, ...args.map((a) => (a && a.provider ? a.provider : a))]);
    const l = new ProviderLinks({
      broker: broker(s.fetchGrants),
      trace: () => undefined,
      createStt: make,
      createTts: make,
      handlers: Object.fromEntries(['sttInterim', 'sttEndOfTurn', 'sttReplaced', 'sttReady', 'sttFailed', 'ttsAudio', 'ttsMark', 'ttsUtteranceDone', 'ttsLost', 'ttsReady', 'ttsSilent', 'notice'].map((n) => [n, handler(n)])),
    });
    return { l, log, created, requests: s.requests };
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

  // ── reducer ───────────────────────────────────────────────────────────────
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
    const old = settings.coerceVoiceSettings({ voiceId: '21m00Tcm4TlvDq8ikWAM', voiceLabel: 'Rachel', speed: 1.2, useNaturalVoice: false });
    assert.deepEqual(old, { voiceId: '21m00Tcm4TlvDq8ikWAM', voiceLabel: 'Rachel', speed: 1.2, useNaturalVoice: false, sttProvider: 'auto', ttsProvider: 'auto', deepgramVoice: 'aura-2-thalia-en', voiceInterrupt: true, instantCommands: true, showTimings: false });
    const odd = settings.coerceVoiceSettings({ sttProvider: 'whisper', ttsProvider: 'deepgram-aura', deepgramVoice: 'aura-2-nope-en', voiceInterrupt: false, instantCommands: 'yes', showTimings: true });
    assert.equal(odd.sttProvider, 'auto');
    assert.equal(odd.ttsProvider, 'deepgram-aura');
    assert.equal(odd.deepgramVoice, 'aura-2-thalia-en');
    assert.equal(odd.voiceInterrupt, false);
    assert.equal(odd.instantCommands, true);
    assert.deepEqual(settings.voicePrefsFrom(odd), { stt: 'auto', tts: 'deepgram-aura', elevenLabsVoice: odd.voiceId, deepgramVoice: 'aura-2-thalia-en', speed: 1, voiceInterrupt: false, reflex: true });
    assert.equal(settings.migrateLegacyVoiceSettings({ speed: 1.5 }, null).sttProvider, 'auto');
  });
}
