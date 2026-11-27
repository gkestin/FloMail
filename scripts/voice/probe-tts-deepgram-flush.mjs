const KEY = process.env.DEEPGRAM_API_KEY;
const g = await (await fetch('https://api.deepgram.com/v1/auth/grant', { method: 'POST', headers: { Authorization: 'Token ' + KEY, 'content-type': 'application/json' }, body: JSON.stringify({ ttl_seconds: 60 }) })).json();
const ws = new WebSocket('wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000', ['bearer', g.access_token]);
ws.binaryType = 'arraybuffer'; let t0 = performance.now(); let flushed = 0, warns = 0, bytes = 0;
ws.onmessage = (e) => { if (typeof e.data !== 'string') { bytes += e.data.byteLength; return; } const m = JSON.parse(e.data); if (m.type === 'Flushed') flushed++; else if (m.type !== 'Metadata') { warns++; console.log(Math.round(performance.now() - t0), JSON.stringify(m).slice(0, 300)); } };
ws.onclose = (e) => { console.log('close', e.code, e.reason, 'flushed', flushed, 'warnings', warns, 'audioMs', Math.round(bytes / 48)); process.exit(0); };
await new Promise((r) => { const i = setInterval(() => { if (ws.readyState === 1) { clearInterval(i); r(); } }, 5); });
t0 = performance.now();
for (let i = 0; i < 30; i++) { ws.send(JSON.stringify({ type: 'Speak', text: `Sentence number ${i + 1} is short. ` })); ws.send(JSON.stringify({ type: 'Flush' })); await new Promise((r) => setTimeout(r, 300)); }
await new Promise((r) => setTimeout(r, 6000)); ws.send(JSON.stringify({ type: 'Close' })); setTimeout(() => ws.close(), 800);
