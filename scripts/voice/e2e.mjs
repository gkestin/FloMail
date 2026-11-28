/**
 * Real-browser check of the voice sync contract (docs/VOICE-V3.md §3, §8).
 *
 *   node scripts/voice/e2e.mjs                 MOCK mode: vendor sockets emulated (e2e-mocks.mjs)
 *   VOICE_E2E_GRANTS='<json VoiceGrants>' node scripts/voice/e2e.mjs
 *                                              LIVE mode: real vendors with short-lived tokens. One
 *                                              VoiceGrants object runs the first scenario (tokens are
 *                                              single-use); an array runs one scenario per element.
 *   VOICE_E2E_ONLY=barge   run one scenario     VOICE_E2E_KEEP=1   keep traces even when green
 *   VOICE_E2E_URL=http://localhost:3000         use an already running dev server
 *   VOICE_E2E_SHOTS=<dir>                       save a screenshot every 2 s (to look at the UI)
 *
 * Chromium gets a fake microphone that plays WAVs built from scripts/voice/fixtures/*.pcm.
 * The page is the dev harness (src/app/dev/voice-harness): real engine, scripted brain.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTimeline } from './e2e-audio.mjs';
import { MOCK_URLS, createEcho, installAura, installElevenLabsTts, installFlux, installScribe } from './e2e-mocks.mjs';
import { checkA11y, checkBargeIn, checkCaptions, checkControls, checkFallback, checkMetrics, checkOrder } from './e2e-checks.mjs';
import { checkAutoPause, checkEcho, checkInboxNavigation, checkUndoSend } from './e2e-checks-review.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'flomail-voice-e2e-'));
const LIVE_SETS = process.env.VOICE_E2E_GRANTS ? [JSON.parse(process.env.VOICE_E2E_GRANTS)].flat() : [];
const LIVE = LIVE_SETS.length > 0;
const ONLY = process.env.VOICE_E2E_ONLY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── dev server ────────────────────────────────────────────────────────────────
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startDevServer() {
  if (process.env.VOICE_E2E_URL) return { url: process.env.VOICE_E2E_URL.replace(/\/$/, ''), stop: () => undefined };
  const port = await freePort();
  // Turbopack refuses a symlinked node_modules (git worktrees share one): use webpack there.
  const symlinked = fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink();
  const args = ['next', 'dev', '-p', String(port), ...(symlinked ? ['--webpack'] : [])];
  const env = {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_FIREBASE_API_KEY: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'placeholder-api-key',
    NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || 'placeholder.firebaseapp.com',
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'placeholder',
    NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || 'placeholder.appspot.com',
    NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '1',
    NEXT_PUBLIC_FIREBASE_APP_ID: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '1:1:web:1',
  };
  const logFile = path.join(work, 'next-dev.log');
  const out = fs.openSync(logFile, 'w');
  const child = spawn('npx', args, { cwd: root, env, stdio: ['ignore', out, out], detached: true });
  const url = `http://localhost:${port}`;
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  };
  const deadline = Date.now() + 180_000;
  process.stdout.write(`starting next dev on :${port}${symlinked ? ' (webpack: node_modules is a symlink)' : ''} `);
  for (;;) {
    if (child.exitCode !== null) throw new Error(`next dev exited (${child.exitCode}). Log: ${logFile}`);
    try {
      const res = await fetch(`${url}/dev/voice-harness`, { signal: AbortSignal.timeout(120_000) });
      if (res.ok) break;
      if (res.status >= 500) throw new Error(`harness page answered ${res.status}. Log: ${logFile}`);
    } catch (e) {
      if (String(e.message).includes('harness page answered')) {
        stop();
        throw e;
      }
    }
    if (Date.now() > deadline) {
      stop();
      throw new Error(`next dev did not come up. Log: ${logFile}`);
    }
    process.stdout.write('.');
    await sleep(1000);
  }
  console.log(' ready');
  return { url, stop };
}

// ── one browser per scenario (the fake-microphone file is a launch flag) ────────
async function runScenario(base, scenario, liveGrants) {
  const timeline = buildTimeline(scenario.audio, path.join(work, `${scenario.id}.wav`));
  const browser = await chromium.launch({
    headless: process.env.VOICE_E2E_HEADED !== '1',
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${timeline.file}`, '--autoplay-policy=no-user-gesture-required'],
    ...(LIVE && process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } } : {}),
  });
  const vendorLog = [];
  const consoleLog = [];
  // Scenario-driven "user speech" (flux.say) and the agent's voice leaking into the recogniser (echo).
  const flux = { say: () => undefined };
  const echo = scenario.echo ? createEcho() : undefined;
  try {
    const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 420, height: 800 } });
    const page = await context.newPage();
    page.on('console', (m) => consoleLog.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => consoleLog.push(`[pageerror] ${e.message}`));

    const params = new URLSearchParams(scenario.query ?? {});
    if (LIVE) {
      params.set('grants', Buffer.from(JSON.stringify(liveGrants)).toString('base64'));
    } else {
      const state = { fluxFails: scenario.fluxFails ?? 0, elevenPaymentRequired: !!scenario.elevenPaymentRequired };
      await installFlux(page, { utterances: timeline.utterances, log: vendorLog, fail: () => state.fluxFails-- > 0, control: flux, echo });
      await installScribe(page, { utterances: timeline.utterances, log: vendorLog, splitCommits: !!scenario.scribeSplitCommits });
      await installElevenLabsTts(page, { log: vendorLog, paymentRequired: () => state.elevenPaymentRequired, echo });
      await installAura(page, { log: vendorLog });
      // The token route: first provider in the scenario's order that the client has not excluded.
      await page.addInitScript(
        ({ urls, order }) => {
          const far = Date.now() + 15 * 60_000;
          const stt = {
            'deepgram-flux': { provider: 'deepgram-flux', token: 'mock-jwt', expiresAt: Date.now() + 60_000, url: urls.flux, model: 'flux-general-en', eotThreshold: 0.6, eotTimeoutMs: 3000, keyterms: ['Parth Nikumbh', 'FloMail'] },
            'elevenlabs-scribe': { provider: 'elevenlabs-scribe', token: 'sutkn_mock', expiresAt: far, url: urls.scribe, model: 'scribe_v3_live', vadSilenceSecs: 0.6, keyterms: ['Parth Nikumbh', 'FloMail'] },
          };
          const tts = {
            elevenlabs: { provider: 'elevenlabs', token: 'sutkn_mock', expiresAt: far, url: urls.eleven, model: 'eleven_flash_v2_5', voiceId: '21m00Tcm4TlvDq8ikWAM', sampleRate: 24000, speed: 1 },
            'deepgram-aura': { provider: 'deepgram-aura', token: 'mock-jwt', expiresAt: Date.now() + 60_000, url: urls.aura, model: 'aura-2-thalia-en', sampleRate: 24000 },
          };
          window.__voiceGrants = (request) => {
            const s = order.stt.find((p) => !(request.exclude?.stt ?? []).includes(p));
            const t = order.tts.find((p) => !(request.exclude?.tts ?? []).includes(p));
            const out = { available: { stt: order.stt, tts: order.tts } };
            if (request.want.includes('stt') && s) out.stt = stt[s];
            if (request.want.includes('tts') && t) out.tts = tts[t];
            return out;
          };
        },
        { urls: MOCK_URLS, order: scenario.providers ?? { stt: ['deepgram-flux', 'elevenlabs-scribe'], tts: ['elevenlabs', 'deepgram-aura'] } },
      );
    }

    if (scenario.brain) await page.addInitScript(scenario.brain);
    await page.goto(`${base}/dev/voice-harness?${params.toString()}`, { waitUntil: 'load', timeout: 120_000 });
    await page.waitForSelector('[data-testid="harness-start"]', { timeout: 60_000 });
    // In-page sampler: DOM captions + audio positions at the same instant, every 40 ms.
    await page.evaluate(() => {
      window.__domLog = [];
      setInterval(() => {
        const probe = window.__voiceProbe ? window.__voiceProbe() : null;
        window.__domLog.push({
          t: performance.now(),
          state: document.querySelector('[data-testid="voice-state"]')?.getAttribute('data-state') ?? null,
          label: document.querySelector('[data-testid="voice-state"]')?.textContent ?? null,
          title: document.querySelector('[data-testid="voice-title"]')?.getAttribute('data-title') ?? null,
          pendingSend: !!document.querySelector('[data-testid="harness-pending-send"]'),
          announce: document.querySelector('[data-testid="voice-announcer"]')?.textContent ?? null,
          statusRegions: document.querySelectorAll('[role="status"]').length,
          items: [...document.querySelectorAll('[data-voice-item]')].map((el) => ({
            kind: el.getAttribute('data-voice-item'),
            id: el.getAttribute('data-item-id'),
            interim: el.getAttribute('data-interim'),
            reveal: el.getAttribute('data-reveal'),
            status: el.getAttribute('data-status'),
            text: (el.querySelector('[data-testid="user-text"], [data-testid="caption-text"]') ?? el).textContent,
            parts: [...el.querySelectorAll('[data-reading-part]')].map((p) => ({ part: Number(p.getAttribute('data-reading-part')), reveal: p.getAttribute('data-reveal'), text: p.textContent })),
            interrupted: !!el.querySelector('[data-testid="caption-interrupted"]'),
          })),
          audio: probe?.audio ?? null,
        });
      }, 40);
    });
    if (scenario.query?.autostart !== '1') await page.click('[data-testid="harness-start"]');
    let shot = 0;
    const shots = process.env.VOICE_E2E_SHOTS
      ? setInterval(() => void page.screenshot({ path: path.join(process.env.VOICE_E2E_SHOTS, `${scenario.id}-${String(shot++).padStart(2, '0')}.png`) }).catch(() => undefined), 2000)
      : null;

    const marks = {};
    const tools = {
      waitFor: (predicate, ms = 20_000) => waitFor(page, predicate, ms),
      mark: async (name) => (marks[name] = await page.evaluate(() => performance.now())),
      sleep,
      marks,
      vendorLog,
      flux,
      /** Polls a Node-side condition (what the mock vendors saw). */
      until: async (condition, ms = 20_000) => {
        const deadline = Date.now() + ms;
        while (!condition() && Date.now() < deadline) await sleep(50);
        return condition();
      },
    };
    if (scenario.drive) await scenario.drive(page, tools);
    const done = await waitFor(page, scenario.until, scenario.timeoutMs ?? 45_000);
    await sleep(scenario.settleMs ?? 400);
    if (shots) clearInterval(shots);
    const data = await page.evaluate(() => ({
      trace: window.__voiceTrace,
      dom: window.__domLog,
      probe: window.__voiceProbe(),
      timings: document.querySelector('[data-testid="voice-timings"]')?.textContent ?? null,
      a11y: {
        transcriptLive: document.querySelector('[data-testid="voice-transcript"]')?.getAttribute('aria-live') ?? null,
        transcriptRelevant: document.querySelector('[data-testid="voice-transcript"]')?.getAttribute('aria-relevant') ?? null,
        announcerLive: document.querySelector('[data-testid="voice-announcer"]')?.getAttribute('aria-live') ?? null,
      },
    }));
    return { ...data, vendorLog, consoleLog, timeline, marks, completed: done };
  } finally {
    await browser.close();
  }
}

/** Polls the engine trace in the page until `predicate(trace)` (a serialized function) holds. */
async function waitFor(page, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await page.evaluate(`(${predicate})(window.__voiceTrace || [])`).catch(() => false);
    if (ok) return true;
    if (Date.now() > deadline) return false;
    await sleep(150);
  }
}

// ── scenarios ─────────────────────────────────────────────────────────────────
/**
 * Brain script for the barge-in scenario (runs in the page): the reply is still
 * streaming when the user says "Stop" — paragraphs keep coming every 1.5 s and a
 * late line must never be shown or spoken.
 */
function slowReadingBrain() {
  const turnDone = { delayMs: 5, event: { type: 'turn_done' } };
  window.__mockTurn = (request) => {
    if (request.event === 'open') return [{ delayMs: 100, event: { type: 'speak', kind: 'canned', text: 'Ready.' } }, turnDone];
    if (/skip/i.test(request.text || '')) return [{ delayMs: 200, event: { type: 'speak', kind: 'canned', text: 'Skipped. Next is a receipt from Klarna.' } }, turnDone];
    const reply = 'Archived. Next up is a long note from Parth Nikumbh about Thanksgiving dinner, which I will read to you now in full.';
    const steps = [
      { delayMs: 150, event: { type: 'tool_started', name: 'archive_thread', label: 'Archiving…' } },
      { delayMs: 200, event: { type: 'action', action: 'archive', threadIds: ['t1'], label: "Archived — Klarna: 'Use Klarna everywhere'", undoUntil: Date.now() + 5000 } },
      { delayMs: 10, event: { type: 'tool_finished', name: 'archive_thread', label: 'Archived', ok: true } },
    ];
    (reply.match(/\S+\s*/g) || [reply]).forEach((text, i) => steps.push({ delayMs: i === 0 ? 300 : 25, event: { type: 'assistant_text', text, final: false } }));
    steps.push({ delayMs: 20, event: { type: 'assistant_text', text: reply, final: true } });
    const paragraphs = ['Hi Greg, quick note about Thanksgiving dinner on Thursday.', 'Could you bring the cranberry sauce you made last year?', 'Let me know if your parents are joining us.', 'See you Thursday. Parth'];
    paragraphs.forEach((text, part) => steps.push({ delayMs: 1500, event: { type: 'speak', kind: 'email', text, label: 'Parth Nikumbh', ref: { threadId: 't2', messageId: 'm2', part, parts: paragraphs.length } } }));
    steps.push({ delayMs: 1500, event: { type: 'speak', kind: 'canned', text: 'MUST-NOT-APPEAR after the interruption.' } });
    steps.push(turnDone);
    return steps;
  };
}

const turnFinished = (n) => `(trace) => trace.filter((e) => e.type === 'turn_end').length >= ${n} && trace.filter((e) => e.type === 'state').at(-1)?.state === 'listening'`;

const scenarios = [
  {
    id: 'sync',
    title: LIVE ? 'LIVE: one spoken command, end to end' : 'Flux + ElevenLabs: one spoken command, end to end',
    audio: [{ silence: 2500 }, { say: 'short' }, { silence: 60_000 }],
    // Like the app: the session starts on mount (React StrictMode mounts twice in dev).
    query: { autostart: '1' },
    until: turnFinished(2),
    timeoutMs: 70_000,
    checks: (run) => [...checkOrder(run, { live: LIVE }), ...checkCaptions(run, { alignment: run.probe.tts === 'elevenlabs', live: LIVE }), ...checkMetrics(run), ...checkA11y(run)],
  },
  {
    id: 'barge',
    title: LIVE ? 'LIVE: "Stop" while the agent is speaking' : 'Barge-in: "Stop. Skip this one." while the agent is speaking',
    audio: [{ silence: 2500 }, { say: 'short' }, { silence: 5200 }, { say: 'stop' }, { silence: 60_000 }],
    brain: slowReadingBrain,
    until: turnFinished(3),
    timeoutMs: 80_000,
    checks: (run) => checkBargeIn(run, { live: LIVE }),
  },
  {
    id: 'barge-scribe',
    mockOnly: true,
    title: 'Barge-in on Scribe: "Stop." and "Skip this one." arrive as two commits — the first is local, the second is the turn',
    audio: [{ silence: 2500 }, { say: 'short' }, { silence: 5200 }, { say: 'stop' }, { silence: 60_000 }],
    providers: { stt: ['elevenlabs-scribe'], tts: ['elevenlabs', 'deepgram-aura'] },
    scribeSplitCommits: true,
    brain: slowReadingBrain,
    until: turnFinished(3),
    timeoutMs: 80_000,
    checks: (run) => checkBargeIn(run, { live: false, twoCommits: true }),
  },
  {
    id: 'echo',
    mockOnly: true,
    title: 'Echo: a long reply leaks into the recogniser and never interrupts itself; "Archive it." right after "Archived…" is sent verbatim',
    audio: [{ silence: 2500 }, { say: 'short' }, { silence: 120_000 }],
    echo: true,
    brain: echoBrain,
    drive: driveEcho,
    until: turnFinished(3),
    settleMs: 1500, // the recogniser ends the last echoed turn 0.7 s after the agent's last word
    timeoutMs: 80_000,
    checks: (run) => checkEcho(run),
  },
  {
    id: 'undo',
    mockOnly: true,
    title: '"Stop!" while a send is pending: undone at once on interim text, shown and spoken, no model turn',
    audio: [{ silence: 2500 }, { say: 'short' }, { silence: 120_000 }],
    brain: sendBrain,
    drive: driveUndo,
    until: `(trace) => trace.some((e) => e.type === 'undo_result') && trace.filter((e) => e.type === 'state').at(-1)?.state === 'listening'`,
    timeoutMs: 60_000,
    checks: (run) => checkUndoSend(run),
  },
  {
    id: 'idle',
    mockOnly: true,
    title: 'Auto-pause: idle and hidden tab close the mic and the sockets; one tap resumes; voice mode on the inbox',
    audio: [{ silence: 120_000 }],
    query: { idle: '3000', hidden: '1500', thread: '0' },
    drive: driveIdle,
    until: `(trace) => trace.filter((e) => e.type === 'auto_pause').length >= 2`,
    timeoutMs: 40_000,
    checks: (run) => checkAutoPause(run),
  },
  {
    id: 'inbox',
    mockOnly: true,
    title: 'The brain navigates to the inbox: voice mode stays up and nothing is echoed back; a thread opened by hand is',
    audio: [{ silence: 2500 }, { say: 'short' }, { silence: 120_000 }],
    brain: inboxBrain,
    drive: driveInbox,
    until: turnFinished(5),
    timeoutMs: 70_000,
    checks: (run) => checkInboxNavigation(run),
  },
  {
    id: 'controls',
    mockOnly: true,
    title: 'Controls: typed turn, tap to interrupt, Pause (zero cost), typed turn while paused, Resume',
    audio: [{ silence: 120_000 }],
    drive: driveControls,
    until: `(trace) => trace.filter((e) => e.type === 'ready').length >= 2`,
    timeoutMs: 20_000,
    checks: (run) => checkControls(run),
  },
  {
    id: 'tts-fallback',
    mockOnly: true,
    title: 'ElevenLabs answers payment_required → Deepgram Aura, with a notice',
    audio: [{ silence: 2500 }, { say: 'short' }, { silence: 60_000 }],
    elevenPaymentRequired: true,
    until: turnFinished(2),
    timeoutMs: 70_000,
    checks: (run) => [...checkFallback(run, { kind: 'tts', from: 'elevenlabs', to: 'deepgram-aura', notice: /ElevenLabs voice isn't available.*Deepgram/ }), ...checkCaptions(run, { alignment: false }), ...checkOrder(run, {})],
  },
  {
    id: 'stt-fallback',
    mockOnly: true,
    title: 'Deepgram Flux socket keeps failing → ElevenLabs Scribe, with a notice',
    audio: [{ silence: 4500 }, { say: 'short' }, { silence: 60_000 }],
    fluxFails: 99,
    until: turnFinished(2),
    timeoutMs: 70_000,
    checks: (run) => [...checkFallback(run, { kind: 'stt', from: 'deepgram-flux', to: 'elevenlabs-scribe', notice: /Deepgram Flux isn't available.*ElevenLabs Scribe/ }), ...checkOrder(run, {})],
  },
];

// ── reviewer scenarios: brains (run in the page) and drivers ────────────────────
/** A reply longer than 8 s that begins with "Archived." and contains "reply", "send" and "no". */
function echoBrain() {
  const turnDone = { delayMs: 5, event: { type: 'turn_done' } };
  let spoken = 0;
  window.__mockTurn = (request) => {
    if (request.event === 'open') return [{ delayMs: 100, event: { type: 'speak', kind: 'canned', text: 'Ready.' } }, turnDone];
    spoken += 1;
    if (spoken > 1) return [{ delayMs: 150, event: { type: 'speak', kind: 'canned', text: 'That one is gone too.' } }, turnDone];
    const reply = 'Archived. Next up is a long note from Parth Nikumbh about Thanksgiving dinner on Thursday, and you can reply to it, send a quick no, or snooze it until Monday morning, so just tell me which.';
    const steps = [
      { delayMs: 150, event: { type: 'tool_started', name: 'archive_thread', label: 'Archiving…' } },
      { delayMs: 200, event: { type: 'action', action: 'archive', threadIds: ['t1'], label: "Archived — Klarna: 'Use Klarna everywhere'", undoUntil: Date.now() + 5000 } },
      { delayMs: 10, event: { type: 'tool_finished', name: 'archive_thread', label: 'Archived', ok: true } },
    ];
    (reply.match(/\S+\s*/g) || [reply]).forEach((text, i) => steps.push({ delayMs: i === 0 ? 300 : 25, event: { type: 'assistant_text', text, final: false } }));
    steps.push({ delayMs: 20, event: { type: 'assistant_text', text: reply, final: true } });
    steps.push(turnDone);
    return steps;
  };
}

async function driveEcho(page, { waitFor, mark, flux, vendorLog, until }) {
  await waitFor(turnFinished(2), 40_000); // greeting, then the long reply, played to its end
  await mark('replyEnded');
  // The recogniser closes the echoed turn ~0.7 s after the agent's last word; the user speaks right then.
  await until(() => vendorLog.some((v) => v.vendor === 'flux' && v.event === 'EchoEndOfTurn' && /which\.$/.test(v.text)), 5000);
  flux.say('Archive it.', 600);
  await mark('userSpoke');
}

/** A turn that arms a send (9 s undo window) and says so; the harness answers the undo action. */
function sendBrain() {
  const turnDone = { delayMs: 5, event: { type: 'turn_done' } };
  const draft = { to: ['dana@example.com'], subject: 'Budget', body: 'Hi Dana — approved. Greg', type: 'new' };
  window.__actions = [];
  window.__mockAction = (kind) => {
    window.__actions.push({ kind, t: performance.now() });
    return { ok: true, events: [{ type: 'send_cancelled', draftId: 'd1' }, { type: 'draft', draft }], spoken: 'Okay — not sent. The draft is still here.' };
  };
  window.__mockTurn = (request) => {
    if (request.event === 'open') return [{ delayMs: 100, event: { type: 'speak', kind: 'canned', text: 'Ready.' } }, turnDone];
    window.__commitAt = Date.now() + 9000;
    return [
      { delayMs: 150, event: { type: 'tool_started', name: 'send_email', label: 'Sending…' } },
      { delayMs: 150, event: { type: 'send_pending', pending: { draftId: 'd1', to: ['dana@example.com'], subject: 'Budget', commitAt: window.__commitAt } } },
      { delayMs: 10, event: { type: 'tool_finished', name: 'send_email', label: 'Sending in 9 s', ok: true } },
      { delayMs: 20, event: { type: 'speak', kind: 'canned', text: 'Sending to Dana. Say undo to take it back, or tell me what is next whenever you are ready for it.' } },
      turnDone,
    ];
  };
}

async function driveUndo(page, { waitFor, mark, sleep, flux }) {
  await waitFor(`(trace) => trace.some((e) => e.type === 'event' && e.event === 'send_pending')`, 30_000);
  await waitFor(`(trace) => { const p = trace.findIndex((e) => e.type === 'event' && e.event === 'send_pending'); return trace.slice(p).some((e) => e.type === 'audio_started'); }`);
  await sleep(700); // the agent is in the middle of "Sending to Dana. Say undo…"
  await mark('stop');
  flux.say('Stop!', 900);
  await waitFor(`(trace) => trace.some((e) => e.type === 'undo_result')`);
  // Stay past the original commit time: the cancelled send must never be committed.
  const remaining = await page.evaluate(() => window.__commitAt - Date.now());
  await sleep(Math.max(0, remaining) + 1200);
  await mark('afterCommitTime');
}

async function driveIdle(page, { waitFor, mark, sleep, marks, vendorLog }) {
  const pauses = (n) => `(trace) => trace.filter((e) => e.type === 'auto_pause').length >= ${n}`;
  const lastState = (s) => `(trace) => trace.filter((e) => e.type === 'state').at(-1)?.state === '${s}'`;
  await waitFor(pauses(1), 25_000);
  await mark('idlePause');
  await sleep(400);
  const bytes = vendorLog.audio ?? 0;
  await sleep(1500);
  marks.micBytesWhilePaused = (vendorLog.audio ?? 0) - bytes; // what the recogniser received while "paused"
  await mark('quietEnd');
  await page.click('[data-testid="voice-mic"]'); // ONE tap resumes
  await waitFor(lastState('listening'));
  await mark('resumed');
  await sleep(300);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await mark('hidden');
  await waitFor(pauses(2), 10_000);
  await mark('hiddenPause');
}

/** "Back to the inbox" as a brain decision; a thread opened by hand gets an intro. */
function inboxBrain() {
  const turnDone = { delayMs: 5, event: { type: 'turn_done' } };
  let turns = 0;
  window.__mockTurn = (request) => {
    if (request.event === 'open') return [{ delayMs: 100, event: { type: 'speak', kind: 'canned', text: 'Ready.' } }, turnDone];
    if (request.event === 'focus_changed') {
      const intro = request.focus?.threadId === 't2' ? 'Parth Nikumbh, about Thanksgiving dinner.' : 'Klarna, a promotion.';
      return [{ delayMs: 150, event: { type: 'speak', kind: 'intro', text: intro } }, turnDone];
    }
    turns += 1;
    if (turns === 1) return [{ delayMs: 150, event: { type: 'navigate', target: { kind: 'inbox' } } }, { delayMs: 30, event: { type: 'speak', kind: 'canned', text: 'Back in the inbox. Two are unread.' } }, turnDone];
    // "Next" on the last thread of the list: the navigation changes nothing.
    return [{ delayMs: 150, event: { type: 'navigate', target: { kind: 'next' } } }, { delayMs: 30, event: { type: 'speak', kind: 'canned', text: 'That was the last one.' } }, turnDone];
  };
}

async function driveInbox(page, { waitFor, mark, sleep, flux }) {
  await waitFor(turnFinished(2), 40_000); // greeting; "Archive it." → the brain goes to the inbox
  await mark('inInbox');
  await sleep(1200);
  await page.evaluate(() => window.__openThread('t2')); // the user opens the last thread by hand
  await mark('byHand');
  await waitFor(turnFinished(3));
  flux.say('Next.', 900); // the brain navigates "next" — there is none
  await waitFor(turnFinished(4));
  await mark('noop');
  await sleep(4600); // longer than the marker grace
  await page.evaluate(() => window.__openThread('t1')); // …and later the user opens another thread by hand
  await mark('byHandAgain');
}

/** Keyboard, tap-to-interrupt, Pause, a typed turn while paused, Resume — the controls, with no speech at all. */
async function driveControls(page, { waitFor, mark, sleep }) {
  const lastState = (s) => `(trace) => trace.filter((e) => e.type === 'state').at(-1)?.state === '${s}'`;
  const type = async (text) => {
    if (!(await page.locator('[data-testid="voice-input"]').count())) await page.click('[data-testid="voice-keyboard"]');
    await page.fill('[data-testid="voice-input"]', text);
    await page.keyboard.press('Enter');
  };
  await waitFor(`(trace) => trace.some((e) => e.type === 'turn_end') && trace.filter((e) => e.type === 'state').at(-1)?.state === 'listening'`);
  await type('Summarize this one');
  await waitFor(lastState('speaking'));
  await sleep(1500);
  await mark('tap');
  await page.click('[data-testid="voice-mic"]'); // tap while speaking = interrupt
  await waitFor(lastState('listening'));
  await sleep(600);
  await mark('pause');
  await page.click('[data-testid="voice-pause"]');
  await waitFor(lastState('paused'));
  await sleep(700);
  await mark('typedWhilePaused');
  await type('And the next one');
  await waitFor(`(trace) => trace.filter((e) => e.type === 'turn_end').length >= 3`);
  await sleep(500);
  await mark('resume');
  await page.click('[data-testid="voice-mic"]'); // tap while paused = resume
  await waitFor(lastState('listening'));
  await mark('end');
}

// ── main ──────────────────────────────────────────────────────────────────────
const server = await startDevServer();
const rows = [];
let failed = 0;
try {
  let selected = scenarios.filter((s) => (!ONLY || s.id === ONLY) && !(LIVE && s.mockOnly));
  // LIVE tokens are single-use: one scenario per set of grants (the last one may use the rest for reconnects).
  if (LIVE) selected = selected.slice(0, LIVE_SETS.length);
  for (const [index, scenario] of selected.entries()) {
    process.stdout.write(`\n▶ ${scenario.title}\n`);
    let run;
    let results;
    try {
      run = await runScenario(server.url, scenario, index === selected.length - 1 ? LIVE_SETS.slice(index) : [LIVE_SETS[index]]);
      results = [{ name: 'scenario ran to the end', pass: run.completed, detail: run.completed ? '' : `timed out; last state ${run.probe?.state}` }, ...scenario.checks(run)];
    } catch (e) {
      results = [{ name: 'scenario ran to the end', pass: false, detail: String(e && e.stack ? e.stack : e).split('\n').slice(0, 3).join(' | ') }];
    }
    const bad = results.filter((r) => !r.pass);
    failed += bad.length;
    for (const r of results) {
      rows.push({ scenario: scenario.id, ...r });
      console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
    }
    if (run && (bad.length || process.env.VOICE_E2E_KEEP === '1')) {
      const file = path.join(work, `${scenario.id}.trace.json`);
      fs.writeFileSync(file, JSON.stringify({ trace: run.trace, vendorLog: run.vendorLog, consoleLog: run.consoleLog, probe: run.probe, dom: run.dom }, null, 1));
      console.log(`  trace: ${file}`);
    }
  }
} finally {
  server.stop();
}

console.log(`\n${LIVE ? 'LIVE' : 'MOCK'} voice e2e: ${rows.filter((r) => r.pass).length} passed, ${failed} failed`);
console.log(rows.map((r) => `${r.pass ? 'PASS' : 'FAIL'} | ${r.scenario.padEnd(12)} | ${r.name}`).join('\n'));
if (!failed && process.env.VOICE_E2E_KEEP !== '1') fs.rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
