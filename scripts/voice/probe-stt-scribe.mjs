// usage: node probe-stt.mjs <model_id> <commit_strategy> [keyterms:0|1]
import fs from 'node:fs';
const KEY = process.env.ELEVENLABS_API_KEY;
const model = process.argv[2] || 'scribe_v3_live';
const strategy = process.argv[3] || 'vad';
const useKey = process.argv[4] === '1';
const pcmPath = new URL('./fixtures/cmd16k.pcm', import.meta.url).pathname;
async function ensureAudio() {
  if (fs.existsSync(pcmPath)) return fs.readFileSync(pcmPath);
  const r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM/stream?output_format=pcm_16000', {
    method: 'POST', headers: { 'xi-api-key': KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Archive it. Then snooze the next one until Monday morning, and read me the message from Parth Nikumbh about Thanksgiving.', model_id: 'eleven_flash_v2_5' }),
  });
  if (!r.ok) throw new Error('tts ' + r.status + ' ' + (await r.text()).slice(0, 300));
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(pcmPath, buf);
  return buf;
}
const audio = await ensureAudio();
const durMs = Math.round(audio.length / 32);
const tr = await fetch('https://api.elevenlabs.io/v1/single-use-token/realtime_scribe', { method: 'POST', headers: { 'xi-api-key': KEY } });
const tj = await tr.json();
console.log('token http', tr.status, 'keys', Object.keys(tj), 'prefix', String(tj.token || '').slice(0, 6));
const qs = new URLSearchParams({ model_id: model, token: tj.token, audio_format: 'pcm_16000', commit_strategy: strategy, language_code: 'en' });
if (strategy !== 'manual') qs.set('vad_silence_threshold_secs', '0.6');
if (useKey) { qs.append('keyterms', 'Parth Nikumbh'); qs.append('keyterms', 'FloMail'); }
const ws = new WebSocket('wss://api.elevenlabs.io/v1/speech-to-text/realtime?' + qs);
let t0 = performance.now(); let audioSentMs = 0; let lastPartialAt = 0; const gaps = []; let firstPartial = null; let speechEndWall = null;
const log = (...a) => console.log(String(Math.round(performance.now() - t0)).padStart(6), ...a);
ws.onmessage = (e) => {
  const m = JSON.parse(e.data); const type = m.message_type;
  if (type === 'partial_transcript') {
    const now = performance.now();
    if (firstPartial === null && m.text) firstPartial = audioSentMs;
    if (lastPartialAt) gaps.push(Math.round(now - lastPartialAt)); lastPartialAt = now;
    log('partial', `[audio@${audioSentMs}]`, JSON.stringify(m.text), m.turn_probability !== undefined ? 'tp=' + m.turn_probability : '', 'keys=' + Object.keys(m).join(','));
  } else if (type === 'committed_transcript' || type === 'committed_transcript_with_timestamps') {
    log(type, JSON.stringify(m.text), speechEndWall ? `(+${Math.round(performance.now() - speechEndWall)}ms after end of speech)` : '', 'keys=' + Object.keys(m).join(','));
  } else log(type, JSON.stringify(m).slice(0, 500));
};
ws.onerror = (e) => console.log('ws error', e.message || String(e));
ws.onclose = (e) => {
  console.log('close', e.code, e.reason);
  gaps.sort((a, b) => a - b);
  console.log(`SUMMARY model=${model} strategy=${strategy} speechDur=${durMs}ms firstNonEmptyPartialAtAudio=${firstPartial}ms partialGaps median=${gaps[Math.floor(gaps.length / 2)]}ms max=${gaps[gaps.length - 1]}ms n=${gaps.length}`);
  process.exit(0);
};
await new Promise((r) => { const i = setInterval(() => { if (ws.readyState === 1) { clearInterval(i); r(); } }, 5); });
t0 = performance.now(); log('open');
const CH = 3200; let off = 0; const start = performance.now(); let announced = false;
const timer = setInterval(() => {
  const target = Math.floor((performance.now() - start) / 100) * CH;
  while (off < target) {
    const chunk = off < audio.length ? audio.subarray(off, Math.min(off + CH, audio.length)) : Buffer.alloc(CH);
    ws.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: chunk.toString('base64'), commit: false, sample_rate: 16000 }));
    off += CH; audioSentMs = Math.round(off / 32);
    if (!announced && off >= audio.length) { announced = true; speechEndWall = performance.now(); log('--- end of speech audio (', durMs, 'ms )'); }
  }
  if (off > audio.length + 32000 * 5) { clearInterval(timer); log('closing'); ws.close(); }
}, 20);
