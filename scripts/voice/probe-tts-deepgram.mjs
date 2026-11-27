// usage: node probe-dg-tts.mjs [v1|v2] [model]
const KEY = process.env.DEEPGRAM_API_KEY;
const ver = process.argv[2] || 'v1';
const model = process.argv[3] || (ver === 'v1' ? 'aura-2-thalia-en' : 'flux-haley-en');
const g = await fetch('https://api.deepgram.com/v1/auth/grant', { method: 'POST', headers: { Authorization: 'Token ' + KEY, 'content-type': 'application/json' }, body: JSON.stringify({ ttl_seconds: 60 }) });
const gj = await g.json();
const url = `wss://api.deepgram.com/${ver}/speak?model=${model}&encoding=linear16&sample_rate=24000`;
const ws = new WebSocket(url, ['bearer', gj.access_token]);
ws.binaryType = 'arraybuffer';
let t0 = performance.now(); const log = (...a) => console.log(String(Math.round(performance.now() - t0)).padStart(6), ...a);
let firstText = null, firstAudio = null, bytes = 0, segBytes = 0, chunks = 0;
ws.onmessage = (e) => {
  if (typeof e.data === 'string') { const m = JSON.parse(e.data); log('msg', JSON.stringify(m).slice(0, 260), m.type === 'Flushed' || m.type === 'Cleared' ? `segAudioMs=${Math.round(segBytes / 48)}` : ''); if (m.type === 'Flushed' || m.type === 'Cleared') segBytes = 0; return; }
  const n = e.data.byteLength; bytes += n; segBytes += n; chunks++;
  if (firstAudio === null) { firstAudio = performance.now(); log(`FIRST AUDIO +${Math.round(firstAudio - firstText)}ms after first text (${n} bytes)`); }
};
ws.onerror = (e) => console.log('ws error', e.message || String(e));
ws.onclose = (e) => { console.log('close', e.code, e.reason, 'totalAudioMs', Math.round(bytes / 48), 'chunks', chunks); process.exit(0); };
await new Promise((r, j) => { const i = setInterval(() => { if (ws.readyState === 1) { clearInterval(i); r(); } if (ws.readyState === 3) { clearInterval(i); j(new Error('closed before open')); } }, 5); });
t0 = performance.now(); log('open', url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = async (text) => { for (const w of text.split(' ')) { ws.send(JSON.stringify({ type: 'Speak', text: w + ' ' })); if (firstText === null) firstText = performance.now(); await sleep(12); } };
// A: stream words of a sentence, flush at the end
await say('Archived. Next up is a note from Parth about Thanksgiving.');
ws.send(JSON.stringify({ type: 'Flush' })); log('Flush 1');
await sleep(2500);
// B: second utterance on the same socket (reuse) + measure again
firstText = null; firstAudio = null;
await say('This is a second, longer utterance on the same socket, which we will interrupt in the middle to test the clear message and see how quickly audio stops arriving.');
ws.send(JSON.stringify({ type: 'Flush' })); log('Flush 2');
await sleep(500);
ws.send(JSON.stringify({ type: 'Clear' })); log('Clear (barge-in)');
await sleep(1200);
// C: after clear, speak again
firstText = null; firstAudio = null;
await say('After the interruption.');
ws.send(JSON.stringify({ type: 'Flush' })); log('Flush 3');
await sleep(2000);
ws.send(JSON.stringify({ type: 'Close' })); log('Close');
await sleep(1000); ws.close();
