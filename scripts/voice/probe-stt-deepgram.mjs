// usage: node probe-dg-stt.mjs [flux|nova3] [pcmfile] [eot_threshold]
import fs from 'node:fs';
const KEY = process.env.DEEPGRAM_API_KEY;
const which = process.argv[2] || 'flux';
const file = process.argv[3] || 'cmd16k.pcm';
const eot = process.argv[4] || '0.7';
const audio = fs.readFileSync(new URL('./fixtures/' + file, import.meta.url).pathname);
const durMs = Math.round(audio.length / 32);
// 1) temporary token
const g = await fetch('https://api.deepgram.com/v1/auth/grant', { method: 'POST', headers: { Authorization: 'Token ' + KEY, 'content-type': 'application/json' }, body: JSON.stringify({ ttl_seconds: 60 }) });
const gj = await g.json();
console.log('grant http', g.status, 'keys', Object.keys(gj), 'expires_in', gj.expires_in);
if (!gj.access_token) { console.log(JSON.stringify(gj).slice(0, 300)); process.exit(1); }
const qs = which === 'flux'
  ? new URLSearchParams({ model: 'flux-general-en', encoding: 'linear16', sample_rate: '16000', eot_threshold: eot, eot_timeout_ms: '3000' })
  : new URLSearchParams({ model: 'nova-3', encoding: 'linear16', sample_rate: '16000', interim_results: 'true', smart_format: 'true', endpointing: '300', utterance_end_ms: '1000', vad_events: 'true' });
qs.append('keyterm', 'Parth Nikumbh');
const url = `wss://api.deepgram.com/${which === 'flux' ? 'v2' : 'v1'}/listen?` + qs;
const ws = new WebSocket(url, ['bearer', gj.access_token]);
ws.binaryType = 'arraybuffer';
let t0 = performance.now(); let audioSentMs = 0; let speechEndWall = null; let last = 0; const gaps = []; let firstText = null;
const log = (...a) => console.log(String(Math.round(performance.now() - t0)).padStart(6), ...a);
ws.onmessage = (e) => {
  if (typeof e.data !== 'string') { log('binary?', e.data.byteLength); return; }
  const m = JSON.parse(e.data);
  if (m.type === 'TurnInfo') {
    const now = performance.now(); if (last) gaps.push(Math.round(now - last)); last = now;
    if (firstText === null && m.transcript) firstText = audioSentMs;
    const extra = m.event === 'EndOfTurn' ? ` trigger=${m.trigger || ''} ${speechEndWall ? `(+${Math.round(now - speechEndWall)}ms after end of speech)` : ''}` : '';
    if (m.event !== 'Update' || gaps.length % 3 === 0) log(m.event, `[audio@${audioSentMs}]`, JSON.stringify(m.transcript), 'eotc=' + (m.end_of_turn_confidence ?? '').toString().slice(0, 5), 'turn=' + m.turn_index, extra, m.event === 'StartOfTurn' ? 'keys=' + Object.keys(m).join(',') : '');
  } else if (m.type === 'Results') {
    const now = performance.now(); if (last) gaps.push(Math.round(now - last)); last = now;
    const t = m.channel?.alternatives?.[0]?.transcript || '';
    if (firstText === null && t) firstText = audioSentMs;
    log('Results', `[audio@${audioSentMs}]`, 'is_final=' + m.is_final, 'speech_final=' + m.speech_final, JSON.stringify(t), m.speech_final && speechEndWall ? `(+${Math.round(now - speechEndWall)}ms after end of speech)` : '');
  } else log(m.type, JSON.stringify(m).slice(0, 300));
};
ws.onerror = (e) => console.log('ws error', e.message || String(e));
ws.onclose = (e) => { gaps.sort((a, b) => a - b); console.log('close', e.code, e.reason); console.log(`SUMMARY ${which} speechDur=${durMs}ms firstTextAtAudio=${firstText}ms msgGaps median=${gaps[Math.floor(gaps.length / 2)]}ms max=${gaps[gaps.length - 1]}ms n=${gaps.length}`); process.exit(0); };
await new Promise((r, j) => { const i = setInterval(() => { if (ws.readyState === 1) { clearInterval(i); r(); } if (ws.readyState === 3) { clearInterval(i); j(new Error('closed before open')); } }, 5); });
t0 = performance.now(); log('open', url.split('?')[0], 'protocol=', ws.protocol);
const CH = 2560; let off = 0; const start = performance.now(); let announced = false;
const timer = setInterval(() => {
  const target = Math.floor((performance.now() - start) / 80) * CH;
  while (off < target) {
    const chunk = off < audio.length ? audio.subarray(off, Math.min(off + CH, audio.length)) : Buffer.alloc(CH);
    ws.send(chunk); off += CH; audioSentMs = Math.round(off / 32);
    if (!announced && off >= audio.length) { announced = true; speechEndWall = performance.now(); log('--- end of speech audio (', durMs, 'ms )'); }
  }
  if (off > audio.length + 32000 * 5) { clearInterval(timer); log('closing'); ws.send(JSON.stringify({ type: 'CloseStream' })); setTimeout(() => ws.close(), 800); }
}, 20);
