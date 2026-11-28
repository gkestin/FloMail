// Same sentence at several speeds: measure audio duration and median F0 (autocorrelation).
const DG = process.env.DEEPGRAM_API_KEY, EL = process.env.ELEVENLABS_API_KEY;
const TEXT = 'Archived. Next, from Parth: he is thanking you for the class and asking whether you have office hours next week.';
const SR = 24000;
function f0Median(pcm) {
  const s = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  const win = 1024, hop = 512, minLag = Math.floor(SR / 400), maxLag = Math.floor(SR / 70);
  const f0s = [];
  for (let st = 0; st + win + maxLag < s.length; st += hop) {
    let energy = 0; for (let i = 0; i < win; i++) energy += s[st + i] * s[st + i];
    if (energy / win < 300 * 300) continue;
    let best = 0, bestLag = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let c = 0, e1 = 0, e2 = 0;
      for (let i = 0; i < win; i++) { const a = s[st + i], b = s[st + i + lag]; c += a * b; e1 += a * a; e2 += b * b; }
      const r = c / Math.sqrt(e1 * e2 + 1);
      if (r > best) { best = r; bestLag = lag; }
    }
    if (best > 0.75) f0s.push(SR / bestLag);
  }
  f0s.sort((a, b) => a - b);
  return { median: f0s.length ? Math.round(f0s[Math.floor(f0s.length / 2)]) : null, n: f0s.length };
}
function voicedMs(pcm) { // duration excluding leading/trailing silence
  const s = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  let a = 0, b = s.length - 1; while (a < s.length && Math.abs(s[a]) < 500) a++; while (b > a && Math.abs(s[b]) < 500) b--;
  return Math.round((b - a) / SR * 1000);
}
async function aura(speed) {
  const { access_token } = await (await fetch('https://api.deepgram.com/v1/auth/grant', { method: 'POST', headers: { Authorization: 'Token ' + DG, 'content-type': 'application/json' }, body: JSON.stringify({ ttl_seconds: 60 }) })).json();
  const ws = new WebSocket(`wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000${speed ? `&speed=${speed}` : ''}`, ['bearer', access_token]);
  ws.binaryType = 'arraybuffer'; const chunks = []; let err = null, closed = null;
  ws.onmessage = (e) => { if (typeof e.data === 'string') { const m = JSON.parse(e.data); if (m.type === 'Error' || m.type === 'Warning') err = JSON.stringify(m).slice(0, 200); } else chunks.push(Buffer.from(e.data)); };
  ws.onclose = (e) => { closed = `${e.code} ${e.reason}`; };
  await new Promise((r, j) => { ws.onopen = r; setTimeout(() => j(new Error('open timeout')), 5000); });
  ws.send(JSON.stringify({ type: 'Speak', text: TEXT })); ws.send(JSON.stringify({ type: 'Flush' }));
  await new Promise((r) => setTimeout(r, 4500)); try { ws.send(JSON.stringify({ type: 'Close' })); } catch {} ws.close();
  return { pcm: Buffer.concat(chunks), err, closed };
}
async function eleven(speed) {
  const { token } = await (await fetch('https://api.elevenlabs.io/v1/single-use-token/tts_websocket', { method: 'POST', headers: { 'xi-api-key': EL } })).json();
  const ws = new WebSocket(`wss://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM/multi-stream-input?model_id=eleven_flash_v2_5&output_format=pcm_24000&auto_mode=true&single_use_token=${token}`);
  const chunks = []; let err = null;
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.error) err = `${m.error} ${m.message || ''}`; if (m.audio) chunks.push(Buffer.from(m.audio, 'base64')); };
  await new Promise((r, j) => { ws.onopen = r; setTimeout(() => j(new Error('open timeout')), 5000); });
  ws.send(JSON.stringify({ text: ' ', context_id: 'a', voice_settings: { stability: 0.5, similarity_boost: 0.8, speed } }));
  ws.send(JSON.stringify({ text: TEXT + ' ', context_id: 'a' })); ws.send(JSON.stringify({ context_id: 'a', flush: true }));
  await new Promise((r) => setTimeout(r, 4500)); ws.send(JSON.stringify({ close_socket: true })); ws.close();
  return { pcm: Buffer.concat(chunks), err };
}
console.log('vendor        speed  voicedMs  ratio  F0median(Hz)  frames  notes');
for (const [name, fn, speeds] of [['deepgram-aura', aura, [null, 0.8, 1.2, 1.5, 1.8]], ['elevenlabs', eleven, [1.0, 0.8, 1.2, 1.4]]]) {
  let base = null;
  for (const sp of speeds) {
    try {
      const r = await fn(sp);
      const ms = voicedMs(r.pcm); if (base === null) base = ms;
      const f = f0Median(r.pcm);
      console.log(`${name.padEnd(13)} ${String(sp ?? 'none').padEnd(5)}  ${String(ms).padStart(7)}  ${(base / ms).toFixed(2).padStart(5)}  ${String(f.median).padStart(12)}  ${String(f.n).padStart(6)}  ${r.err || ''} ${r.closed && r.closed !== '1000 ' ? r.closed : ''}`);
    } catch (e) { console.log(name, sp, 'ERROR', e.message); }
  }
}
// Reference: what client-side playbackRate does — resampling at 1.25 shifts F0 by 1.25x.
const r = await aura(null); const s = new Int16Array(r.pcm.buffer, r.pcm.byteOffset, Math.floor(r.pcm.length / 2));
const n = Math.floor(s.length / 1.25); const out = new Int16Array(n); for (let i = 0; i < n; i++) out[i] = s[Math.floor(i * 1.25)];
const fr = f0Median(Buffer.from(out.buffer));
console.log(`resample x1.25 (=playbackRate)  voicedMs=${voicedMs(Buffer.from(out.buffer))} F0median=${fr.median}Hz  (pitch goes up)`);
