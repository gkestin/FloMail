// usage: node probe-tts.mjs <single|multi>
const KEY = process.env.ELEVENLABS_API_KEY;
const mode = process.argv[2] || 'single';
const voice = '21m00Tcm4TlvDq8ikWAM';
const tr = await fetch('https://api.elevenlabs.io/v1/single-use-token/tts_websocket', { method: 'POST', headers: { 'xi-api-key': KEY } });
const tj = await tr.json();
console.log('token http', tr.status, 'keys', Object.keys(tj));
const path = mode === 'multi' ? 'multi-stream-input' : 'stream-input';
const url = `wss://api.elevenlabs.io/v1/text-to-speech/${voice}/${path}?model_id=eleven_flash_v2_5&output_format=pcm_24000&sync_alignment=true&inactivity_timeout=60&single_use_token=${tj.token}`;
const ws = new WebSocket(url);
let t0 = performance.now(); const log = (...a) => console.log(String(Math.round(performance.now() - t0)).padStart(6), ...a);
let firstText = null, firstAudio = {}, bytes = {}, shown = 0;
ws.onmessage = (e) => {
  const m = JSON.parse(e.data); const ctx = m.contextId || m.context_id || 'default';
  if (m.audio) {
    const n = Buffer.from(m.audio, 'base64').length; bytes[ctx] = (bytes[ctx] || 0) + n;
    if (!firstAudio[ctx]) { firstAudio[ctx] = performance.now(); log(`FIRST AUDIO ctx=${ctx} +${Math.round(firstAudio[ctx] - firstText)}ms after first text; keys=${Object.keys(m).join(',')}`); }
    if (shown < 3) { shown++; const al = m.alignment || m.normalizedAlignment; log('audio chunk', n, 'bytes; alignment keys=', al ? Object.keys(al).join(',') : null, al ? JSON.stringify(al).slice(0, 260) : ''); }
  } else log('msg', JSON.stringify(m).slice(0, 300));
};
ws.onerror = (e) => console.log('ws error', e.message || String(e));
ws.onclose = (e) => { console.log('close', e.code, e.reason, 'bytes', JSON.stringify(bytes), 'audioMs', JSON.stringify(Object.fromEntries(Object.entries(bytes).map(([k, v]) => [k, Math.round(v / 48)])))); process.exit(0); };
await new Promise((r) => { const i = setInterval(() => { if (ws.readyState === 1) { clearInterval(i); r(); } }, 5); });
t0 = performance.now(); log('open', path);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = async (text, ctx) => {
  const words = text.split(' ');
  for (const w of words) { ws.send(JSON.stringify(mode === 'multi' ? { text: w + ' ', context_id: ctx } : { text: w + ' ' })); if (firstText === null) firstText = performance.now(); await sleep(15); }
};
if (mode === 'single') {
  ws.send(JSON.stringify({ text: ' ', voice_settings: { stability: 0.5, similarity_boost: 0.8, speed: 1.0 } }));
  await say('Archived. Next up is a note from Parth about Thanksgiving. Want me to read it?');
  ws.send(JSON.stringify({ text: ' ', flush: true })); log('flushed utterance 1');
  await sleep(3500);
  firstText = null; firstAudio = {}; shown = 0;
  await say('Second utterance on the same socket, to see if reuse works.');
  ws.send(JSON.stringify({ text: ' ', flush: true })); log('flushed utterance 2');
  await sleep(3500);
  ws.send(JSON.stringify({ text: '' })); log('sent close');
  await sleep(1500); ws.close();
} else {
  ws.send(JSON.stringify({ text: ' ', context_id: 'a', voice_settings: { stability: 0.5, similarity_boost: 0.8, speed: 1.0 } }));
  await say('Archived. Next up is a long note from Parth about Thanksgiving, and it goes on for quite a while so that we can interrupt it in the middle of the sentence.', 'a');
  ws.send(JSON.stringify({ context_id: 'a', flush: true })); log('flushed a');
  await sleep(700);
  ws.send(JSON.stringify({ context_id: 'a', close_context: true })); log('closed context a (barge-in)');
  firstText = null;
  ws.send(JSON.stringify({ text: ' ', context_id: 'b' }));
  await say('New context after the interruption.', 'b');
  ws.send(JSON.stringify({ context_id: 'b', flush: true })); log('flushed b');
  await sleep(3000);
  ws.send(JSON.stringify({ close_socket: true })); log('close_socket');
  await sleep(1500); ws.close();
}
