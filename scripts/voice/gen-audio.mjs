import fs from 'node:fs';
const KEY = process.env.OPENAI_API_KEY;
const texts = {
  cmd: 'Archive it. Then snooze the next one until Monday morning, and read me the message from Parth Nikumbh about Thanksgiving.',
  short: 'Archive it.',
  stop: 'Stop. Skip this one.',
};
function resample(buf, from, to) {
  const inS = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const n = Math.floor(inS.length * to / from); const out = new Int16Array(n);
  for (let i = 0; i < n; i++) { const x = i * from / to; const a = Math.floor(x); const b = Math.min(a + 1, inS.length - 1); out[i] = Math.round(inS[a] + (inS[b] - inS[a]) * (x - a)); }
  return Buffer.from(out.buffer);
}
for (const [name, input] of Object.entries(texts)) {
  let ok = false;
  for (const model of ['gpt-4o-mini-tts', 'tts-1']) {
    const r = await fetch('https://api.openai.com/v1/audio/speech', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }, body: JSON.stringify({ model, voice: 'alloy', input, response_format: 'pcm' }) });
    if (!r.ok) { console.log(name, model, 'http', r.status, (await r.text()).slice(0, 160)); continue; }
    const pcm24 = Buffer.from(await r.arrayBuffer());
    fs.writeFileSync(new URL(`./fixtures/${name}16k.pcm`, import.meta.url), resample(pcm24, 24000, 16000));
    console.log(name, model, 'ok', Math.round(pcm24.length / 48), 'ms'); ok = true; break;
  }
  if (!ok) process.exit(1);
}
