// Are ElevenLabs alignment times chunk-relative or cumulative? usage: node probe-el-align.mjs <single|multi> [auto]
const KEY = process.env.ELEVENLABS_API_KEY; const mode = process.argv[2] || 'multi'; const auto = process.argv[3] === 'auto';
const voice = 'EXAVITQu4vr4xnSDxMaL';
const { token } = await (await fetch('https://api.elevenlabs.io/v1/single-use-token/tts_websocket', { method: 'POST', headers: { 'xi-api-key': KEY } })).json();
const path = mode === 'multi' ? 'multi-stream-input' : 'stream-input';
const ws = new WebSocket(`wss://api.elevenlabs.io/v1/text-to-speech/${voice}/${path}?model_id=eleven_flash_v2_5&output_format=pcm_24000&sync_alignment=true&inactivity_timeout=60${auto ? '&auto_mode=true' : ''}&single_use_token=${token}`);
let received = {}; let n = 0;
ws.onmessage = (e) => { const m = JSON.parse(e.data); const ctx = m.contextId || 'default';
  if (m.audio) { const ms = Buffer.from(m.audio, 'base64').length / 48; const a = m.alignment, na = m.normalizedAlignment; const before = received[ctx] || 0; received[ctx] = before + ms;
    console.log(`#${++n} ctx=${ctx} audioMs=${Math.round(ms)} receivedBefore=${Math.round(before)} | alignment: ${a ? `n=${a.chars.length} first=${a.charStartTimesMs[0]} last=${a.charStartTimesMs.at(-1)}+${a.charDurationsMs.at(-1)} "${a.chars.join('').slice(0, 28)}"` : 'null'} | normalized: ${na ? `first=${na.charStartTimesMs[0]} last=${na.charStartTimesMs.at(-1)}` : 'null'}`);
  } else console.log('msg', JSON.stringify(m).slice(0, 160)); };
ws.onclose = (e) => { console.log('close', e.code, e.reason); process.exit(0); };
await new Promise((r) => { const i = setInterval(() => { if (ws.readyState === 1) { clearInterval(i); r(); } }, 5); });
const send = (o) => ws.send(JSON.stringify(mode === 'multi' ? { ...o, context_id: 'a' } : o));
send({ text: ' ', voice_settings: { stability: 0.5, similarity_boost: 0.8, speed: 1.0 } });
const sentences = ['Archived. ', 'Next up is a note from Parth Nikumbh about Thanksgiving, and it is short. ', 'Here it is. ', 'Hi Greg, quick note about Thanksgiving. ', 'We are planning dinner for six on Thursday at our place. '];
for (const s of sentences) { send({ text: s }); await new Promise((r) => setTimeout(r, 250)); }
send(mode === 'multi' ? { flush: true } : { text: ' ', flush: true });
await new Promise((r) => setTimeout(r, 6000));
if (mode === 'multi') ws.send(JSON.stringify({ close_socket: true })); else ws.send(JSON.stringify({ text: '' }));
setTimeout(() => ws.close(), 1200);
