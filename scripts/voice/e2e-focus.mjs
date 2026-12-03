/**
 * Real-browser check of the focus screen (docs/VOICE-UX.md §17) against the shared contract
 * fixtures (scripts/voice/fixtures/contract/*.json): the dev harness (/dev/voice-harness?screen=focus)
 * runs the real engine + VoiceFocusScreen; the brain replays the fixture's events for each request;
 * the speech vendors are mocked (e2e-mocks.mjs). The user's words come from the mocked recogniser
 * (`flux.say`), taps and keys from Playwright.
 *
 *   node scripts/voice/e2e-focus.mjs                 all scenarios, phone 390×844 + desktop 1280×800
 *   VOICE_E2E_ONLY=archive                           one scenario
 *   VOICE_E2E_URL=http://localhost:3000              reuse a running dev server
 *   VOICE_E2E_SHOTS=docs/voice-ux/build-shots        where screenshots go (default: a temp dir)
 *   VOICE_E2E_VIEWPORT=phone|desk                    one viewport only
 *   VOICE_E2E_TOUR_N=3                               the v2 tour on its first N emails only
 *   VOICE_E2E_DUMP=/tmp/rs                           read-sync: each read's trace, screen samples and audio schedule as JSON
 *
 * Asserts: ≥ 350 ms of silence between the ack and the next intro; the next card's header is on
 * screen before its intro is heard; nothing highlighted ahead of the audio; ≤ 1 emphasized button
 * and ≤ 1 T1 element in every frame; receipts dim at ~1 s and leave at RECEIPT_MS; failures persist;
 * reduced motion = no transforms; idle frames are identical.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildTimeline } from './e2e-audio.mjs';
import { MOCK_URLS, createEcho, installAura, installElevenLabsTts, installFlux, installScribe, installSystemVoice, voiceTiming } from './e2e-mocks.mjs';
import { prepareReadSync, readSyncScenarios } from './e2e-read-sync.mjs';
import { startNextDev } from './e2e-server.mjs';
import { completeToolsFixture, loadToolsFixture, toolsMail } from './e2e-tools.mjs';
import { toolsScenarios } from './e2e-tools-scenarios.mjs';
import { v2Scenarios } from './e2e-v2-scenarios.mjs';
import { prepareTour, tourScenarios } from './e2e-v2-tour.mjs';
import { prepareRealMail, realMailScenarios } from './e2e-v2-realmail.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'flomail-voice-focus-'));
const SHOTS = process.env.VOICE_E2E_SHOTS ? path.resolve(root, process.env.VOICE_E2E_SHOTS) : path.join(work, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const ONLY = process.env.VOICE_E2E_ONLY;
/** VOICE_E2E_UI=v1|v2: which voice screen the harness shows (VOICE-UX-V2; the harness default otherwise). */
const UI = process.env.VOICE_E2E_UI;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FIXTURES = path.join(root, 'scripts', 'voice', 'fixtures', 'contract');
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };

// ── fixtures → mailbox + brain ────────────────────────────────────────────────
function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
}

/** Extra mail so the queue / rail look like a real morning (never acted on by the fixtures). */
const EXTRA = [
  { id: 'fx-registrar', from: 'Registrar <registrar@example.edu>', subject: 'Final exam room assignments', labels: ['INBOX'], body: 'Please confirm your final exam room by Friday. Rooms not confirmed will be reassigned.' },
  { id: 'fx-jordan', from: 'Jordan Pike <jordan@example.edu>', subject: 'Re: demo day equipment list', labels: ['INBOX'], body: 'Can you send the equipment list for demo day? I need it to book the carts.' },
  { id: 'fx-ana', from: 'Ana Ruiz <ana@example.com>', subject: 'Coffee next week?', labels: ['INBOX'], body: 'Want to grab coffee next week? Tuesday or Thursday afternoon works for me.' },
];

function mailFrom(fx, extra = true) {
  const threads = [...fx.setup.threads, ...(extra ? EXTRA : [])];
  return threads.map((t, i) => {
    const m = /^(.*?)\s*<(.+)>$/.exec(t.from);
    const from = m ? { name: m[1], email: m[2] } : { email: t.from };
    const date = new Date(Date.now() - (i + 1) * 47 * 60_000).toISOString();
    const message = {
      id: `${t.id}-m1`,
      threadId: t.id,
      snippet: t.body.slice(0, 120),
      subject: t.subject,
      from,
      to: [{ email: 'greg@example.com' }],
      date,
      body: t.body,
      isRead: !t.labels.includes('UNREAD'),
      labels: t.labels,
      listUnsubscribe: t.headers?.['List-Unsubscribe'],
    };
    return { id: t.id, subject: t.subject, snippet: message.snippet, lastMessageDate: date, participants: [from], isRead: message.isRead, labels: t.labels, messages: [message] };
  });
}

/** Runs in the page: replays the fixture turn that matches each request. */
function installBrain({ turns, delays, planOverride }) {
  const norm = (t) => (t || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
  const used = new Set();
  window.__requests = [];
  const matches = (fr, req) => {
    if ((fr.event || null) !== (req.event || null)) return false;
    if (fr.text) return norm(fr.text) === norm(req.text);
    if (fr.event === 'card_action') {
      const a = fr.voice?.cardAction;
      const b = req.voice?.cardAction;
      return !!a && !!b && a.kind === b.kind && a.threadId === b.threadId && !!a.retry === !!b.retry && (!a.ref || a.ref === b.ref) && (!a.undoId || a.undoId === b.undoId);
    }
    return true;
  };
  const fresh = (event) => {
    const e = JSON.parse(JSON.stringify(event));
    const now = Date.now();
    if (e.type === 'action') {
      if (e.undo) e.undo = { id: `u-${Math.random().toString(36).slice(2, 8)}`, expiresAt: now + 600_000 };
      if (e.undoUntil) e.undoUntil = now + 5000;
    }
    if (e.type === 'undone' && e.undoId) e.undoId = window.__lastUndoId ?? e.undoId;
    if (e.type === 'send_pending') e.pending = { ...e.pending, commitAt: now + 120_000, createdAt: now };
    if (e.type === 'pending_action') e.pending = { ...e.pending, commitAt: now + (window.__commitMs ?? 10_000) };
    if (e.type === 'results') {
      // A catch-up "since" this morning (the fixture's date is not today's).
      const nine = new Date();
      nine.setHours(9, 0, 0, 0);
      e.results = { ...e.results, at: now, ...(e.results.kind === 'catch_up' ? { since: nine.getTime() } : {}) };
    }
    if (e.type === 'item') e.header.date = now - 2 * 3_600_000;
    if (e.type === 'reading' && planOverride) e.plan = { ...planOverride, threadId: e.plan.threadId };
    return e;
  };
  window.__mockTurn = (request) => {
    window.__requests.push({ t: performance.now(), request: JSON.parse(JSON.stringify(request)) });
    const idx = turns.findIndex((t, i) => !used.has(i) && matches(t.request, request));
    if (idx < 0) return [{ delayMs: 120, event: { type: 'speak', kind: 'canned', text: 'Okay.' } }, { delayMs: 5, event: { type: 'turn_done' } }];
    used.add(idx);
    const first = delays?.[idx] ?? 180;
    return turns[idx].events.map((event, i) => {
      const e = fresh(event);
      if (e.type === 'action' && e.undo) window.__lastUndoId = e.undo.id;
      // A scenario's own slow step: `__delayMs` on the event.
      const own = e.__delayMs;
      delete e.__delayMs;
      return { delayMs: own ?? (i === 0 ? first : e.type === 'speak' || e.type === 'assistant_text' ? 30 : 12), event: e };
    });
  };
}

/** In-page sampler: what is on screen every 20 ms. */
function installSampler() {
  window.__dom = [];
  // The reading view over the email as designed (VOICE-UX-V2 §12.9) lights sentences with named highlights
  // (in the app's document or an email frame's), not [data-on] / [data-mk] elements.
  const lit = (root, name) => {
    const docs = [document];
    root.querySelectorAll('[data-voice-document] iframe').forEach((f) => {
      try {
        if (f.contentDocument) docs.push(f.contentDocument);
      } catch {
        /* cross-origin */
      }
    });
    for (const d of docs) {
      const h = d.defaultView?.CSS?.highlights?.get(name);
      const r = h ? [...h][0] : null;
      if (r) {
        const b = r.getBoundingClientRect();
        const fr = d.defaultView?.frameElement?.getBoundingClientRect();
        return { text: r.toString(), top: b.top + (fr?.top ?? 0) };
      }
    }
    return null;
  };
  const sample = () => {
    const root = document.querySelector('[data-testid="voice-focus"]');
    if (!root) return;
    const readLit = lit(root, 'vf-read');
    const markLit = lit(root, 'vf-read-mark');
    const stage = root.querySelector('[data-testid="vf-card"] > div');
    const cs = stage ? getComputedStyle(stage) : null;
    // The outcome row (VOICE-UX-V2 §10.6, §11.1): the first row (failure > pending > receipt).
    const outcome = root.querySelector('[data-testid="vf-pin"]');
    // "One highlight" (P4): the places with something tinted as heard — the summary, a lane line, a document, the identity name, the outcome row.
    const places = new Set([...root.querySelectorAll('[data-on]')].map((el) => el.closest('[data-testid="vf-summary"], [data-lane-item], [data-voice-document], [data-testid="vf-identity"], [data-testid="vf-pin"], [data-testid="vf-draft"]')).filter(Boolean));
    if (readLit) places.add('designed-read');
    window.__dom.push({
      t: performance.now(),
      displayed: root.getAttribute('data-displayed'),
      opacity: cs ? Number(cs.opacity) : null,
      transform: cs ? cs.transform : null,
      sender: root.querySelector('[data-testid="vf-sender"]')?.textContent ?? null,
      primaries: root.querySelectorAll('[data-primary="1"]').length,
      t1: places.size,
      // The AI summary being heard (it replaces v1's gist line, §12.3 A).
      gistT1: !!root.querySelector('[data-testid="vf-summary"] [data-on]'),
      bodyT1: !!root.querySelector('[data-voice-document] [data-on]') || !!readLit,
      pinOn: root.querySelector('[data-testid="vf-pin"] [data-on]')?.textContent ?? null,
      laneOn: root.querySelector('[data-lane-item] [data-on]')?.textContent ?? null,
      stage: root.querySelector('[data-testid="vf-stage"]')?.getAttribute('data-stage') ?? null,
      sentenceOn: root.querySelectorAll('[data-on="1"]').length + (readLit ? 1 : 0),
      onText: root.querySelector('[data-on="1"]')?.textContent ?? readLit?.text ?? null,
      paraActive: root.querySelector('p[data-state="active"]')?.getAttribute('data-block') ?? (readLit ? 'designed' : null),
      marked: root.querySelector('[data-mk="1"]')?.textContent ?? markLit?.text ?? null,
      reading: root.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state') ?? null,
      aside: root.querySelector('[data-testid="vf-aside"]') ? 'open' : root.querySelector('[data-testid="vf-aside-chip"]') ? 'chip' : null,
      pill: !!root.querySelector('[data-testid="vf-back-to-reading"]'),
      onPos: (() => {
        const on = root.querySelector('[data-on="1"]');
        const box = root.querySelector('[data-testid="vf-reading"]');
        if ((!on && !readLit) || !box) return null;
        const top = on ? on.getBoundingClientRect().top : readLit.top;
        const b = box.getBoundingClientRect();
        return { y: (top - b.top) / b.height, scrollable: box.scrollHeight > box.clientHeight + 4 };
      })(),
      outcome: outcome?.getAttribute('data-kind') ?? null,
      dim: outcome?.getAttribute('data-dim') ?? null,
      status: root.querySelector('[data-testid="vf-status"]')?.textContent ?? null,
      caption: root.querySelector('[data-testid="vf-caption"]')?.textContent ?? null,
    });
  };
  setInterval(sample, 20);
}

// ── one run ────────────────────────────────────────────────────────────────────
async function openPage(base, sc, viewport) {
  // A tools fixture (partial contract) is completed into whole events first (e2e-tools.mjs).
  const tools = sc.tools ? completeToolsFixture(loadToolsFixture(FIXTURES, sc.tools)) : null;
  // An inline mailbox + turns (the v2 scenarios), a tools fixture, or a contract fixture.
  const fx = sc.mail ? { setup: { threads: [] }, turns: [] } : sc.tools ? loadToolsFixture(FIXTURES, sc.tools) : fixture(sc.fixture);
  const timeline = buildTimeline(sc.audio ?? [{ silence: 120_000 }], path.join(work, `${sc.id}.wav`));
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${timeline.file}`, '--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ permissions: ['microphone'], viewport, reducedMotion: sc.reduced ? 'reduce' : 'no-preference', deviceScaleFactor: 2, ...(sc.userAgent ? { userAgent: sc.userAgent } : {}) });
  const page = await context.newPage();
  const vendorLog = [];
  const consoleLog = [];
  page.on('console', (m) => consoleLog.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => consoleLog.push(`[pageerror] ${e.message}`));
  const flux = { say: () => undefined };
  // `sc.echo`: the agent's voice comes back through the mic and the recogniser transcribes it (worst case: every word).
  const echo = sc.echo ? createEcho(typeof sc.echo === 'object' ? sc.echo : {}) : undefined;
  const scribe = sc.stt === 'elevenlabs-scribe';
  await installFlux(page, { utterances: timeline.utterances, log: vendorLog, fail: () => false, control: scribe ? undefined : flux, echo: scribe ? undefined : echo });
  await installScribe(page, { utterances: timeline.utterances, log: vendorLog, echo: scribe ? echo : undefined, control: scribe ? flux : undefined });
  await installElevenLabsTts(page, { log: vendorLog, paymentRequired: () => false, echo });
  await installAura(page, { log: vendorLog, echo });
  // "System voice": the browser's speechSynthesis, mocked (`sc.synth`: { boundaries }).
  if (sc.tts === 'webspeech') await installSystemVoice(page, sc.synth ?? {});
  await page.addInitScript(
    ({ urls, tts, stt }) => {
      const far = Date.now() + 15 * 60_000;
      // Like the token route: the vendor's NATIVE speed (ElevenLabs 0.7–1.2, Aura 0.7–1.5) from the setting asked for.
      const native = (asked, max) => Math.round(Math.min(max, Math.max(0.7, typeof asked === 'number' ? asked : 1)) * 100) / 100;
      window.__voiceGrants = (request) => {
        const out = { available: { stt: [stt], tts: [tts] } };
        const speed = request.prefer?.ttsSpeed;
        if (request.want.includes('stt'))
          out.stt =
            stt === 'elevenlabs-scribe'
              ? { provider: 'elevenlabs-scribe', token: 'sutkn_mock_stt', expiresAt: far, url: urls.scribe, model: 'scribe_v3_live', vadSilenceSecs: 0.6, keyterms: [] }
              : { provider: 'deepgram-flux', token: 'mock-jwt', expiresAt: Date.now() + 60_000, url: urls.flux, model: 'flux-general-en', eotThreshold: 0.7, eotTimeoutMs: 3000, keyterms: [] };
        if (request.want.includes('tts'))
          out.tts =
            tts === 'elevenlabs'
              ? { provider: 'elevenlabs', token: 'sutkn_mock', expiresAt: far, url: urls.eleven, model: 'eleven_flash_v2_5', voiceId: '21m00Tcm4TlvDq8ikWAM', sampleRate: 24000, speed: native(speed, 1.2) }
              : tts === 'webspeech'
                ? { provider: 'webspeech', lang: 'en-US', rate: typeof speed === 'number' ? speed : 1 }
                : { provider: 'deepgram-aura', token: 'mock-jwt', expiresAt: Date.now() + 60_000, url: urls.aura, model: 'aura-2-thalia-en', sampleRate: 24000, speed: native(speed, 1.5) };
        return out;
      };
    },
    { urls: MOCK_URLS, tts: sc.tts ?? 'elevenlabs', stt: sc.stt ?? 'deepgram-flux' },
  );
  await page.addInitScript((mail) => {
    window.__mockMail = mail;
  }, sc.mail ? sc.mail() : tools ? toolsMail(fx) : mailFrom(fx, sc.extraMail !== false));
  const baseTurns = tools ? tools.turns : fx.turns;
  await page.addInitScript(installBrain, { turns: sc.turns ? sc.turns(fx, baseTurns) : [...baseTurns, ...(sc.extraTurns ?? [])], delays: sc.delays, planOverride: sc.plan ?? null });
  // POST /api/agent/commit-pending: the fixture's commit events (a pending unsubscribe), else nothing.
  await page.addInitScript(
    ({ commits, commitMs }) => {
      if (commitMs) window.__commitMs = commitMs;
      window.__commits = [];
      window.__mockCommitPending = (kind) => {
        window.__commits.push({ t: performance.now(), kind });
        const c = commits.shift();
        return { events: c ? c.events : [] };
      };
    },
    { commits: tools?.commits ?? [], commitMs: sc.commitMs ?? null },
  );
  // POST /api/agent/action (undo_send, confirm_batch, cancel_batch): scripted events per kind.
  await page.addInitScript((actions) => {
    window.__actions = [];
    window.__mockAction = (kind) => {
      window.__actions.push({ t: performance.now(), kind });
      return { ok: true, events: actions[kind] ?? [] };
    };
  }, sc.actions ?? {});
  await page.addInitScript(installSampler);
  const params = new URLSearchParams({ screen: 'focus', autostart: '1', ...(UI ? { ui: UI } : {}), ...(sc.ui ? { ui: sc.ui } : {}), ...(sc.speed ? { speed: String(sc.speed) } : {}), ...(sc.query ?? {}) });
  if (sc.attention === 'full') params.set('attention', 'full');
  await page.goto(`${base}/dev/voice-harness?${params}`, { waitUntil: 'load', timeout: 120_000 });
  await page.waitForSelector('[data-testid="voice-focus"]', { timeout: 60_000 });
  // The Next.js dev indicator is not part of the app.
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
  return { browser, page, flux, vendorLog, consoleLog, fx, echo };
}

const trace = (page) => page.evaluate(() => window.__voiceTrace || []);
async function waitTrace(page, predicate, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const ok = await page.evaluate(`(${predicate})(window.__voiceTrace || [])`).catch(() => false);
    if (ok) return true;
    if (Date.now() > deadline) return false;
    await sleep(80);
  }
}
const turnsDone = (n) => `(t) => t.filter((e) => e.type === 'turn_end').length >= ${n} && t.filter((e) => e.type === 'state').at(-1)?.state === 'listening'`;
const shot = async (page, name, desktop) => {
  const file = path.join(SHOTS, `${desktop ? 'desk' : 'phone'}-${name}.png`);
  await page.screenshot({ path: file });
  return file;
};

/** Heard time (performance.now) of a scheduled context time. */
function heardAt(schedule, ctxStart) {
  return schedule.perf + (ctxStart - schedule.ctxTime) * 1000 + schedule.latencyMs;
}

/** Ack → intro: silence between the end of the ack's audio and the next intro's first sample; when it is heard. */
function ackToIntro(tr, schedule, introThread) {
  // The intro is `speak intro`, or (uncached) the model's words about the new email.
  const introStart = tr.find((e) => e.type === 'boundary' && e.boundary === 'start' && (e.kind === 'intro' || e.kind === 'model') && e.threadId === introThread);
  const intro = introStart ? schedule.entries.filter((x) => x.trackId === introStart.trackId).sort((a, b) => a.start - b.start)[0] : null;
  if (!intro) return null;
  const before = schedule.entries.filter((x) => x.start < intro.start && x.ms > 0);
  const last = before.sort((a, b) => a.start + a.ms / 1000 - (b.start + b.ms / 1000)).at(-1);
  const earcon = schedule.entries.filter((x) => x.earcon && x.start < intro.start).at(-1);
  return { silenceMs: last ? (intro.start - (last.start + last.ms / 1000)) * 1000 : Infinity, introHeard: heardAt(schedule, intro.start), earconHeard: earcon ? heardAt(schedule, earcon.start) : null, earcon: earcon?.earcon ?? null };
}

function framesOk(dom) {
  const bad = dom.filter((d) => d.primaries > 1 || d.t1 > 1);
  return { pass: bad.length === 0, detail: bad.length ? `${bad.length} frames: primaries ${Math.max(...bad.map((d) => d.primaries))}, T1 ${Math.max(...bad.map((d) => d.t1))}` : `${dom.length} frames` };
}


/**
 * When each read sentence is heard, from independent ground truth: the mock voice's own timing
 * (voiceTiming per text sent, cumulative per context) placed on the playback schedule.
 */
function sentenceHeardTimes(tr, schedule) {
  const out = new Map();
  const byUtt = new Map();
  for (const e of tr) if (e.type === 'tts_feed') (byUtt.get(e.utteranceId) ?? byUtt.set(e.utteranceId, []).get(e.utteranceId)).push(e.text);
  for (const [u, texts] of byUtt) {
    const segs = schedule.entries.filter((x) => x.trackId === u).sort((a, b) => a.start - b.start);
    if (!segs.length) continue;
    let audioMs = 0;
    for (const text of texts) {
      // the segment holding audio offset `audioMs`
      let acc = 0;
      let seg = segs[segs.length - 1];
      for (const x of segs) {
        if (audioMs < acc + x.ms) {
          seg = x;
          break;
        }
        acc += x.ms;
      }
      const at = heardAt(schedule, seg.start + (audioMs - acc) / 1000);
      (out.get(text) ?? out.set(text, []).get(text)).push(at);
      audioMs += voiceTiming(`${text} `).totalMs;
    }
  }
  return out;
}

function highlightNeverAhead(dom, heard) {
  const onsets = [];
  let prev = null;
  for (const d of dom) {
    if (d.onText && d.onText !== prev) onsets.push({ t: d.t, text: d.onText });
    prev = d.onText;
  }
  // The same sentence can be scheduled in several stretches (an interrupted one, the resumed one):
  // a highlight is early when NO occurrence of its sentence was heard by then.
  const heardBy = (o) => Math.max(...(heard.get(o.text) ?? []).filter((t) => t <= o.t + 5));
  const measured = onsets.filter((o) => heard.has(o.text));
  const early = measured.filter((o) => !Number.isFinite(heardBy(o)));
  const lag = measured.filter((o) => Number.isFinite(heardBy(o))).map((o) => o.t - heardBy(o));
  return { pass: measured.length > 0 && early.length === 0, detail: measured.length ? `${measured.length} sentences, highlight ${Math.round(Math.min(...lag))}–${Math.round(Math.max(...lag))} ms after the audio${early.length ? `; EARLY: ${early.map((o) => o.text.slice(0, 30)).join(' | ')}` : ''}` : 'no sentence measured' };
}

/** A long newsletter, as the server would plan it (detach / follow). */
function longPlan() {
  const para = (i) => ({ kind: 'paragraph', sentences: [`Section ${i + 1} starts with a short line about the lab.`, 'It goes on with a second sentence that is a little longer, so that the paragraph wraps over several lines on a phone.', 'And it ends here.'] });
  const blocks = Array.from({ length: 14 }, (_, i) => para(i));
  return { version: 1, threadId: 'x', which: 'latest', messages: [{ messageId: 'fx-maya-m1', from: 'Maya Chen', blocks, words: 14 * 40, images: 0 }], words: 14 * 40, hash: '9999:long' };
}

// ── scenarios ──────────────────────────────────────────────────────────────────
const scenarios = [
  {
    id: 'archive',
    fixture: 'archive-intro-cached',
    title: 'Brief: "Archive it." — earcon, card swap at the ack, receipt, ≥ 350 ms silence, the next intro',
    async run({ page, flux, desktop }) {
      const results = [];
      const opened = await waitTrace(page, turnsDone(1), 30_000);
      await sleep(600);
      await shot(page, 'listening', desktop);
      // Idle frames 1 s apart are identical (nothing moves but the dock's indicator, which is still while listening).
      const a = await page.screenshot();
      await sleep(1000);
      const b = await page.screenshot();
      results.push({ name: 'idle frames 1 s apart are pixel-identical', pass: a.equals(b) });
      flux.say('Archive it.', 900);
      await page.waitForSelector('[data-testid="vf-lane-user"]', { timeout: 5000 }).catch(() => undefined);
      await sleep(250);
      await shot(page, 'hearing', desktop);
      await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-maya')`, 15_000);
      await sleep(470);
      await shot(page, 'archived', desktop);
      await page.waitForSelector('[data-testid="vf-summary"] [data-on]', { timeout: 8000 }).catch(() => undefined);
      await sleep(400);
      await shot(page, 'intro', desktop);
      await waitTrace(page, turnsDone(2), 20_000);
      const tr = await trace(page);
      const probe = await page.evaluate(() => window.__voiceProbe());
      const dom = await page.evaluate(() => window.__dom);
      const requests = await page.evaluate(() => window.__requests);
      const m = ackToIntro(tr, probe.audio.schedule, 'fx-maya');
      results.push({ name: 'the session opened and introduced the first email', pass: opened });
      results.push({ name: 'the ack is the "done" earcon, in the playback graph', pass: m?.earcon === 'done', detail: m?.earcon ?? 'none' });
      results.push({ name: '≥ 350 ms of silence between the ack and the next intro', pass: !!m && m.silenceMs >= 350, detail: m ? `${Math.round(m.silenceMs)} ms` : 'not measured' });
      const visible = dom.find((d) => d.sender?.includes('Maya Chen') && d.opacity >= 0.95);
      results.push({ name: "the next card's header is on screen before its intro is heard", pass: !!visible && !!m && visible.t < m.introHeard, detail: visible && m ? `${Math.round(m.introHeard - visible.t)} ms before` : 'n/a' });
      const swapAt = tr.find((e) => e.type === 'displayed' && e.threadId === 'fx-maya')?.t;
      results.push({ name: 'the card changes when the ack is heard (not when the event arrives)', pass: !!swapAt && !!m?.earconHeard && swapAt >= m.earconHeard - 15, detail: swapAt && m?.earconHeard ? `swap ${Math.round(swapAt - m.earconHeard)} ms after the earcon is heard` : 'n/a' });
      const firstT1 = dom.find((d) => d.displayed === 'fx-maya' && d.gistT1);
      results.push({ name: 'the summary\'s tint is never ahead of the audio', pass: !!firstT1 && !!m && firstT1.t >= m.introHeard - 5, detail: firstT1 && m ? `T1 ${Math.round(firstT1.t - m.introHeard)} ms after the intro is heard` : 'n/a' });
      const rec = dom.filter((d) => d.outcome === 'action');
      const firstRec = rec[0];
      const dimAt = rec.find((d) => d.dim === '1');
      results.push({ name: 'receipt "Archived · Parth Nikumbh" appears with the swap and dims at ~1 s', pass: !!firstRec && !!dimAt && dimAt.t - firstRec.t >= 900 && dimAt.t - firstRec.t <= 1300, detail: firstRec && dimAt ? `${Math.round(dimAt.t - firstRec.t)} ms` : 'n/a' });
      results.push({ name: 'the archived email is visible only as a receipt (never in the outcome slot of its own card)', pass: !dom.some((d) => d.displayed === 'fx-parth' && d.outcome === 'action') });
      const turn = requests.find((r) => r.request.text);
      results.push({ name: 'the spoken turn carries voice.attention and voice.displayedThreadId (captured at speech onset), no focus', pass: turn?.request.voice?.attention === 'screen' && turn?.request.voice?.displayedThreadId === 'fx-parth' && !turn?.request.focus, detail: JSON.stringify({ attention: turn?.request.voice?.attention, displayed: turn?.request.voice?.displayedThreadId, focus: !!turn?.request.focus }) });
      results.push({ name: 'the open turn carries the client list as focus (once)', pass: !!requests[0]?.request.focus?.queue?.length && requests[0].request.event === 'open' });
      results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(dom) });
      // RECEIPT_MS: gone at 10 s
      const pageNow = await page.evaluate(() => performance.now());
      if (firstRec) await sleep(Math.max(0, firstRec.t + 10_300 - pageNow));
      const late = await page.evaluate(() => document.querySelector('[data-testid="vf-pin"]')?.getAttribute('data-kind') ?? null);
      results.push({ name: 'the receipt is gone at RECEIPT_MS (10 s)', pass: late === null, detail: late ?? 'gone' });
      await shot(page, 'after-receipt', desktop);
      return results;
    },
  },
  {
    id: 'full',
    fixture: 'archive-intro-uncached',
    attention: 'full',
    title: 'Full (audio only): "Can you archive this one?" — "Archived." tints its receipt; the model intro is Maya\'s AI summary',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(500);
      flux.say('Can you archive this one?', 1300);
      await page.waitForFunction(() => window.__dom.some((d) => d.pinOn), null, { timeout: 15_000 }).catch(() => undefined);
      await shot(page, 'full-ack', desktop);
      const tinted = await page.evaluate(() => window.__dom.find((d) => d.pinOn)?.pinOn ?? null);
      results.push({ name: '§10.11 the ack "Archived." is on screen while heard: its receipt row is tinted (no dock caption)', pass: !!tinted && tinted.startsWith('Archived') && !(await page.$('[data-testid="vf-caption"]')), detail: tinted ?? 'never tinted' });
      await waitTrace(page, turnsDone(2), 20_000);
      const tr = await trace(page);
      const probe = await page.evaluate(() => window.__voiceProbe());
      const m = ackToIntro(tr, probe.audio.schedule, 'fx-maya');
      results.push({ name: 'Full: ≥ 350 ms of silence between "Archived." and the intro', pass: !!m && m.silenceMs >= 350, detail: m ? `${Math.round(m.silenceMs)} ms` : 'not measured' });
      const gist = await page.evaluate(() => [...document.querySelectorAll('[data-testid="vf-summary-sentence"]')].map((e) => e.textContent).join(' ') || null);
      results.push({ name: "the model's intro of Maya became her AI summary (prefix stripped)", pass: gist === 'the Thursday section moves to SC 304.', detail: gist ?? 'none' });
      const requests = await page.evaluate(() => window.__requests);
      results.push({ name: 'turns carry attention eyes-free', pass: requests.every((r) => r.request.voice?.attention === 'eyes-free') });
      results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(await page.evaluate(() => window.__dom)) });
      return results;
    },
  },
  {
    id: 'failure',
    fixture: 'failure-retry',
    title: 'Tap Archive → Gmail fails → "Couldn\'t archive · Retry" persists; automatic retry after 3 s; Retry works',
    async run({ page, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(400);
      const t0 = Date.now();
      await page.click('[data-testid="vf-action-archive"]');
      const pressedAt = Date.now() - t0;
      const pressed = await page.evaluate(() => document.querySelector('[data-testid="vf-action-archive"]')?.getAttribute('aria-pressed'));
      results.push({ name: 'the tapped button shows pressed at once (L4)', pass: pressed === 'true', detail: `${pressedAt} ms` });
      await page.waitForSelector('[data-testid="vf-pin"][data-kind="failure"]', { timeout: 10_000 });
      await sleep(300);
      await shot(page, 'failed', desktop);
      const caption = await page.evaluate(() => document.querySelector('[data-testid="vf-caption"]')?.textContent ?? null);
      results.push({ name: 'the spoken failure line is not captioned again (the failure is on screen)', pass: !caption || !/archive/i.test(caption), detail: caption ?? 'no caption' });
      const auto = await waitTrace(page, `(t) => t.filter((e) => e.type === 'card_action' && e.retry).length >= 1`, 6000);
      results.push({ name: 'one automatic retry after 3 s', pass: auto });
      await waitTrace(page, turnsDone(3), 15_000);
      await sleep(3500);
      const retries = (await trace(page)).filter((e) => e.type === 'card_action' && e.retry).length;
      results.push({ name: '… and only one', pass: retries === 1, detail: `${retries}` });
      const still = await page.evaluate(() => document.querySelector('[data-testid="vf-pin"]')?.getAttribute('data-kind'));
      results.push({ name: 'the failure persists (no timer)', pass: still === 'failure' });
      await page.click('[data-testid="vf-retry"]');
      await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-maya')`, 15_000);
      await sleep(600);
      const after = await page.evaluate(() => document.querySelector('[data-testid="vf-pin"]')?.getAttribute('data-kind'));
      results.push({ name: 'Retry → archived: the failure is replaced by the receipt, next card in', pass: after === 'action', detail: after ?? 'none' });
      results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(await page.evaluate(() => window.__dom)) });
      return results;
    },
  },
  {
    id: 'undo',
    fixture: 'undo-refocus',
    attention: 'full',
    title: 'Undo right after an archive: the email comes back into focus (re-enters), no re-introduction',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(400);
      flux.say('Archive it.', 900);
      await waitTrace(page, turnsDone(2), 20_000);
      await sleep(300);
      flux.say('Undo.', 600);
      await waitTrace(page, `(t) => t.filter((e) => e.type === 'displayed' && e.threadId === 'fx-parth').length >= 2`, 15_000);
      await sleep(500);
      await shot(page, 'undone', desktop);
      const displayed = await page.evaluate(() => document.querySelector('[data-testid="voice-focus"]')?.getAttribute('data-displayed'));
      results.push({ name: "Parth's card is back on screen", pass: displayed === 'fx-parth', detail: displayed });
      const tr = await trace(page);
      results.push({ name: 'no second intro of Parth', pass: tr.filter((e) => e.type === 'boundary' && e.boundary === 'start' && e.kind === 'intro' && e.threadId === 'fx-parth').length === 1 });
      return results;
    },
  },
  {
    id: 'skip',
    fixture: 'skip',
    attention: 'full',
    title: 'Skip by key (J): no earcon, no receipt; the card leaves left; "Next, from Maya —"',
    async run({ page, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      // J sends a card_action; the fixture answers the spoken "Skip." — send it as typed text instead.
      await page.keyboard.press('/');
      await page.fill('[data-testid="vf-input"]', 'Skip.');
      await page.keyboard.press('Enter');
      await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-maya')`, 15_000);
      await waitTrace(page, turnsDone(2), 20_000);
      const tr = await trace(page);
      results.push({ name: 'no earcon for a skip', pass: !tr.some((e) => e.type === 'cue' && e.earcon) });
      const outcome = await page.evaluate(() => document.querySelector('[data-testid="vf-pin"]')?.getAttribute('data-kind') ?? null);
      results.push({ name: 'no receipt for a skip', pass: outcome === null, detail: outcome ?? 'none' });
      const probe = await page.evaluate(() => window.__voiceProbe());
      const m = ackToIntro(tr, probe.audio.schedule, 'fx-maya');
      results.push({ name: 'the email changed without an ack: ≥ 300 ms of silence before the next intro', pass: !!m && m.silenceMs >= 290, detail: m ? `${Math.round(m.silenceMs)} ms` : 'n/a' });
      return results;
    },
  },
  {
    id: 'inbox',
    fixture: 'archive-last-email',
    extraMail: false,
    title: 'Archive the last email: the inbox card, "You\'re all caught up", nothing emphasized beyond Start',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      flux.say('Archive it.', 900);
      await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === null)`, 15_000);
      await waitTrace(page, turnsDone(2), 20_000);
      await sleep(300);
      await shot(page, 'inbox', desktop);
      const caught = await page.$('[data-testid="vf-caught-up"]');
      results.push({ name: 'inbox card: "You\'re all caught up"', pass: !!caught });
      results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(await page.evaluate(() => window.__dom)) });
      return results;
    },
  },
  {
    id: 'muted',
    fixture: 'archive-intro-cached',
    title: 'Mute: the mic only (slashed mic, "Muted — tap to talk"); the voice is not paused',
    async run({ page, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      await page.click('[data-testid="vf-mic"]');
      await sleep(300);
      await shot(page, 'muted', desktop);
      const probe = await page.evaluate(() => window.__voiceProbe());
      results.push({ name: 'muted, still live (not paused)', pass: probe.muted === true && probe.state === 'listening', detail: `${probe.state}` });
      const status = await page.evaluate(() => document.querySelector('[data-testid="vf-status"]')?.textContent);
      results.push({ name: 'status "Muted — tap to talk"', pass: status === 'Muted — tap to talk', detail: status });
      await page.click('[data-testid="vf-mic"]');
      return results;
    },
  },
  {
    id: 'pause',
    fixture: 'archive-intro-cached',
    title: 'Pause (VOICE-UX-V2 §12.9): ⏸ closes the mic and the voice connections; the whole screen says Paused; a tap anywhere resumes',
    async run({ page, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      await page.click('[data-testid="vf-pause"]');
      await page.waitForSelector('[data-testid="vf-paused"]', { timeout: 5000 }).catch(() => undefined);
      await sleep(900);
      await shot(page, 'paused', desktop);
      const probe = await page.evaluate(() => window.__voiceProbe());
      const screen = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="vf-paused"]');
        const r = el?.getBoundingClientRect();
        return { text: el?.textContent ?? null, w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0, vw: innerWidth, vh: innerHeight, pauseBtn: !!document.querySelector('[data-testid="vf-pause"]') };
      });
      results.push({ name: '⏸: paused — no mic track, no voice connection', pass: probe.state === 'paused' && probe.audio?.micTracks === 0 && probe.audio?.connections?.stt === false && probe.audio?.connections?.tts === false, detail: JSON.stringify({ state: probe.state, mic: probe.audio?.micTracks, conn: probe.audio?.connections }) });
      results.push({ name: 'the whole screen says Paused (tap anywhere to resume); ⏸ is gone while paused', pass: /Paused/.test(screen.text ?? '') && /Tap anywhere to resume/.test(screen.text ?? '') && screen.w >= screen.vw - 2 && screen.h >= screen.vh - 2 && !screen.pauseBtn, detail: JSON.stringify(screen) });
      await page.mouse.click(Math.round(screen.vw / 2), Math.round(screen.vh * 0.3));
      await page.waitForFunction(() => window.__voiceProbe().state === 'listening', null, { timeout: 10_000 }).catch(() => undefined);
      const after = await page.evaluate(() => ({ state: window.__voiceProbe().state, overlay: !!document.querySelector('[data-testid="vf-paused"]'), mic: window.__voiceProbe().audio?.micTracks }));
      results.push({ name: 'a tap anywhere resumes: listening again, the mic back, the Paused screen gone', pass: after.state === 'listening' && !after.overlay && after.mic === 1, detail: JSON.stringify(after) });
      return results;
    },
  },
  {
    id: 'reading',
    fixture: 'read-start-resume',
    delays: { 2: 1400 },
    title: '"Read it." → reading view, sentence tint behind the audio; "Who is Maya?" → marker + the answer in the lane; resume "Back to the email —"; "Stop." local; "Keep reading." from the server',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(400);
      flux.say('Read it.', 700);
      const opened = await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 15_000 }).then(() => true, () => false);
      results.push({ name: 'the reading event opens the reading view and reading starts at once', pass: opened });
      await page.waitForSelector('[data-on="1"]', { timeout: 10_000 }).catch(() => undefined);
      await sleep(2200);
      await shot(page, 'reading', desktop);
      const header = await page.evaluate(() => `${document.querySelector('[data-testid="vf-identity"] [data-testid="vf-sender"]')?.textContent ?? ''} · ${document.querySelector('[data-testid="vf-identity"] [data-testid="vf-meta"]')?.textContent ?? ''}`);
      results.push({ name: 'identity stays: the identity card (sender, count) above the reading view (L14, §12.3 D)', pass: header.includes('Maya Chen') && /msg/.test(header), detail: header });
      const transport = await page.$('[data-testid="vf-playpause"]');
      results.push({ name: 'the transport replaces ⌨ in the dock; ⏸ is the one emphasized control', pass: !!transport && (await page.$$('[data-primary="1"]')).length === 1 });
      const right = await page.evaluate(() => document.querySelector('[data-testid="vf-mic"]')?.getAttribute('data-button'));
      results.push({ name: 'while the email is read the right button is the mic (not ■)', pass: right === 'mic', detail: right });
      // A question mid-read.
      flux.say('Who is Maya?', 900);
      await page.waitForFunction(() => window.__dom.at(-1)?.marked, null, { timeout: 8000 }).catch(() => undefined);
      const marked = await page.evaluate(() => window.__dom.at(-1)?.marked ?? null);
      await page.waitForSelector('[data-testid="vf-lane-ai"][data-speaking]', { timeout: 8000 }).catch(() => undefined);
      await sleep(400);
      await shot(page, 'interrupt', desktop);
      results.push({ name: 'the interrupted sentence keeps a grey place marker', pass: !!marked, detail: marked ?? 'none' });
      const inLane = await page.evaluate(() => ({ answer: [...document.querySelectorAll('[data-testid="vf-lane"] [data-testid="vf-lane-ai"]')].map((e) => e.textContent).join(' | '), aside: !!document.querySelector('[data-testid="vf-aside"]') }));
      results.push({ name: 'V2 §5: the answer is in the lane, not an aside in the email', pass: /coordinates the lab/.test(inLane.answer) && !inLane.aside, detail: JSON.stringify(inLane) });
      const requests = () => page.evaluate(() => window.__requests);
      const q = (await requests()).find((r) => r.request.text && /maya/i.test(r.request.text));
      results.push({ name: 'the question carries voice.reading {state: paused, place = the marker}', pass: q?.request.voice?.reading?.state === 'paused' && !!q.request.voice.reading.place && q.request.voice.reading.hash === '422:9163ee', detail: JSON.stringify(q?.request.voice?.reading ?? null) });
      results.push({ name: 'read audio is not the agent\'s interrupted reply (no voice.interrupted)', pass: !q?.request.voice?.interrupted, detail: JSON.stringify(q?.request.voice?.interrupted ?? null) });
      const resumed = await waitTrace(page, `(t) => t.some((e) => e.type === 'read' && e.lead)`, 15_000);
      results.push({ name: 'after the answer and 1 s of quiet: "Back to the email —", the read goes on', pass: resumed });
      await sleep(1600);
      await shot(page, 'resumed', desktop);
      const tr = await trace(page);
      const lastRead = tr.filter((e) => e.type === 'read').at(-1);
      const markerKey = q?.request.voice?.reading?.place;
      results.push({ name: 'it resumes at the marked sentence', pass: !!lastRead && !!markerKey && lastRead.from.endsWith(`:${markerKey.message}.${markerKey.block}.${markerKey.sentence}`), detail: `${lastRead?.from} vs ${JSON.stringify(markerKey)}` });
      const back = await page.evaluate(() => window.__dom.some((d) => /Back to the email/.test(d.laneOn ?? '')));
      results.push({ name: 'V2 §5: "Back to the email —" is said in the lane (tinted while heard)', pass: back });
      // "Stop." is local; "Keep reading." goes to the server, which resumes from the reported place.
      const n = (await requests()).length;
      flux.say('Stop.', 500);
      await page.waitForSelector('[data-testid="vf-reading"][data-state="ended"]', { timeout: 6000 }).catch(() => undefined);
      await sleep(400);
      results.push({ name: '"Stop." is client-local: no turn to the brain, the read ends with its marker', pass: (await requests()).length === n && !!(await page.$('[data-testid="vf-reading"][data-state="ended"]')) });
      flux.say('Keep reading.', 800);
      await waitTrace(page, `(t) => t.filter((e) => e.type === 'read').length >= 3`, 15_000);
      const kr = (await requests()).find((r) => r.request.text && /keep reading/i.test(r.request.text));
      results.push({ name: '"Keep reading." after "stop" goes to the brain with voice.reading {state: ended}', pass: kr?.request.voice?.reading?.state === 'ended', detail: JSON.stringify(kr?.request.voice?.reading ?? null) });
      await sleep(2500);
      const dom = await page.evaluate(() => window.__dom);
      const probe = await page.evaluate(() => window.__voiceProbe());
      const heard = sentenceHeardTimes(await trace(page), probe.audio.schedule);
      results.push({ name: 'the sentence highlight is never ahead of the audio', ...highlightNeverAhead(dom, heard) });
      results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(dom) });
      return results;
    },
  },
  {
    id: 'reading-aura',
    fixture: 'read-start-resume',
    tts: 'deepgram-aura',
    phoneOnly: true,
    title: 'Aura (no timestamps): paragraph bar + progress line, no sentence tint',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(400);
      flux.say('Read it.', 700);
      await page.waitForSelector('p[data-state="active"]', { timeout: 15_000 }).catch(() => undefined);
      await sleep(2500);
      await shot(page, 'reading-aura', desktop);
      const dom = await page.evaluate(() => window.__dom);
      results.push({ name: 'paragraph highlight while reading', pass: dom.some((d) => d.paraActive) });
      // In the read email (the AI summary before it may carry Aura's turn-level tint, §10.18).
      // (over the email as designed, §12.9: the paragraph is lit, quieter — the sampler reports it as 'designed')
      results.push({ name: 'no sentence tint in the email read without timestamps', pass: !dom.some((d) => d.reading && d.bodyT1 && d.paraActive !== 'designed') });
      return results;
    },
  },
  {
    id: 'detach',
    fixture: 'read-start-resume',
    plan: longPlan(),
    title: 'A long read: following keeps the sentence in view; a wheel detaches it; "Back to reading" only while it is off screen',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(400);
      flux.say('Read it.', 700);
      await page.waitForSelector('[data-on="1"]', { timeout: 15_000 }).catch(() => undefined);
      // let it read through a few sentences (following)
      await sleep(desktop ? 9000 : 7000);
      const box = await page.$('[data-testid="vf-reading"]');
      const bb = await box.boundingBox();
      await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
      await page.mouse.wheel(0, 1800);
      await sleep(500);
      await shot(page, 'detached', desktop);
      const pill = await page.$('[data-testid="vf-back-to-reading"]');
      results.push({ name: 'scrolled away: the pill appears (the sentence is off screen)', pass: !!pill });
      const dom1 = await page.evaluate(() => window.__dom);
      const following = dom1.filter((d) => d.onPos && d.onPos.scrollable && !d.pill);
      const outOfBand = following.filter((d) => d.onPos.y < -0.02 || d.onPos.y > 0.8);
      results.push({ name: 'while following, the sentence stays in the view band (≤ 75 % + one line)', pass: following.length > 20 && outOfBand.length <= 3, detail: `${following.length} frames, ${outOfBand.length} out of band` });
      if (pill) await pill.click();
      await sleep(700);
      const gone = !(await page.$('[data-testid="vf-back-to-reading"]'));
      results.push({ name: '"Back to reading" scrolls back and follows again', pass: gone });
      return results;
    },
  },
  {
    id: 'false-barge',
    fixture: 'read-start-resume',
    plan: longPlan(),
    phoneOnly: true,
    // Quiet nearby speech the recogniser hears as backchannel, then street noise it hears as nothing.
    audio: [{ silence: 12_000 }, { say: 'cmd', gain: 0.18, text: 'yeah okay' }, { silence: 3500 }, { noise: 1600, level: 0.04, text: '' }, { silence: 90_000 }],
    title: 'False barge-in (nearby speech, street noise) during a read: the voice ducks and comes back; no pause, no caption',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      flux.say('Read it.', 700);
      await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 15_000 }).catch(() => undefined);
      const restored = await waitTrace(page, `(t) => t.filter((e) => e.type === 'duck_restore').length >= 2`, 40_000);
      await sleep(600);
      const tr = await trace(page);
      const readAt = tr.find((e) => e.type === 'read')?.t ?? 0;
      const ducks = tr.filter((e) => e.type === 'duck' && e.t > readAt);
      const restores = tr.filter((e) => e.type === 'duck_restore' && e.t > readAt);
      results.push({ name: 'voice onset ducked the read (twice: speech, noise)', pass: ducks.length >= 2, detail: `${ducks.length} ducks` });
      results.push({ name: 'nothing admitted: the volume came back (≈ 1.5 s, longer while words kept arriving)', pass: restored && restores.every((r) => r.why === 'nothing admitted'), detail: restores.map((r) => r.why).join(', ') });
      results.push({ name: 'no barge-in, no pause: the read went on', pass: !tr.some((e) => e.type === 'barge_in' && e.t > readAt) && (await page.evaluate(() => document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state'))) === 'reading' });
      const dom = await page.evaluate(() => window.__dom);
      results.push({ name: 'no caption of the user appeared', pass: !dom.some((d) => d.t > readAt && d.caption && /yeah|okay/i.test(d.caption)) });
      const heard = tr.filter((e) => e.type === 'ignored' && e.t > readAt).map((e) => e.text);
      results.push({ name: 'what the recogniser heard was ignored as backchannel', pass: heard.length === 0 || heard.every((t) => /yeah|okay/i.test(t) || !t), detail: heard.join(' | ') || 'nothing transcribed' });
      return results;
    },
  },
  {
    id: 'barge-duck',
    fixture: 'read-start-resume',
    plan: longPlan(),
    phoneOnly: true,
    delays: { 2: 300 },
    audio: [{ silence: 12_000 }, { say: 'short', text: 'Who is Maya?' }, { silence: 90_000 }],
    title: 'A real question during a read: duck at onset, stop on the first admitted words',
    async run({ page, flux }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      flux.say('Read it.', 700);
      await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 15_000 }).catch(() => undefined);
      const cut = await waitTrace(page, `(t) => t.some((e) => e.type === 'barge_in')`, 40_000);
      await sleep(500);
      const tr = await trace(page);
      const readAt = tr.find((e) => e.type === 'read')?.t ?? 0;
      const barge = tr.find((e) => e.type === 'barge_in' && e.t > readAt);
      const duck = tr.find((e) => e.type === 'duck' && barge && e.t > readAt && e.t < barge.t);
      const firstInterim = tr.find((e) => e.type === 'stt_interim' && barge && e.t > readAt && e.t <= barge.t + 1 && e.text);
      const admittedInterim = tr.filter((e) => e.type === 'stt_interim' && barge && e.t > readAt && e.t <= barge.t + 1).at(-1);
      results.push({ name: 'the question stopped the read', pass: cut });
      results.push({ name: 'it ducked first, on voice energy, before any words were recognised', pass: !!duck && !!firstInterim && duck.t < firstInterim.t, detail: duck && firstInterim ? `duck ${Math.round(firstInterim.t - duck.t)} ms before the first words` : 'n/a' });
      results.push({ name: 'it stopped within 200 ms of the first admitted words', pass: !!barge && !!admittedInterim && barge.t - admittedInterim.t <= 200, detail: barge && admittedInterim ? `${Math.round(barge.t - admittedInterim.t)} ms` : 'n/a' });
      return results;
    },
  },
  {
    id: 'states',
    fixture: 'archive-intro-cached',
    // Turns of the scenario's own (same event shapes as the contract): a question, a saved preference, a draft, a send.
    extraTurns: [
      {
        request: { text: 'Did I already answer him about office hours?' },
        events: [
          { type: 'assistant_text', text: 'No — your last message to him was on Nov 18, with the practice-exam solutions. ', final: false, threadId: 'fx-parth' },
          { type: 'assistant_text', text: "Office hours weren't mentioned.", final: false, threadId: 'fx-parth' },
          { type: 'assistant_text', text: "No — your last message to him was on Nov 18, with the practice-exam solutions. Office hours weren't mentioned.", final: true, threadId: 'fx-parth' },
          { type: 'turn_done' },
        ],
      },
      {
        request: { text: "Don't say the titles." },
        events: [
          { type: 'preference_saved', label: 'no titles in confirmations', style: { confirmations: 'silent', intros: 'auto', instructions: ["don't say the title"] } },
          { type: 'speak', kind: 'canned', text: 'Got it.' },
          { type: 'turn_done' },
        ],
      },
      {
        request: { text: 'Reply saying office hours are Tuesday three to five.' },
        events: [
          { type: 'tool_started', name: 'draft_reply', label: 'Drafting…', threadId: 'fx-parth' },
          { type: 'draft', draft: { threadId: 'fx-parth', to: ['parth@example.edu'], subject: 'Re: Thanks for the class', type: 'reply', body: 'Hi Parth — glad you enjoyed it! Yes, office hours are on next week: Tuesday 3–5 in Jefferson 256. See you then.\n\nGreg' } },
          { type: 'tool_finished', name: 'draft_reply', label: 'Drafting…', ok: true, threadId: 'fx-parth' },
          { type: 'speak', kind: 'canned', text: 'Send it to Parth?', ref: { threadId: 'fx-parth' } },
          { type: 'turn_done' },
        ],
      },
      {
        request: { text: 'Send it.' },
        events: [
          { type: 'tool_started', name: 'send_email', label: 'Sending…', threadId: 'fx-parth' },
          { type: 'send_pending', pending: { draftId: 'd1', threadId: 'fx-parth', to: ['parth@example.edu'], subject: 'Re: Thanks for the class', commitAt: 4102444800000, createdAt: 0 } },
          { type: 'speak', kind: 'ack', text: '', earcon: 'sent', ref: { threadId: 'fx-parth' } },
          { type: 'tool_finished', name: 'send_email', label: 'Sending…', ok: true, threadId: 'fx-parth' },
          { type: 'turn_done' },
        ],
      },
    ],
    delays: { 2: 1600 },
    title: 'More states: thinking (> 1 s), an answer in the lane, a saved preference, a draft with Send, sending with Undo on its footer',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      flux.say('Did I already answer him about office hours?', 1600);
      await waitTrace(page, `(t) => t.some((e) => e.type === 'turn_request' && /office hours/i.test(e.text || ''))`, 10_000);
      await sleep(1250);
      await shot(page, 'thinking', desktop);
      const thinking = await page.evaluate(() => document.querySelector('[data-testid="vf-status"]')?.textContent);
      const words = await page.evaluate(() => ({ lane: [...document.querySelectorAll('[data-testid="vf-lane-user"]')].map((e) => e.textContent).join(' | '), sweep: !!document.querySelector('[data-testid="vf-lane-sweep"]'), caption: !!document.querySelector('[data-testid="vf-caption"]') }));
      results.push({ name: '"Thinking…" only after 1 s (L5); the user\'s words in the conversation with the sweep (no dock caption)', pass: thinking === 'Thinking…' && /office hours/.test(words.lane) && words.sweep && !words.caption, detail: `${thinking} · ${JSON.stringify(words)}` });
      await page.waitForSelector('[data-testid="vf-lane-ai"][data-speaking]', { timeout: 10_000 }).catch(() => undefined);
      await sleep(3200);
      await shot(page, 'answer', desktop);
      await waitTrace(page, turnsDone(2), 20_000);
      const answer = await page.evaluate(() => {
        const lines = [...document.querySelectorAll('[data-testid="vf-lane-user"], [data-testid="vf-lane-ai"]')].map((e) => e.textContent.replace(/\s*—$/, ''));
        return lines.slice(-2);
      });
      results.push({ name: 'V2: the answer is an AI line right after your words (revealed as spoken), not a note in the email', pass: /You:?Did I already answer him/i.test(answer[0] ?? '') && /mentioned\./.test(answer[1] ?? '') && !(await page.$('[data-voice-document] [data-lane-item]')), detail: answer.join(' / ').slice(0, 120) });
      flux.say("Don't say the titles.", 900);
      await page.waitForSelector('[data-testid="vf-pin"][data-kind="preference"]', { timeout: 10_000 }).catch(() => undefined);
      await sleep(300);
      await shot(page, 'pref', desktop);
      results.push({ name: 'a saved preference shows in the outcome slot ("Saved · … · Edit")', pass: !!(await page.$('[data-testid="vf-pin"][data-kind="preference"]')) });
      await waitTrace(page, turnsDone(3), 20_000);
      flux.say('Reply saying office hours are Tuesday three to five.', 2000);
      await page.waitForSelector('[data-testid="vf-draft"]', { timeout: 10_000 }).catch(() => undefined);
      await sleep(700);
      await shot(page, 'draft', desktop);
      const primary = await page.evaluate(() => [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent));
      results.push({ name: 'draft present: Send is the one primary', pass: primary.length === 1 && primary[0] === 'Send', detail: primary.join(',') });
      await waitTrace(page, turnsDone(4), 20_000);
      flux.say('Send it.', 700);
      await page.waitForSelector('[data-testid="vf-draft-footer"]', { timeout: 10_000 }).catch(() => undefined);
      await sleep(600);
      await shot(page, 'sending', desktop);
      const sendingPrimary = await page.$$('[data-primary="1"]');
      const footer = await page.evaluate(() => document.querySelector('[data-testid="vf-draft-footer"]')?.textContent ?? null);
      results.push({ name: 'sending: "Sending to Parth Nikumbh… · Undo" on the draft\'s footer (the draft stays), nothing emphasized', pass: /Sending to Parth/.test(footer ?? '') && !!(await page.$('[data-testid="vf-draft"]')) && sendingPrimary.length === 0, detail: footer ?? 'none' });
      const tr = await trace(page);
      results.push({ name: 'the "sent" earcon plays (in the graph)', pass: tr.some((e) => e.type === 'cue' && e.earcon === 'sent') });
      results.push({ name: 'Brief: no end-of-turn tick', pass: !tr.some((e) => e.type === 'earcon' && e.name === 'tick') });
      results.push({ name: '≤ 1 emphasized button and ≤ 1 T1 element in every frame', ...framesOk(await page.evaluate(() => window.__dom)) });
      return results;
    },
  },
  {
    id: 'tick',
    fixture: 'archive-intro-uncached',
    attention: 'full',
    phoneOnly: true,
    delays: { 1: 1500 },
    title: 'Audio only: a soft tick at the end of the user\'s turn when nothing sounds within 700 ms',
    async run({ page, flux }) {
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      flux.say('Can you archive this one?', 1300);
      const ticked = await waitTrace(page, `(t) => t.some((e) => e.type === 'earcon' && e.name === 'tick')`, 8000);
      const tr = await trace(page);
      const req = tr.find((e) => e.type === 'turn_request' && e.text);
      const tick = tr.find((e) => e.type === 'earcon' && e.name === 'tick');
      return [{ name: 'the tick plays ~700 ms after the turn was sent, before the slow reply', pass: ticked && !!req && tick.t - req.t >= 690 && tick.t - req.t < 900, detail: req && tick ? `${Math.round(tick.t - req.t)} ms` : 'none' }];
    },
  },
  {
    id: 'reduced',
    fixture: 'archive-intro-cached',
    reduced: true,
    phoneOnly: true,
    title: 'Reduced motion: the card change is a cross-fade with no transforms',
    async run({ page, flux }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      flux.say('Archive it.', 900);
      await waitTrace(page, turnsDone(2), 20_000);
      const dom = await page.evaluate(() => window.__dom);
      const moved = dom.filter((d) => d.transform && d.transform !== 'none' && d.transform !== 'matrix(1, 0, 0, 1, 0, 0)');
      results.push({ name: 'no transforms on the card in any frame', pass: moved.length === 0, detail: moved.length ? moved[0].transform : `${dom.length} frames` });
      results.push({ name: 'the card did change', pass: dom.some((d) => d.displayed === 'fx-maya') });
      return results;
    },
  },
  {
    id: 'send-undo',
    fixture: 'archive-intro-cached',
    phoneOnly: false,
    extraTurns: [
      {
        request: { text: 'Reply saying office hours are Tuesday three to five.' },
        events: [
          { type: 'draft', draft: { threadId: 'fx-parth', to: ['parth@example.edu'], subject: 'Re: Thanks for the class', type: 'reply', body: 'Hi Parth — yes, office hours are Tuesday 3–5.\n\nGreg' } },
          { type: 'speak', kind: 'canned', text: 'Send it to Parth?', ref: { threadId: 'fx-parth' } },
          { type: 'turn_done' },
        ],
      },
      ...[1, 2].map(() => ({
        request: { event: 'card_action', voice: { cardAction: { kind: 'send', threadId: 'fx-parth' } } },
        events: [
          { type: 'tool_started', name: 'send_email', label: 'Sending…', threadId: 'fx-parth' },
          { type: 'send_pending', pending: { draftId: 'd1', threadId: 'fx-parth', to: ['parth@example.edu'], subject: 'Re: Thanks for the class', commitAt: 0, createdAt: 0 } },
          { type: 'speak', kind: 'ack', text: '', earcon: 'sent', ref: { threadId: 'fx-parth' } },
          { type: 'tool_finished', name: 'send_email', label: 'Sending…', ok: true, threadId: 'fx-parth' },
          { type: 'turn_done' },
        ],
      })),
      {
        request: { text: 'Star it.' },
        events: [
          { type: 'action', action: 'star', threadIds: ['fx-parth'], label: "Starred 'Thanks for the class' from Parth Nikumbh", undo: { id: 'u-star', expiresAt: 0 } },
          { type: 'speak', kind: 'ack', text: '', earcon: 'done', ref: { threadId: 'fx-parth' } },
          { type: 'turn_done' },
        ],
      },
      { request: { text: "What's the weather tomorrow?" }, events: [{ type: 'error', text: 'The agent could not answer.' }, { type: 'turn_done' }] },
    ],
    actions: {
      undo_send: [
        { type: 'send_cancelled', draftId: 'd1' },
        { type: 'draft', draft: { threadId: 'fx-parth', to: ['parth@example.edu'], subject: 'Re: Thanks for the class', type: 'reply', body: 'Hi Parth — yes, office hours are Tuesday 3–5.\n\nGreg' } },
        { type: 'speak', kind: 'canned', text: 'Okay — not sent. The draft is still here.' },
      ],
    },
    title: 'A pending send: tapped Send is a card_action; "Sending · Undo" on the draft footer survives an error (said in the status line + the lane); Z cancels the SEND, not the star before it',
    async run({ page, desktop }) {
      const results = [];
      const type = async (text) => {
        await page.keyboard.press('/');
        await page.fill('[data-testid="vf-input"]', text);
        await page.keyboard.press('Enter');
      };
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      await type('Reply saying office hours are Tuesday three to five.');
      await page.waitForSelector('[data-testid="vf-action-send"]', { timeout: 10_000 });
      await waitTrace(page, turnsDone(2), 15_000);
      await page.click('[data-testid="vf-action-send"]');
      await page.waitForSelector('[data-testid="vf-draft-footer"]', { timeout: 10_000 }).catch(() => undefined);
      const reqs = () => page.evaluate(() => window.__requests.map((r) => r.request));
      const send = (await reqs()).find((r) => r.event === 'card_action' && r.voice?.cardAction?.kind === 'send');
      results.push({ name: 'M5: a tapped Send is a card_action turn {kind: send} (not /api/agent/action)', pass: !!send && send.voice.cardAction.threadId === 'fx-parth' && (await page.evaluate(() => window.__actions.length)) === 0, detail: JSON.stringify(send?.voice?.cardAction ?? null) });
      results.push({ name: '… and shows "Sending to … · Undo" on the draft footer (not repeated in the outcome row)', pass: !!(await page.$('[data-testid="vf-draft-footer"] [data-testid="vf-undo-send"]')) && !(await page.$('[data-testid="vf-pin"][data-kind="sending"]')) });
      await waitTrace(page, turnsDone(3), 15_000);
      await type('Star it.');
      await waitTrace(page, turnsDone(4), 15_000);
      await type("What's the weather tomorrow?");
      await page.waitForSelector('[data-testid="vf-status"][data-alert="1"]', { timeout: 8000 }).catch(() => undefined);
      await sleep(150);
      await shot(page, 'send-error', desktop);
      const footer = !!(await page.$('[data-testid="vf-draft-footer"] [data-testid="vf-undo-send"]'));
      const status = await page.evaluate(() => document.querySelector('[data-testid="vf-status"][data-alert="1"]')?.textContent ?? null);
      results.push({ name: 'M7: error + pending send — "Sending · Undo" stays on the draft footer', pass: footer, detail: footer ? 'kept' : 'gone' });
      results.push({ name: 'M7: the error is said in the status line (and the lane), not a failure', pass: status === 'The agent could not answer.' && !(await page.evaluate(() => window.__voiceProbe().voice.failures.length)), detail: status ?? 'no status' });
      await waitTrace(page, turnsDone(5), 15_000);
      await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
      await page.keyboard.press('z');
      await page.waitForFunction(() => window.__actions.some((a) => a.kind === 'undo_send'), null, { timeout: 5000 }).catch(() => undefined);
      await sleep(500);
      const tr = await trace(page);
      results.push({ name: 'B1: Z while a send is pending calls the send off (undo_send fast path)', pass: tr.some((e) => e.type === 'undo_send_tap') && (await page.evaluate(() => window.__actions.filter((a) => a.kind === 'undo_send').length)) === 1 });
      results.push({ name: 'B1: … and never undoes the star before it (no card_action undo)', pass: !tr.some((e) => e.type === 'card_action' && e.kind === 'undo') && !(await reqs()).some((r) => r.voice?.cardAction?.kind === 'undo') });
      const after = !!(await page.$('[data-testid="vf-draft-footer"]'));
      results.push({ name: 'the send is cancelled: "Sending" is gone, the draft is back with Send', pass: !after && !!(await page.$('[data-testid="vf-action-send"]')), detail: after ? 'still sending' : 'cancelled' });
      // a second send, called off by the slot's Undo
      await page.click('[data-testid="vf-action-send"]');
      await page.waitForSelector('[data-testid="vf-undo-send"]', { timeout: 10_000 }).catch(() => undefined);
      await waitTrace(page, turnsDone(6), 15_000);
      await page.click('[data-testid="vf-undo-send"]');
      await page.waitForFunction(() => window.__actions.filter((a) => a.kind === 'undo_send').length >= 2, null, { timeout: 5000 }).catch(() => undefined);
      results.push({ name: 'a second send: the footer\'s Undo calls it off too', pass: (await page.evaluate(() => window.__actions.filter((a) => a.kind === 'undo_send').length)) === 2 });
      return results;
    },
  },
  {
    id: 'retry-quiet',
    fixture: 'failure-retry',
    turns: (fx) => [
      fx.turns[0],
      fx.turns[1],
      {
        request: { event: 'card_action', voice: { cardAction: { kind: 'archive', threadId: 'fx-parth', retry: true } } },
        events: [
          { type: 'tool_started', name: 'archive_email', label: 'Archiving…', threadId: 'fx-parth' },
          { type: 'tool_finished', name: 'archive_email', label: 'Archiving…', ok: true, summary: 'already archived', threadId: 'fx-parth' },
          { type: 'speak', kind: 'canned', text: "It's archived already.", ref: { threadId: 'fx-parth' } },
          { type: 'turn_done' },
        ],
      },
      { request: { text: 'Hmm, hold on, let me think about that one.' }, events: [{ type: 'speak', kind: 'canned', text: 'Sure.' }, { type: 'turn_done' }] },
    ],
    title: 'M1: the automatic retry waits while the user talks (never cuts them off), goes once when quiet; "already archived" ends the failure',
    async run({ page, flux, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(400);
      await page.click('[data-testid="vf-action-archive"]');
      await page.waitForSelector('[data-testid="vf-pin"][data-kind="failure"]', { timeout: 10_000 });
      const failedAt = await page.evaluate(() => performance.now());
      // the user starts talking before the 3 s are up and is still talking when they are
      await sleep(1500);
      flux.say('Hmm, hold on, let me think about that one.', 2800);
      await waitTrace(page, `(t) => t.some((e) => e.type === 'card_action' && e.retry)`, 15_000);
      const tr = await trace(page);
      const retry = tr.find((e) => e.type === 'card_action' && e.retry);
      const userReq = tr.find((e) => e.type === 'turn_request' && /hold on/i.test(e.text || ''));
      results.push({ name: 'the user\'s words reached the brain whole (the retry did not reset them)', pass: !!userReq && !tr.some((e) => e.type === 'discard'), detail: userReq ? 'sent' : 'never sent' });
      results.push({ name: 'the retry went after the user\'s turn, not at 3 s while they talked', pass: !!retry && !!userReq && retry.t > userReq.t && retry.t - failedAt > 3000, detail: retry ? `${Math.round(retry.t - failedAt)} ms after the failure` : 'none' });
      results.push({ name: 'it is the automatic one (sent when quiet, no interrupt)', pass: !!retry?.auto && !tr.some((e) => e.type === 'barge_in' && e.t >= (retry?.t ?? 0) - 5 && e.t <= (retry?.t ?? 0) + 5) });
      await waitTrace(page, turnsDone(4), 15_000);
      await sleep(600);
      const slot = await page.evaluate(() => document.querySelector('[data-testid="vf-pin"]')?.getAttribute('data-kind') ?? null);
      results.push({ name: '"already archived" (ok tool_finished, same tool + email) ends the failure', pass: slot !== 'failure', detail: slot ?? 'none' });
      await sleep(4000);
      const retries = (await trace(page)).filter((e) => e.type === 'card_action' && e.retry).length;
      results.push({ name: 'exactly one automatic retry (no loop)', pass: retries === 1, detail: `${retries}` });
      await shot(page, 'retry-quiet', desktop);
      return results;
    },
  },
  {
    id: 'attention-read',
    fixture: 'read-start-resume',
    plan: longPlan(),
    phoneOnly: true,
    query: { attentionWindow: '2500' },
    title: 'M6: after a read with follow-scroll and no touch, attention is "eyes-free" (scroll is not interaction); a key press is',
    async run({ page, flux }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      flux.say('Read it.', 700);
      await page.waitForSelector('[data-on="1"]', { timeout: 15_000 }).catch(() => undefined);
      await sleep(3500);
      // A programmatic scroll of the reading view, as the follow-scroll and the swap's reset do (scroll events, no hand).
      const scrolled = await page.evaluate(async () => {
        const el = document.querySelector('[data-testid="vf-reading"]');
        if (!el) return 0;
        el.scrollTop = Math.min(400, el.scrollHeight - el.clientHeight);
        await new Promise((r) => setTimeout(r, 100));
        el.scrollTop = Math.max(0, el.scrollTop - 120);
        await new Promise((r) => setTimeout(r, 100));
        return el.scrollTop;
      });
      await sleep(400);
      const live = await page.evaluate(() => window.__voiceProbe().attentionLive);
      results.push({ name: 'the reading view scrolled (scroll events fired, as by the follow-scroll)', pass: scrolled > 0, detail: `${Math.round(scrolled)} px` });
      results.push({ name: 'no touch for longer than the window: eyes-free, whatever the follow-scroll did', pass: live === 'eyes-free', detail: live });
      await page.keyboard.press('Shift');
      const after = await page.evaluate(() => window.__voiceProbe().attentionLive);
      results.push({ name: 'a key press is interaction: screen', pass: after === 'screen', detail: after });
      return results;
    },
  },
  {
    id: 'batch',
    fixture: 'archive-intro-cached',
    extraTurns: [
      {
        request: { text: 'Clean up the noise.' },
        events: [
          {
            type: 'batch_preview',
            batchId: 'b1',
            action: 'archive',
            items: [
              { threadId: 'fx-klarna', from: 'Klarna <news@klarna.com>', subject: 'Use Klarna everywhere', selected: true },
              { threadId: 'fx-registrar', from: 'Registrar <registrar@example.edu>', subject: 'Final exam room assignments', selected: true },
              { threadId: 'fx-jordan', from: 'Jordan Pike <jordan@example.edu>', subject: 'Re: demo day equipment list', selected: true },
            ],
          },
          { type: 'speak', kind: 'canned', text: 'Archive these 3?' },
          { type: 'turn_done' },
        ],
      },
    ],
    actions: {
      confirm_batch: [
        { type: 'batch_done', batchId: 'b1', count: 2 },
        { type: 'action', action: 'batch', threadIds: ['fx-klarna', 'fx-jordan'], label: 'Archived 2', undo: { id: 'u-batch', expiresAt: 4102444800000 } },
        { type: 'speak', kind: 'ack', text: '', earcon: 'done' },
      ],
    },
    title: 'M8: "Clean up noise" → the batch card (rows, "Archive N", Cancel); a row left out; Archive 2 → receipt',
    async run({ page, desktop }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      await page.keyboard.press('/');
      await page.fill('[data-testid="vf-input"]', 'Clean up the noise.');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="vf-batch"]', { timeout: 10_000 }).catch(() => undefined);
      await sleep(400);
      await shot(page, 'batch', desktop);
      const rows = await page.$$('[data-testid="vf-batch-row"]');
      const primary = await page.evaluate(() => [...document.querySelectorAll('[data-primary="1"]')].map((b) => b.textContent));
      results.push({ name: 'the batch card: title, one row per email', pass: rows.length === 3 && (await page.evaluate(() => document.querySelector('[data-testid="vf-batch-title"]')?.textContent)) === 'Archive 3 emails?', detail: `${rows.length} rows` });
      results.push({ name: 'primary "Archive 3", secondary Cancel, nothing else', pass: primary.length === 1 && primary[0] === 'Archive 3' && !!(await page.$('[data-testid="vf-action-batch_cancel"]')) && !(await page.$('[data-testid="vf-more"]')), detail: primary.join(',') });
      await rows[1].click();
      const primary2 = await page.evaluate(() => document.querySelector('[data-primary="1"]')?.textContent);
      results.push({ name: 'a tapped row is left out: "Archive 2"', pass: primary2 === 'Archive 2', detail: primary2 });
      await page.click('[data-testid="vf-action-batch_confirm"]');
      await waitTrace(page, `(t) => t.some((e) => e.type === 'batch_tap')`, 5000);
      const tap = (await trace(page)).find((e) => e.type === 'batch_tap');
      results.push({ name: 'confirm_batch with the emails left in', pass: tap?.kind === 'confirm_batch' && tap.batchId === 'b1' && JSON.stringify(tap.threadIds) === JSON.stringify(['fx-klarna', 'fx-jordan']), detail: JSON.stringify(tap ?? null) });
      await page.waitForSelector('[data-testid="vf-batch"]', { state: 'detached', timeout: 5000 }).catch(() => undefined);
      await sleep(300);
      const gone = !(await page.$('[data-testid="vf-batch"]'));
      const slot = await page.evaluate(() => document.querySelector('[data-testid="vf-pin"]')?.textContent ?? null);
      results.push({ name: 'the batch card leaves; the receipt "Archived 2 · Undo"', pass: gone && !!slot && /Archived 2/.test(slot) && /Undo/.test(slot), detail: slot ?? 'none' });
      await shot(page, 'batch-done', desktop);
      return results;
    },
  },
  {
    id: 'nothing-to-undo',
    fixture: 'archive-intro-cached',
    phoneOnly: true,
    query: { thread: '0' },
    turns: () => [
      {
        request: { event: 'open' },
        events: [
          { type: 'focus', focus: { folder: 'inbox', queue: ['fx-parth', 'fx-maya', 'fx-klarna'], index: -1, queueSource: 'voice', handled: [] } },
          { type: 'speak', kind: 'canned', text: 'Three in the queue.' },
          { type: 'turn_done' },
        ],
      },
    ],
    title: 'm6: Z on the inbox with nothing done — "Nothing to undo", no request (never threadId "")',
    async run({ page }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(2500);
      const before = await page.evaluate(() => window.__requests.length);
      await page.keyboard.press('z');
      await sleep(600);
      const reqs = await page.evaluate(() => window.__requests.map((r) => r.request));
      const status = await page.evaluate(() => document.querySelector('[data-testid="vf-status"]')?.textContent ?? null);
      results.push({ name: 'no card_action undo is sent', pass: reqs.length === before && !reqs.some((r) => r.voice?.cardAction?.kind === 'undo'), detail: `${reqs.length - before} new requests` });
      results.push({ name: 'the status line says "Nothing to undo"', pass: status === 'Nothing to undo', detail: status });
      return results;
    },
  },
  {
    id: 'skip-outside',
    fixture: 'skip',
    attention: 'full',
    phoneOnly: true,
    // The server's M3 (queue steps): an email opened outside the queue joins it after where the user was.
    extraTurns: [
      {
        request: { event: 'focus_changed' },
        events: [
          { type: 'focus', focus: { folder: 'inbox', queue: ['fx-parth', 'fx-ana', 'fx-maya', 'fx-klarna'], index: 1, queueSource: 'voice', handled: [], threadId: 'fx-ana' } },
          { type: 'item', header: { threadId: 'fx-ana', from: { name: 'Ana Ruiz', email: 'ana@example.com' }, subject: 'Coffee next week?', date: 0, snippet: 'Want to grab coffee next week?', messageCount: 1, unread: false, starred: false, hasAttachments: false, latestMessageId: 'fx-ana-m1', inInbox: true, wordCount: 13 } },
          { type: 'speak', kind: 'intro', text: 'From Ana Ruiz — Want to grab coffee next week? Tuesday or Thursday afternoon works for me.', ref: { threadId: 'fx-ana' } },
          { type: 'turn_done' },
        ],
      },
      {
        request: { event: 'card_action', voice: { cardAction: { kind: 'skip', threadId: 'fx-ana' } } },
        events: [
          { type: 'tool_started', name: 'go_to_next_email', label: 'Next email…', threadId: 'fx-ana' },
          { type: 'focus', focus: { folder: 'inbox', queue: ['fx-parth', 'fx-ana', 'fx-maya', 'fx-klarna'], index: 2, queueSource: 'voice', handled: [], threadId: 'fx-maya' } },
          { type: 'navigate', target: { kind: 'thread', threadId: 'fx-maya' } },
          { type: 'item', header: { threadId: 'fx-maya', from: { name: 'Maya Chen', email: 'maya@example.edu' }, subject: 'December lab schedule + room change', date: 0, snippet: 'Hi all', messageCount: 1, unread: false, starred: false, hasAttachments: false, latestMessageId: 'fx-maya-m1', inInbox: true, wordCount: 90 } },
          { type: 'tool_finished', name: 'go_to_next_email', label: 'Next email…', ok: true, threadId: 'fx-ana' },
          { type: 'speak', kind: 'intro', text: 'Next, from Maya Chen — the Thursday section moves to SC 304.', ref: { threadId: 'fx-maya' } },
          { type: 'turn_done' },
        ],
      },
    ],
    title: 'Skip with the focus outside the queue: an email opened by hand (not in the list) → J goes on to the next one in the queue',
    async run({ page }) {
      const results = [];
      await waitTrace(page, turnsDone(1), 30_000);
      await sleep(300);
      await page.evaluate(() => window.__openThread('fx-ana'));
      await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-ana')`, 10_000);
      await waitTrace(page, turnsDone(2), 15_000);
      const skip = await page.$('[data-testid="vf-skip"]');
      results.push({ name: 'Skip is available on the email opened outside the list', pass: !!skip && !(await skip.isDisabled()) });
      await page.keyboard.press('j');
      await waitTrace(page, `(t) => t.some((e) => e.type === 'displayed' && e.threadId === 'fx-maya')`, 15_000);
      const req = (await page.evaluate(() => window.__requests.map((r) => r.request))).find((r) => r.voice?.cardAction?.kind === 'skip');
      results.push({ name: 'the skip names the email on screen (card_action skip on fx-ana, displayed fx-ana)', pass: req?.voice.cardAction.threadId === 'fx-ana' && req.voice.displayedThreadId === 'fx-ana', detail: JSON.stringify(req?.voice ?? null) });
      const displayed = await page.evaluate(() => document.querySelector('[data-testid="voice-focus"]')?.getAttribute('data-displayed'));
      results.push({ name: 'the next email of the queue is on screen', pass: displayed === 'fx-maya', detail: displayed });
      return results;
    },
  },
];

scenarios.push(...toolsScenarios({ sleep, trace, waitTrace, turnsDone, shot, framesOk }));
scenarios.push(...v2Scenarios({ sleep, trace, waitTrace, turnsDone, shot, framesOk, heardAt, sentenceHeardTimes }));
// v2 × the mail pipeline: the render fixtures, parsed and planned by the real code.
await prepareTour();
scenarios.push(...tourScenarios({ sleep, trace, waitTrace, turnsDone, shot }));
// v2 on real mail from a local, git-ignored corpus (only with VOICE_E2E_CORPUS; no Gmail, no model).
await prepareRealMail();
await prepareReadSync();
scenarios.push(...realMailScenarios({ sleep, trace, waitTrace, turnsDone, shot, sentenceHeardTimes, highlightNeverAhead }));
// Read-aloud sync: every sentence given, heard and lit, in order — speeds, voices, echo (e2e-read-sync.mjs).
scenarios.push(...readSyncScenarios({ sleep, trace, waitTrace, turnsDone, shot }));

// ── main ───────────────────────────────────────────────────────────────────────
const server = await startNextDev(work);
const rows = [];
let failed = 0;
try {
  for (const sc of scenarios.filter((s) => (!ONLY || ONLY.split(',').includes(s.id)) && !s.skip?.())) {
    // VOICE_E2E_VIEWPORT=phone|desk: one viewport only (debugging).
    const only = process.env.VOICE_E2E_VIEWPORT;
    for (const viewport of (sc.phoneOnly ? [PHONE] : [PHONE, DESKTOP]).filter((v) => !only || (only === 'desk') === (v === DESKTOP))) {
      const desktop = viewport === DESKTOP;
      process.stdout.write(`\n▶ ${sc.title} (${desktop ? '1280×800' : '390×844'})\n`);
      let results;
      let run;
      try {
        run = await openPage(server.url, sc, viewport);
        results = await sc.run({ ...run, desktop });
      } catch (e) {
        results = [{ name: 'scenario ran', pass: false, detail: String(e && e.stack ? e.stack : e).split('\n').slice(0, 3).join(' | ') }];
      }
      for (const r of results) {
        rows.push({ scenario: `${sc.id}${desktop ? '/desk' : ''}`, ...r });
        if (!r.pass) failed += 1;
        console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
      }
      if (run && (results.some((r) => !r.pass) || process.env.VOICE_E2E_KEEP === '1')) {
        const file = path.join(work, `${sc.id}${desktop ? '-desk' : ''}.json`);
        const data = await run.page.evaluate(() => ({ trace: window.__voiceTrace, dom: window.__dom, requests: window.__requests, probe: window.__voiceProbe() })).catch(() => ({}));
        fs.writeFileSync(file, JSON.stringify({ ...data, console: run.consoleLog }, null, 1));
        console.log(`  trace: ${file}`);
      }
      await run?.browser.close();
    }
  }
} finally {
  server.stop();
}
console.log(`\nshots: ${SHOTS}`);
console.log(`MOCK focus e2e: ${rows.filter((r) => r.pass).length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
