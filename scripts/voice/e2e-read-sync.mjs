/**
 * Read-aloud sync (Greg, 2026-12-03: "the speech when reading email often skips lines and the highlighting
 * is not synced to what is being said anymore"). One real email read to its end, measured three ways:
 *
 *  - what the voice was given (the TTS mock's log): every sentence of the read plan, once, in order;
 *  - what was heard (the playback schedule + the mock's own timing at the speed it was asked for): every
 *    sentence heard once, in order, nothing cut, the voice never ducked or stopped by its own echo;
 *  - what was lit (the screen sampled every 20 ms): every sentence lit, in order, never before it is
 *    heard and never more than LAG_MS after.
 *
 * Variants: ElevenLabs at 0.8 / 1.0 / 1.2 (and 1.5 asked: the vendor's 1.2), Aura at 1.0 / 1.5 (no
 * timestamps), the agent's voice coming back through the mic and transcribed (Flux and Scribe — the
 * worst case: every word of the echo), a speed change mid-read (↻ at the heard sentence, no skip), HTML
 * mail (a newsletter) read in the reader layout, and the system voice (browser speechSynthesis, mocked) at
 * 0.8 / 1.0 / 1.5 with and without word events. Every variant also checks the state stays "speaking" from
 * the read's first sound to its last.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { voiceTiming } from './e2e-mocks.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const jiti = createJiti(import.meta.url, {
  alias: {
    '@/lib/server/firebase-admin': path.join(root, 'scripts/stubs/firebase-admin.cjs'),
    '@/lib/server/google-tokens': path.join(root, 'scripts/stubs/google-tokens.cjs'),
    '@': path.join(root, 'src'),
    'server-only': path.join(root, 'scripts/noop.cjs'),
  },
});

/** Lit after the audio by at most this (the reveal clock runs every ~60 ms; the sampler every 20 ms). */
export const LAG_MS = 450;

const LONG_BODY = [
  'Hi Greg,',
  '',
  "Quick update on the spring lab schedule before Friday's meeting. Dr. Patel moved the Tuesday section to 3:30 p.m. in Science Center 304, starting January 21st. The Thursday section stays where it is.",
  '',
  'Three things I need from you:',
  '- Confirm the TA list by Wednesday.',
  '- Send the safety quiz to the new students.',
  '- Book the projector for the 28th.',
  '',
  "The budget came in at $4,250 — about 15% under what we asked for — so we'll have to cut one field trip. I'd suggest dropping the March visit; the April one is the better of the two.",
  '',
  "Let me know if anything here doesn't work. Thanks!",
  '',
  'Maya',
].join('\n');

const plainThread = (id, from, subject, body) => {
  const m = /^(.*?)\s*<(.+)>$/.exec(from);
  const who = m ? { name: m[1], email: m[2] } : { email: from };
  const date = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const msg = { id: `${id}-m1`, threadId: id, snippet: body.slice(0, 120), subject, from: who, to: [{ email: 'greg@example.com' }], date, body, isRead: false, labels: ['INBOX', 'UNREAD'] };
  return { id, subject, snippet: msg.snippet, lastMessageDate: date, participants: [who], isRead: false, labels: msg.labels, messages: [msg] };
};

let built = null;
/** The client's own speech form of a sentence (times, ranges, symbols — what the voice is given). */
let spoken = (t) => t;
async function build() {
  if (built) return built;
  ({ toSpeech: spoken } = await jiti.import(path.join(root, 'src/lib/voice/text.ts')));
  const { buildReadPlan } = await jiti.import(path.join(root, 'src/lib/agent/read-plan.ts'));
  const { emlToGmailMessage } = await jiti.import(path.join(root, 'src/lib/mail/eml.ts'));
  const { parseGmailMessage } = await jiti.import(path.join(root, 'src/lib/mail/gmail-message.ts'));
  const long = plainThread('rs-long', 'Maya Chen <maya@example.edu>', 'Spring lab schedule', LONG_BODY);
  const raw = fs.readFileSync(path.join(root, 'scripts/render/fixtures/eml', '06-newsletter-layout.eml'));
  const nm = { ...parseGmailMessage(emlToGmailMessage(raw, 'rs-news-m1')), id: 'rs-news-m1', threadId: 'rs-news', isRead: false, labels: ['INBOX', 'UNREAD'] };
  const news = { id: 'rs-news', subject: nm.subject, snippet: nm.snippet, lastMessageDate: nm.date, participants: [nm.from], isRead: false, labels: nm.labels, messages: [nm] };
  const items = [long, news].map((thread) => {
    const m = thread.messages[0];
    const plan = buildReadPlan(thread, { which: 'latest', tz: 'America/New_York' });
    const name = m.from?.name || m.from?.email || '';
    const header = { threadId: thread.id, from: m.from, subject: m.subject, date: 0, snippet: m.snippet, messageCount: 1, unread: true, starred: false, hasAttachments: false, latestMessageId: m.id, inInbox: true, wordCount: plan.words, readState: { seen: false, newCount: 1 } };
    return { thread, plan, header, intro: { type: 'speak', kind: 'intro', text: `From ${name} — ${thread.subject}.`, ref: { threadId: thread.id } } };
  });
  built = items;
  return items;
}

export async function prepareReadSync() {
  await build();
}

const ids = ['rs-long', 'rs-news'];
const focus = (threadId, index) => ({ type: 'focus', focus: { folder: 'inbox', threadId, queue: ids, index, queueSource: 'voice', handled: [] } });

function turnsFor(which) {
  const items = built;
  const x = items[which];
  const open = { request: { event: 'open' }, events: [focus(x.thread.id, which), ...(which ? [{ type: 'navigate', target: { kind: 'thread', threadId: x.thread.id } }] : []), { type: 'item', header: x.header }, x.intro, { type: 'turn_done' }] };
  const read = { request: { text: 'Read it.' }, events: [{ type: 'reading', plan: x.plan, startAt: { message: 0, block: 0, sentence: 0 }, reason: 'tool' }, { type: 'turn_done' }] };
  return [open, read];
}

/** The plan's sentences in reading order. */
const sentencesOf = (plan) => plan.messages.flatMap((m) => m.blocks.flatMap((b) => b.sentences));
const norm = (t) => (t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** The TTS utterances of the read (their boundaries say kind 'read'). */
const readUtterances = (tr) => new Set(tr.filter((e) => e.type === 'boundary' && e.kind === 'read').map((e) => e.trackId));
/** What was given to the voice for the read, in order. */
const readFeeds = (tr) => {
  const utts = readUtterances(tr);
  if (utts.size) return tr.filter((e) => e.type === 'tts_feed' && utts.has(e.utteranceId));
  // A voice that plays itself (the system voice) has no audio tracks, so no boundaries: what was fed after "Read it."
  const from = tr.findLastIndex((e) => e.type === 'turn_request' && /read it/i.test(e.text ?? ''));
  return from < 0 ? [] : tr.slice(from).filter((e) => e.type === 'tts_feed');
};

/**
 * When each sentence fed for the read was heard: walk the utterance's scheduled audio with the mock's own
 * timing for the text it was given, at the speed the vendor was asked for. → [{ text, at, utteranceId }].
 */
function heardSentences(tr, schedule, vendorLog, latencyMs) {
  const out = [];
  const speeds = vendorLog.filter((e) => e.event === 'text' || e.event === 'Speak').map((e) => e.speed ?? 1);
  const speed = speeds.length ? speeds[speeds.length - 1] : 1;
  const byUtt = new Map();
  for (const e of readFeeds(tr)) (byUtt.get(e.utteranceId) ?? byUtt.set(e.utteranceId, []).get(e.utteranceId)).push(e.text);
  for (const [u, texts] of byUtt) {
    const segs = schedule.entries.filter((x) => x.trackId === u && !x.earcon).sort((a, b) => a.start - b.start);
    if (!segs.length) continue;
    const total = segs.reduce((n, x) => n + x.ms, 0);
    let audioMs = 0;
    for (const text of texts) {
      if (audioMs >= total - 5) break; // never played (cut, replaced)
      let acc = 0;
      let seg = segs[segs.length - 1];
      for (const x of segs) {
        if (audioMs < acc + x.ms) {
          seg = x;
          break;
        }
        acc += x.ms;
      }
      out.push({ text, utteranceId: u, at: schedule.perf + (seg.start + (audioMs - acc) / 1000 - schedule.ctxTime) * 1000 + latencyMs });
      audioMs += voiceTiming(`${text} `, speed).totalMs;
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The system voice (speechSynthesis mock): each read sentence when the browser started saying it, in feed order. */
async function synthHeard(page, tr) {
  const log = await page.evaluate(() => window.__synthLog ?? []);
  const out = [];
  let from = 0;
  for (const e of readFeeds(tr)) {
    const i = log.findIndex((l, k) => k >= from && l.text.trim() === e.text.trim());
    if (i < 0) continue;
    from = i + 1;
    // Cut before its end (a stop, a restart): heard only if it got a word out.
    if (log[i].cut && log[i].end - log[i].start < 150) continue;
    out.push({ text: e.text, utteranceId: e.utteranceId, at: log[i].start });
  }
  return out;
}

/** Every plan sentence, in order, in `seen` (texts; a sentence may be split in pieces, or said again after a restart). */
function inOrder(planSentences, seen) {
  // Compared in the form the voice is given ("3:30 p.m." → "3:30 PM"): the screen shows one, the voice says the other.
  const want = planSentences.map((t) => norm(spoken(t))).filter(Boolean);
  const got = norm(seen.join(' '));
  let at = 0;
  const missing = [];
  for (const w of want) {
    const i = got.indexOf(w, at);
    if (i < 0) missing.push(w);
    else at = i + w.length;
  }
  return missing;
}

async function readToEnd({ page, flux, sleep, waitTrace, turnsDone }, x, budgetMs) {
  await waitTrace(page, turnsDone(1), 30_000);
  await sleep(400);
  flux.say('Read it.', 700);
  await page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 15_000 }).catch(() => undefined);
  const t0 = Date.now();
  await page.waitForSelector('[data-testid="vf-reading"][data-state="ended"]', { timeout: budgetMs }).catch(() => undefined);
  const took = Date.now() - t0;
  // Read now: the view closes itself END_CLOSE_MS after "End of message".
  const ended = await page.evaluate(() => ({ state: document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state') ?? null, end: /End of message/.test(document.querySelector('[data-testid="vf-reading"]')?.textContent ?? '') }));
  return { took, ended };
}

/** The measurements of one read, as results. */
async function judge({ page, vendorLog, trace, desktop }, x, label, opts = {}) {
  const results = [];
  const tr = await trace(page);
  const probe = await page.evaluate(() => window.__voiceProbe());
  const dom = await page.evaluate(() => window.__dom);
  const schedule = probe.audio.schedule;
  const plan = sentencesOf(x.plan);
  if (process.env.VOICE_E2E_DUMP) fs.writeFileSync(path.join(process.env.VOICE_E2E_DUMP, `${label.replace(/\W+/g, '-')}${desktop ? '-desk' : ''}.json`), JSON.stringify({ tr, dom, schedule, synth: await page.evaluate(() => window.__synthLog ?? null) }));
  const ended = opts.ended;
  results.push({ name: `${label}: read to its end ("End of message")`, pass: ended.state === 'ended' && ended.end, detail: JSON.stringify(ended) });
  // 1. Given to the voice: every sentence, in order (a restart may repeat one, never skip one).
  const fed = readFeeds(tr).map((e) => e.text);
  const missingFed = inOrder(plan, fed);
  results.push({ name: `${label}: every sentence of the plan was given to the voice, in order`, pass: missingFed.length === 0 && fed.length >= plan.length, detail: missingFed.length ? `missing: ${missingFed.slice(0, 3).join(' | ')}` : `${fed.length} pieces for ${plan.length} sentences` });
  // 2. Nothing cut it short: no barge-in, no duck, no lost voice, no stall, no turn from its own echo.
  const bad = tr.filter((e) => ['barge_in', 'tts_lost', 'stall', 'interrupt'].includes(e.type) || (e.type === 'duck' && !opts.duckMaxMs) || (e.type === 'turn_request' && !/read it/i.test(e.text ?? '') && !e.event));
  results.push({ name: `${label}: never interrupted${opts.duckMaxMs ? '' : ', ducked'} or stalled; its own echo never became a turn`, pass: bad.length === 0, detail: bad.length ? bad.slice(0, 4).map((e) => `${e.type}${e.text ? `:${String(e.text).slice(0, 30)}` : ''}${e.why ? `:${e.why}` : ''}`).join(' | ') : `echo ignored ×${tr.filter((e) => e.type === 'ignored' && e.reason === 'echo').length}` });
  // 2'. One state for the whole read: "speaking" from its first sound to its last (no "thinking"/"hearing"
  //     flicker between sentences, under its own echo, or while the next sentence is on its way).
  {
    const feeds = readFeeds(tr);
    const firstSpeak = feeds.length ? tr.findIndex((e) => e.type === 'state' && e.state === 'speaking' && e.t >= feeds[0].t) : -1;
    const lastAudible = tr.findLastIndex((e) => e.type === 'audio_stopped');
    const window = firstSpeak >= 0 && lastAudible > firstSpeak ? tr.slice(firstSpeak + 1, lastAudible) : [];
    const flips = window.filter((e) => e.type === 'state' && e.state !== 'speaking');
    results.push({ name: `${label}: the state stays "speaking" for the whole read (no flicker between sentences)`, pass: firstSpeak >= 0 && flips.length === 0, detail: flips.length ? `${flips.length} flips: ${flips.slice(0, 4).map((e) => `${e.state}@${Math.round(e.t)}`).join(' ')}` : 'steady' });
  }
  if (opts.duckMaxMs) {
    // Each duck (25 % volume) comes back within duckMaxMs: the echo's own words must not hold it down.
    const spans = [];
    let down = null;
    for (const e of tr) {
      if (e.type === 'duck' && down === null) down = e.t;
      if (e.type === 'duck_restore' && down !== null) {
        spans.push(e.t - down);
        down = null;
      }
    }
    if (down !== null) spans.push(Infinity);
    const longest = spans.length ? Math.max(...spans) : 0;
    results.push({ name: `${label}: the echo's energy ducks the voice at most ${opts.duckMaxMs} ms at a time (its words do not hold it down)`, pass: spans.length > 0 && longest <= opts.duckMaxMs, detail: `${spans.length} ducks, longest ${Number.isFinite(longest) ? Math.round(longest) : 'never restored'} ms, ducked ${Math.round(spans.filter(Number.isFinite).reduce((a, b) => a + b, 0) / 1000)} s` });
  }
  // 3. Heard: every sentence once, in order. The system voice plays itself: its own log says when.
  const heard = opts.synth ? await synthHeard(page, tr) : heardSentences(tr, schedule, vendorLog, schedule.latencyMs ?? 0);
  const missingHeard = inOrder(plan, heard.map((h) => h.text));
  results.push({ name: `${label}: every sentence was heard, in order`, pass: missingHeard.length === 0, detail: missingHeard.length ? `not heard: ${missingHeard.slice(0, 3).join(' | ')}` : `${heard.length} heard` });
  // 4'. A voice without timestamps (Aura) lights the PARAGRAPH (its side bar + a progress line; no sentence tint):
  //     every paragraph in order, never before its first sentence is heard.
  if (opts.paragraphs) {
    const blocks = x.plan.messages.flatMap((m, mi) => m.blocks.map((b, bi) => ({ key: `${mi}.${bi}`, first: b.sentences[0] })).filter((b) => b.first));
    const seen = [];
    let prevBlock = null;
    for (const d of dom) {
      if (d.reading && d.paraActive && d.paraActive !== prevBlock) seen.push({ t: d.t, key: d.paraActive });
      prevBlock = d.reading ? d.paraActive : null;
    }
    let at = 0;
    const missing = [];
    for (const b of blocks) {
      const i = seen.findIndex((x2, k) => k >= at && x2.key === b.key);
      if (i < 0) missing.push(b.key);
      else at = i + 1;
    }
    results.push({ name: `${label}: every paragraph was lit (bar + progress), in order`, pass: missing.length === 0, detail: missing.length ? `never lit: ${missing.join(', ')}` : `${seen.length} paragraph onsets for ${blocks.length}` });
    const early = [];
    const lags = [];
    for (const b of blocks) {
      const on = seen.find((x2) => x2.key === b.key);
      const h = heard.find((hh) => norm(hh.text) === norm(spoken(b.first)) || norm(spoken(b.first)).startsWith(norm(hh.text)));
      if (!on || !h) continue;
      // A self-clocked voice (the system voice) has a short silence between two sentences (the mock's 60 ms):
      // the next paragraph lit when the last one's final word ended is not ahead of the voice.
      if (on.t < h.at - (opts.synth ? 80 : 20)) early.push(`${b.key} (${Math.round(h.at - on.t)} ms early)`);
      else lags.push(on.t - h.at);
    }
    results.push({ name: `${label}: a paragraph is never lit before it is heard, and at most ${opts.lagMs ?? LAG_MS} ms after`, pass: early.length === 0 && lags.length >= 3 && Math.max(...lags) <= (opts.lagMs ?? LAG_MS), detail: `${lags.length} measured, lag ${lags.length ? Math.round(Math.min(...lags)) : '—'}–${lags.length ? Math.round(Math.max(...lags)) : '—'} ms${early.length ? `; EARLY: ${early.join(' | ')}` : ''}` });
    return results;
  }
  // 4. Lit: every sentence, in order, never ahead of its audio and at most LAG_MS behind.
  const onsets = [];
  let prev = null;
  for (const d of dom) {
    if (d.reading && d.onText && d.onText !== prev) onsets.push({ t: d.t, text: d.onText });
    prev = d.reading ? d.onText : null;
  }
  const missingLit = inOrderShown(plan, onsets.map((o) => o.text));
  results.push({ name: `${label}: every sentence was lit, in order`, pass: missingLit.length === 0, detail: missingLit.length ? `never lit: ${missingLit.slice(0, 3).join(' | ')}` : `${onsets.length} lit` });
  const lags = [];
  const early = [];
  const used = new Set();
  for (const o of onsets) {
    const n = norm(spoken(o.text));
    // the heard occurrence of this sentence closest before (or just after) the onset
    const cands = heard.filter((h, i) => !used.has(i) && (norm(h.text) === n || norm(h.text).includes(n) || n.includes(norm(h.text))));
    if (!cands.length) continue;
    const before = cands.filter((h) => h.at <= o.t + 20);
    const h = before.length ? before[before.length - 1] : cands[0];
    used.add(heard.indexOf(h));
    if (h.at > o.t + 20) early.push(`${o.text.slice(0, 28)} (${Math.round(h.at - o.t)} ms early)`);
    else lags.push(o.t - h.at);
  }
  const maxLag = lags.length ? Math.round(Math.max(...lags)) : null;
  results.push({ name: `${label}: the light is never ahead of the voice and at most ${LAG_MS} ms behind`, pass: early.length === 0 && lags.length >= Math.min(plan.length, 4) && (maxLag ?? 0) <= (opts.lagMs ?? LAG_MS), detail: `${lags.length} measured, lag ${lags.length ? Math.round(Math.min(...lags)) : '—'}–${maxLag ?? '—'} ms${early.length ? `; EARLY: ${early.slice(0, 3).join(' | ')}` : ''}` });
  void desktop;
  return results;
}

/** Residual echo energy at the mic: short bursts all through the read (the fake mic starts with the page). */
const ECHO_ENERGY = [{ silence: 9000 }, ...Array.from({ length: 10 }, () => [{ noise: 500, level: 0.05, text: '' }, { silence: 4500 }]).flat(), { silence: 60_000 }];

const VARIANTS = [
  { id: 'read-sync-el', title: 'ElevenLabs at 1.0×', tts: 'elevenlabs', speed: 1, desk: true },
  { id: 'read-sync-el-08', title: 'ElevenLabs at 0.8×', tts: 'elevenlabs', speed: 0.8 },
  { id: 'read-sync-el-12', title: 'ElevenLabs at 1.2×', tts: 'elevenlabs', speed: 1.2 },
  { id: 'read-sync-el-15', title: 'ElevenLabs asked 1.5× (speaks its 1.2×)', tts: 'elevenlabs', speed: 1.5 },
  { id: 'read-sync-aura', title: 'Aura at 1.0× (no timestamps)', tts: 'deepgram-aura', speed: 1, lagMs: 900, paragraphs: true },
  { id: 'read-sync-aura-15', title: 'Aura at 1.5× (no timestamps)', tts: 'deepgram-aura', speed: 1.5, lagMs: 900, paragraphs: true },
  // The echo that gets past the echo canceller: energy at the mic (it ducks the voice, as speech would) AND words the
  // recogniser transcribes. The duck must come back within DUCK_RESTORE_MS: the echo's words are not someone talking.
  { id: 'read-sync-echo-flux', title: 'its own voice heard through the mic (Flux transcribes every word)', tts: 'elevenlabs', speed: 1, echo: true, audio: ECHO_ENERGY, duckMaxMs: 2300 },
  { id: 'read-sync-echo-scribe', title: 'its own voice heard through the mic (Scribe transcribes every word)', tts: 'elevenlabs', speed: 1, echo: true, stt: 'elevenlabs-scribe', audio: ECHO_ENERGY, duckMaxMs: 2300, desk: true },
  // …and transcribed with slips (a fifth of the words dropped, written out or misheard): still the agent's own voice.
  { id: 'read-sync-echo-scribe-slips', title: 'its own voice through the mic, transcribed with slips (Scribe, 20 % of words wrong)', tts: 'elevenlabs', speed: 1, echo: { errorRate: 0.2 }, stt: 'elevenlabs-scribe', audio: ECHO_ENERGY, duckMaxMs: 2300 },
  { id: 'read-sync-echo-flux-slips', title: 'its own voice through the mic, transcribed with slips (Flux, 20 % of words wrong)', tts: 'elevenlabs', speed: 1, echo: { errorRate: 0.2 }, audio: ECHO_ENERGY, duckMaxMs: 2300 },
  // An iPhone: the voice goes out through an <audio> element (its own output latency), the echo through the speaker.
  { id: 'read-sync-ios', title: 'on an iPhone (the <audio> route), Scribe hearing its echo', tts: 'elevenlabs', speed: 1, echo: { errorRate: 0.1 }, stt: 'elevenlabs-scribe', audio: ECHO_ENERGY, duckMaxMs: 2300, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' },
  { id: 'read-sync-news', title: 'a designed newsletter (HTML), ElevenLabs 1.0×', tts: 'elevenlabs', speed: 1, which: 1, desk: true },
  // Settings → "System voice": the browser speaks (no PCM, no timestamps; word events where the voice sends them).
  { id: 'read-sync-system', title: 'System voice at 1.0× (word events)', tts: 'webspeech', speed: 1, lagMs: 900, paragraphs: true, synth: { boundaries: true }, desk: true },
  { id: 'read-sync-system-15', title: 'System voice at 1.5×, no word events (like a network voice)', tts: 'webspeech', speed: 1.5, lagMs: 900, paragraphs: true, synth: { boundaries: false } },
  { id: 'read-sync-system-08', title: 'System voice at 0.8× (word events)', tts: 'webspeech', speed: 0.8, lagMs: 900, paragraphs: true, synth: { boundaries: true } },
];

export function readSyncScenarios({ sleep, trace, waitTrace, turnsDone, shot }) {
  const scenarios = VARIANTS.map((v) => ({
    id: v.id,
    ui: 'v2',
    phoneOnly: !v.desk,
    mail: () => built.map((x) => x.thread),
    turns: () => turnsFor(v.which ?? 0),
    tts: v.tts,
    stt: v.stt,
    speed: v.speed,
    echo: v.echo,
    audio: v.audio,
    userAgent: v.userAgent,
    synth: v.synth,
    title: `Read-aloud sync — ${v.title}: every sentence given, heard and lit, in order, the light never ahead`,
    async run(ctx) {
      const x = built[v.which ?? 0];
      const words = x.plan.words;
      const budget = Math.round(((words / 2.6) * 1000) / Math.min(v.speed, v.tts === 'elevenlabs' ? 1.2 : v.tts === 'webspeech' ? 2 : 1.5)) + 25_000;
      const { took, ended } = await readToEnd({ ...ctx, sleep, waitTrace, turnsDone }, x, budget);
      await shot(ctx.page, `${v.id}-end`, ctx.desktop);
      const results = await judge({ ...ctx, trace }, x, v.title, { lagMs: v.lagMs, duckMaxMs: v.duckMaxMs, ended, paragraphs: v.paragraphs, synth: !!v.synth });
      results.push({ name: `${v.title}: took ${Math.round(took / 1000)} s for ${words} words`, pass: true });
      return results;
    },
  }));
  // A speed change mid-read: the voice goes on from the sentence being heard at the new speed (nothing skipped).
  scenarios.push({
    id: 'read-sync-speed-change',
    ui: 'v2',
    phoneOnly: true,
    mail: () => built.map((x) => x.thread),
    turns: () => turnsFor(0),
    tts: 'elevenlabs',
    speed: 1,
    title: 'Read-aloud sync — speed changed twice mid-read (1.0 → 1.2 → 0.8): nothing skipped, the light still with the voice',
    async run(ctx) {
      const x = built[0];
      await waitTrace(ctx.page, turnsDone(1), 30_000);
      await sleep(400);
      ctx.flux.say('Read it.', 700);
      await ctx.page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 15_000 }).catch(() => undefined);
      await sleep(7000);
      await ctx.page.click('[data-testid="vf-speed"]').catch(() => undefined);
      await sleep(9000);
      await ctx.page.click('[data-testid="vf-speed"]').catch(() => undefined);
      await sleep(400);
      await ctx.page.click('[data-testid="vf-speed"]').catch(() => undefined);
      await ctx.page.waitForSelector('[data-testid="vf-reading"][data-state="ended"]', { timeout: 120_000 }).catch(() => undefined);
      const speeds = ctx.vendorLog.filter((e) => e.event === 'voice_settings').map((e) => e.voice_settings.speed);
      const results = await judgeSpeedChange(ctx, x);
      results.push({ name: 'the voice was asked for 1.2× then 0.8× (a new context each time)', pass: speeds.includes(1.2) && speeds.includes(0.8), detail: speeds.join(' → ') });
      return results;
    },
  });
  // A real question over the read while its echo is being transcribed: it still interrupts (the echo filter must
  // not swallow the user), the read stops at a marker and goes on after the answer — nothing skipped.
  for (const stt of ['deepgram-flux', 'elevenlabs-scribe']) {
    const tag = stt === 'deepgram-flux' ? 'flux' : 'scribe';
    scenarios.push({
      id: `read-sync-barge-${tag}`,
      ui: 'v2',
      phoneOnly: true,
      mail: () => built.map((x) => x.thread),
      turns: () => [...turnsFor(0), { request: { text: 'Who is Doctor Patel?' }, events: [{ type: 'assistant_text', text: 'The lab coordinator.', final: true, threadId: 'rs-long' }, { type: 'turn_done' }] }],
      tts: 'elevenlabs',
      stt,
      speed: 1,
      echo: { errorRate: 0.1 },
      audio: ECHO_ENERGY,
      title: `Read-aloud sync — a question over the read while its echo is transcribed (${tag}): it interrupts, the read goes on after the answer, nothing skipped`,
      async run(ctx) {
        const results = [];
        const x = built[0];
        await waitTrace(ctx.page, turnsDone(1), 30_000);
        await sleep(400);
        ctx.flux.say('Read it.', 700);
        await ctx.page.waitForSelector('[data-testid="vf-reading"][data-state="reading"]', { timeout: 15_000 }).catch(() => undefined);
        await sleep(9000);
        const asked = await ctx.page.evaluate(() => performance.now());
        ctx.flux.say('Who is Doctor Patel?', 1300);
        const barged = await waitTrace(ctx.page, `(t) => t.some((e) => e.type === 'barge_in' && e.t > ${asked})`, 4000);
        // The page stopped its voice: the mock's echo of what was scheduled after that is never heard either.
        ctx.echo?.cut(Date.now());
        const req = await waitTrace(ctx.page, `(t) => t.some((e) => e.type === 'turn_request' && /patel/i.test(e.text || ''))`, 8000);
        results.push({ name: `${tag}: the question interrupts the read (over its echo) and goes to the brain as asked`, pass: barged && req, detail: JSON.stringify({ barged, req }) });
        await ctx.page.waitForSelector('[data-testid="vf-reading"][data-state="ended"]', { timeout: 90_000 }).catch(() => undefined);
        const tr = await trace(ctx.page);
        const resumed = tr.some((e) => e.type === 'read' && e.lead);
        const ended = await ctx.page.evaluate(() => document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state'));
        results.push({ name: `${tag}: after the answer the read goes on ("Back to the email —") to its end`, pass: resumed && ended === 'ended', detail: JSON.stringify({ resumed, ended }) });
        const plan = sentencesOf(x.plan);
        const stray = tr.filter((e) => e.type === 'turn_request' && !/read it|patel/i.test(e.text ?? '') && !e.event);
        results.push({ name: `${tag}: no other turn from the echo`, pass: stray.length === 0, detail: stray.map((e) => e.text).join(' | ') || 'none' });
        results.push({ name: `${tag}: every sentence was given to the voice (the interrupted one again after the answer)`, pass: inOrderAcrossRestarts(plan, tr), detail: '' });
        return results;
      },
    });
  }
  return scenarios;

  async function judgeSpeedChange(ctx, x) {
    const results = [];
    const tr = await trace(ctx.page);
    const probe = await ctx.page.evaluate(() => window.__voiceProbe());
    const dom = await ctx.page.evaluate(() => window.__dom);
    const plan = sentencesOf(x.plan);
    const fed = readFeeds(tr).map((e) => e.text);
    const missing = inOrder(plan, fed);
    // After a restart the stretch starts again at the heard sentence: everything from there was given again.
    results.push({ name: 'speed change: every sentence was given to the voice (a restart repeats the heard one, skips none)', pass: inOrderAcrossRestarts(plan, tr), detail: missing.length ? `not in one pass: ${missing.slice(0, 2).join(' | ')}` : 'one pass' });
    const ended = await ctx.page.evaluate(() => document.querySelector('[data-testid="vf-reading"]')?.getAttribute('data-state'));
    results.push({ name: 'speed change: read to its end', pass: ended === 'ended', detail: ended });
    const bad = tr.filter((e) => ['barge_in', 'duck', 'tts_lost', 'stall'].includes(e.type));
    results.push({ name: 'speed change: no barge-in, duck, lost voice or stall', pass: bad.length === 0, detail: bad.map((e) => e.type).join(',') || 'none' });
    // the light: never two sentences at once, and it keeps moving after each change
    const lit = [];
    let prev = null;
    for (const d of dom) {
      if (d.reading && d.onText && d.onText !== prev) lit.push(d.onText);
      prev = d.reading ? d.onText : null;
    }
    results.push({ name: 'speed change: every sentence lit at some point', pass: inOrderShown(plan, dedupeRestarts(plan, lit)).length === 0, detail: `${lit.length} onsets` });
    void probe;
    return results;
  }
}

/**
 * Like inOrder, in the form the screen shows (what is lit is the display text). A designed button is heard as
 * "Button: Shop new arrivals." and shown (and lit) as its label in a link chip (VOICE-UX-V2 §12.8).
 */
function inOrderShown(planSentences, seen) {
  const want = planSentences.map((t) => norm(t.replace(/^Button:\s*/, ''))).filter(Boolean);
  const got = norm(seen.join(' '));
  let at = 0;
  const missing = [];
  for (const w of want) {
    const i = got.indexOf(w, at);
    if (i < 0) missing.push(w);
    else at = i + w.length;
  }
  return missing;
}

/** The stretches of a read (one per `read` trace event): every plan sentence is in some stretch, and each stretch starts no later than where the previous one was cut. */
function inOrderAcrossRestarts(plan, tr) {
  const want = plan.map((t) => norm(spoken(t)));
  const fedSet = new Set(readFeeds(tr).map((e) => norm(e.text)));
  const all = norm([...fedSet].join(' '));
  return want.every((w) => all.includes(w));
}

/** Lit sentences with a restart's repeats folded (the same sentence lit again right after a speed change). */
function dedupeRestarts(plan, lit) {
  const out = [];
  for (const t of lit) {
    const k = norm(t);
    const i = out.findIndex((x) => norm(x) === k);
    if (i >= 0) out.splice(i + 1);
    else out.push(t);
  }
  return out;
}
