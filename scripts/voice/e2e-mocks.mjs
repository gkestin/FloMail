/**
 * Vendor emulators for scripts/voice/e2e.mjs (MOCK mode), installed with
 * page.routeWebSocket. Message shapes and timing follow the live measurements
 * in docs/VOICE-V3.md and the probe scripts next to this file.
 *
 * STT mocks really listen: they run an energy detector on the PCM the page
 * sends (the fake microphone) and answer with the scripted transcript for the
 * n-th utterance, word by word, on the measured cadence. A scenario can also
 * make the "user" speak at a moment it chooses (`control.say`), and can let the
 * agent's own voice leak into the recogniser (`createEcho`).
 */
import { rms } from './e2e-audio.mjs';

export const MOCK_URLS = {
  flux: 'wss://mock-flux.test/v2/listen',
  scribe: 'wss://mock-scribe.test/v1/speech-to-text/realtime',
  eleven: 'wss://mock-eleven.test/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM/multi-stream-input',
  aura: 'wss://mock-aura.test/v1/speak',
};

// ── the mock "voice": one timing model shared by both TTS emulators and the assertions ──
export const MS_PER_CHAR = 55;
export const SENTENCE_PAUSE_MS = 250;
export const CLAUSE_PAUSE_MS = 120;

/** Per-character start/duration for `text` (pauses are part of the punctuation character). */
export function voiceTiming(text) {
  const chars = [...text];
  const startMs = [];
  const durMs = [];
  let t = 0;
  for (const ch of chars) {
    const dur = MS_PER_CHAR + ('.!?'.includes(ch) ? SENTENCE_PAUSE_MS : ',;:—'.includes(ch) ? CLAUSE_PAUSE_MS : 0);
    startMs.push(t);
    durMs.push(dur);
    t += dur;
  }
  return { chars, startMs, durMs, totalMs: t };
}

/** 24 kHz PCM16: a soft tone while a character sounds, silence for spaces. */
function tonePcm(timing) {
  const rate = 24000;
  const samples = Math.round((timing.totalMs / 1000) * rate);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < timing.chars.length; i++) {
    if (/\s/.test(timing.chars[i])) continue;
    const from = Math.round((timing.startMs[i] / 1000) * rate);
    const to = Math.min(samples, from + Math.round((MS_PER_CHAR / 1000) * rate));
    for (let s = from; s < to; s++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * s) / rate) * 2500), s * 2);
  }
  return pcm;
}

// ── acoustic echo: the agent's voice coming back through the microphone ─────────
/**
 * Shared by a TTS mock (which knows what the page will play, and when) and an
 * STT mock (which "hears" it): every word of the agent's speech reaches the
 * recogniser `latencyMs` after it starts playing. Playback is continuous, so a
 * chunk starts when the previous one ends. (It does not model a barge-in cutting
 * playback short: use it in scenarios where the agent is allowed to finish.)
 */
export function createEcho({ latencyMs = 280, leadMs = 90 } = {}) {
  const words = [];
  let playEnd = 0;
  return {
    spoke(text, timing, sentAt) {
      const start = Math.max(playEnd, sentAt + leadMs);
      const re = /\S+/g;
      let m;
      while ((m = re.exec(text))) words.push({ word: m[0], at: start + timing.startMs[m.index] + latencyMs });
      playEnd = start + timing.totalMs;
    },
    /** Everything heard in (since, now], as one transcript. */
    heard(since, now) {
      return words
        .filter((w) => w.at > since && w.at <= now)
        .map((w) => w.word)
        .join(' ');
    },
  };
}

// ── speech detector over what the page sends ──────────────────────────────────
function speechDetector(onStart) {
  let lockedUntil = 0;
  let index = 0;
  return (pcm) => {
    const now = Date.now();
    if (now < lockedUntil) return;
    if (rms(pcm) < 0.01) return;
    const i = index++;
    lockedUntil = now + onStart(i);
  };
}

const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

/** Words heard after `elapsed` ms of an utterance lasting `ms` (cumulative transcript). */
function heardSoFar(text, elapsed, ms) {
  const words = text.split(' ');
  const n = Math.min(words.length, Math.floor((Math.max(0, elapsed - 150) / ms) * words.length + 0.35));
  return words.slice(0, n).join(' ');
}

/**
 * Deepgram Flux: Connected, TurnInfo every ~240 ms (empty Updates in silence), EndOfTurn shortly after speech ends.
 * `control.say(text, ms)` makes the user speak now; `echo` leaks the agent's voice as a cumulative turn of its own
 * (StartOfTurn → Updates → EndOfTurn 0.7 s after its last word).
 */
export function installFlux(page, { utterances, log, fail, control, echo }) {
  return page.routeWebSocket(/mock-flux\.test/, (ws) => {
    log.push({ t: Date.now(), vendor: 'flux', event: 'connect', url: ws.url() });
    if (fail?.()) {
      ws.close({ code: 1011, reason: 'mock: upstream failure' });
      return;
    }
    let seq = 0;
    let turn = 0;
    let active = null;
    const leak = { since: Date.now(), text: '', changedAt: 0 };
    /**
     * The user starts speaking. A recogniser hears ONE stream: if the agent's echo is still an open
     * turn, the user's words continue that turn (its transcript is the echo followed by the words).
     */
    const begin = (u) => {
      active = { ...u, at: Date.now(), started: !!leak.text, prefix: leak.text ? `${leak.text} ` : '' };
      leak.text = '';
    };
    if (control) control.say = (text, ms) => begin({ text, ms });
    const send = (m) => ws.send(JSON.stringify({ ...m, sequence_id: seq++ }));
    send({ type: 'Connected', request_id: 'mock' });
    const info = (event, transcript, confidence, extra = {}) =>
      send({ type: 'TurnInfo', event, turn_index: turn, audio_window_start: 0, audio_window_end: 0, transcript, words: [], end_of_turn_confidence: confidence, ...extra });
    const ticker = setInterval(() => {
      if (!active) {
        const now = Date.now();
        const heard = echo ? lowerFirst(echo.heard(leak.since, now)) : '';
        if (heard && heard !== leak.text) {
          info(leak.text ? 'Update' : 'StartOfTurn', heard, 0.1);
          log.push({ t: now, vendor: 'flux', event: 'echo', text: heard });
          leak.text = heard;
          leak.changedAt = now;
        } else if (leak.text && now - leak.changedAt >= 700) {
          info('EndOfTurn', leak.text, 0.8, { trigger: 'model' });
          log.push({ t: now, vendor: 'flux', event: 'EchoEndOfTurn', text: leak.text });
          leak.text = '';
          leak.since = now;
          turn += 1;
        } else if (!leak.text) {
          info('Update', '', 0.02);
        }
        return;
      }
      const elapsed = Date.now() - active.at;
      const transcript = lowerFirst(`${active.prefix}${heardSoFar(active.text, elapsed, active.ms)}`.trim());
      if (elapsed >= active.ms + 180) {
        info('EndOfTurn', lowerFirst(`${active.prefix}${active.text}`), 0.87, { trigger: 'model' });
        log.push({ t: Date.now(), vendor: 'flux', event: 'EndOfTurn', text: `${active.prefix}${active.text}` });
        active = null;
        leak.since = Date.now(); // what leaked while the user spoke is part of that turn
        turn += 1;
        return;
      }
      if (!transcript) return;
      if (!active.started) {
        active.started = true;
        info('StartOfTurn', transcript, 0.1);
        log.push({ t: Date.now(), vendor: 'flux', event: 'StartOfTurn', text: transcript });
      } else {
        info('Update', transcript, 0.25);
      }
    }, 240);
    const detect = speechDetector((i) => {
      const u = utterances[i % utterances.length];
      begin(u);
      return u.ms + 700;
    });
    ws.onMessage((message) => {
      if (typeof message === 'string') {
        if (message.includes('CloseStream')) ws.close({ code: 1000 });
        return;
      }
      log.audio = (log.audio ?? 0) + message.length;
      detect(message);
    });
    ws.onClose(() => {
      clearInterval(ticker);
      log.push({ t: Date.now(), vendor: 'flux', event: 'close' });
    });
  });
}

/** "Stop. Skip this one." → ["Stop.", "Skip this one."] with the share of the audio each takes. */
function sentencesOf(text) {
  const parts = text.match(/[^.!?]+[.!?]+/g)?.map((s) => s.trim()) ?? [text];
  const total = text.split(' ').length;
  let words = 0;
  return parts.map((part) => {
    words += part.split(' ').length;
    return { text: part, endShare: words / total };
  });
}

/**
 * ElevenLabs Scribe v3 Live: session_started, partials every ~400 ms (revised), commit ~0.8 s after speech ends.
 * `splitCommits` reproduces what the live service does with a pause inside an utterance (measured):
 * "Stop. Skip this one." arrives as TWO commits, "Stop." and "Skip this one.".
 */
export function installScribe(page, { utterances, log, splitCommits = false }) {
  return page.routeWebSocket(/mock-scribe\.test/, (ws) => {
    log.push({ t: Date.now(), vendor: 'scribe', event: 'connect', url: ws.url() });
    const send = (m) => ws.send(JSON.stringify(m));
    send({ message_type: 'session_started', session_id: 'mock', config: { model_id: 'scribe_v3_live', sample_rate: 16000 } });
    let active = null;
    const ticker = setInterval(() => {
      if (!active) return;
      const elapsed = Date.now() - active.at;
      const commit = (text) => {
        send({ message_type: 'committed_transcript', text });
        log.push({ t: Date.now(), vendor: 'scribe', event: 'committed', text });
      };
      if (elapsed >= active.ms + 800) {
        commit(active.text.slice(active.committed).trim());
        active = null;
        return;
      }
      if (elapsed < 700) return;
      // A sentence that ended a moment ago is committed on its own; later partials only carry what follows.
      const done = splitCommits ? active.sentences.filter((s) => s.endShare < 1 && elapsed >= active.ms * s.endShare + 300) : [];
      const doneChars = done.reduce((n, s) => n + s.text.length + 1, 0);
      if (doneChars > active.committed) {
        commit(active.text.slice(active.committed, doneChars).trim());
        active.committed = doneChars;
        return;
      }
      // Measured: the first partial of "Archive it." was "All right." and was then revised.
      const heard = heardSoFar(active.text, elapsed, active.ms) || active.text.split(' ')[0];
      const text = !active.revised && active.text.startsWith('Archive it') ? 'All right.' : heard.slice(active.committed).trim();
      active.revised = true;
      if (text) send({ message_type: 'partial_transcript', text, turn_probability: elapsed > active.ms ? 0.72 : 0.2 });
    }, 400);
    const detect = speechDetector((i) => {
      const u = utterances[i % utterances.length];
      active = { ...u, at: Date.now(), revised: false, committed: 0, sentences: sentencesOf(u.text) };
      return u.ms + 1200;
    });
    ws.onMessage((message) => {
      if (typeof message !== 'string') return;
      let m;
      try {
        m = JSON.parse(message);
      } catch {
        return;
      }
      if (m.message_type !== 'input_audio_chunk') return;
      log.push({ t: Date.now(), vendor: 'scribe', event: 'audio', commit: m.commit, sample_rate: m.sample_rate });
      detect(Buffer.from(m.audio_base_64 || '', 'base64'));
    });
    ws.onClose(() => {
      clearInterval(ticker);
      log.push({ t: Date.now(), vendor: 'scribe', event: 'close' });
    });
  });
}

/**
 * ElevenLabs TTS multi-stream-input (auto_mode): each sentence comes back as one
 * chunk {audio, isFinal, alignment{chars, charStartTimesMs, charDurationsMs}, contextId},
 * first audio ~220 ms, faster than real time. `paymentRequired` reproduces the free plan.
 */
export function installElevenLabsTts(page, { log, paymentRequired, echo }) {
  return page.routeWebSocket(/mock-eleven\.test/, (ws) => {
    log.push({ t: Date.now(), vendor: 'eleven', event: 'connect', url: ws.url() });
    if (paymentRequired?.()) {
      ws.send(JSON.stringify({ error: 'payment_required', code: 1008, message: 'mock: paid plan required' }));
      setTimeout(() => ws.close({ code: 1008, reason: 'payment_required' }), 20);
      return;
    }
    const contexts = new Map();
    const context = (id) => {
      if (!contexts.has(id)) contexts.set(id, { closed: false, busyUntil: 0, text: '' });
      return contexts.get(id);
    };
    ws.onMessage((message) => {
      if (typeof message !== 'string') return;
      const m = JSON.parse(message);
      if (m.close_socket) {
        ws.close({ code: 1000 });
        return;
      }
      const id = m.context_id;
      const ctx = context(id);
      if (m.close_context) {
        ctx.closed = true;
        setTimeout(() => ws.send(JSON.stringify({ audio: null, isFinal: true, contextId: id })), 50);
        log.push({ t: Date.now(), vendor: 'eleven', event: 'close_context', id });
        return;
      }
      if (m.flush) {
        log.push({ t: Date.now(), vendor: 'eleven', event: 'flush', id });
        return;
      }
      if (typeof m.text !== 'string' || !m.text.trim()) {
        if (m.voice_settings) log.push({ t: Date.now(), vendor: 'eleven', event: 'voice_settings', id, voice_settings: m.voice_settings });
        return;
      }
      log.push({ t: Date.now(), vendor: 'eleven', event: 'text', id, text: m.text });
      ctx.text += m.text;
      const timing = voiceTiming(m.text);
      // Generation is sequential per context and ~8x faster than real time.
      const start = Math.max(Date.now() + 220, ctx.busyUntil);
      ctx.busyUntil = start + timing.totalMs / 8;
      setTimeout(() => {
        if (ctx.closed) return;
        // Real ElevenLabs alignment times are cumulative per context (measured), not per chunk.
        const base = ctx.audioMs || 0;
        ctx.audioMs = base + timing.totalMs;
        const alignment = { chars: timing.chars, charStartTimesMs: timing.startMs.map((t) => t + base), charDurationsMs: timing.durMs };
        ws.send(JSON.stringify({ audio: tonePcm(timing).toString('base64'), isFinal: null, alignment, normalizedAlignment: alignment, contextId: id }));
        echo?.spoke(m.text, timing, Date.now());
      }, start - Date.now());
    });
    ws.onClose(() => log.push({ t: Date.now(), vendor: 'eleven', event: 'close' }));
  });
}

/**
 * Deepgram Aura-2: Metadata on connect; speaks complete sentences on its own;
 * 40 ms binary frames ~1.9x real time; Flush → Flushed after the audio; Clear → Cleared.
 */
export function installAura(page, { log }) {
  return page.routeWebSocket(/mock-aura\.test/, (ws) => {
    log.push({ t: Date.now(), vendor: 'aura', event: 'connect', url: ws.url(), protocol: 'bearer' });
    ws.send(JSON.stringify({ type: 'Metadata', request_id: 'mock', model_name: 'aura-2-thalia-en', model_version: 'mock' }));
    let buffer = '';
    let queue = []; // { frames: Buffer[] } | { flush: n }
    let sequence = 0;
    let pumping = false;
    let generation = 0;
    const enqueueSpeech = (text) => {
      const pcm = tonePcm(voiceTiming(text));
      const frames = [];
      for (let i = 0; i < pcm.length; i += 1920) frames.push(pcm.subarray(i, Math.min(pcm.length, i + 1920)));
      queue.push({ frames, first: true });
    };
    const pump = () => {
      if (pumping) return;
      pumping = true;
      const gen = generation;
      const step = () => {
        if (gen !== generation) {
          pumping = false;
          return;
        }
        const head = queue[0];
        if (!head) {
          pumping = false;
          return;
        }
        if (head.flush !== undefined) {
          queue.shift();
          ws.send(JSON.stringify({ type: 'Flushed', sequence_id: head.flush }));
          log.push({ t: Date.now(), vendor: 'aura', event: 'Flushed' });
          step();
          return;
        }
        const delay = head.first ? 115 : 21;
        head.first = false;
        setTimeout(() => {
          if (gen !== generation) {
            pumping = false;
            return;
          }
          const frame = head.frames.shift();
          if (frame) ws.send(frame);
          if (!head.frames.length) queue.shift();
          step();
        }, delay);
      };
      step();
    };
    const takeSentences = (all) => {
      const cut = all ? buffer.length : Math.max(buffer.lastIndexOf('. '), buffer.lastIndexOf('! '), buffer.lastIndexOf('? ')) + 2;
      if (cut < 2 && !all) return;
      const text = buffer.slice(0, cut);
      buffer = buffer.slice(cut);
      if (text.trim()) enqueueSpeech(text);
    };
    ws.onMessage((message) => {
      if (typeof message !== 'string') return;
      const m = JSON.parse(message);
      if (m.type === 'Speak') {
        log.push({ t: Date.now(), vendor: 'aura', event: 'Speak', text: m.text });
        buffer += m.text;
        takeSentences(false);
        pump();
      } else if (m.type === 'Flush') {
        log.push({ t: Date.now(), vendor: 'aura', event: 'Flush' });
        takeSentences(true);
        queue.push({ flush: sequence++ });
        pump();
      } else if (m.type === 'Clear') {
        log.push({ t: Date.now(), vendor: 'aura', event: 'Clear' });
        generation += 1;
        pumping = false;
        queue = [];
        buffer = '';
        setTimeout(() => ws.send(JSON.stringify({ type: 'Cleared', sequence_id: sequence++ })), 40);
      } else if (m.type === 'Close') {
        ws.close({ code: 1000 });
      }
    });
    ws.onClose(() => log.push({ t: Date.now(), vendor: 'aura', event: 'close' }));
  });
}
