// Proves that the grants minted by the SERVER code (src/lib/server/voice-grants.ts) open the
// real vendor sockets exactly the way the client adapters use them.
//   set -a; source .env.local; set +a; node --no-warnings scripts/voice/probe-grants.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const stubs = path.join(root, 'scripts', 'stubs');
const jiti = createJiti(import.meta.url, {
  alias: {
    '@/lib/server/firebase-admin': path.join(stubs, 'firebase-admin.cjs'),
    '@/lib/server/google-tokens': path.join(stubs, 'google-tokens.cjs'),
    'server-only': path.join(stubs, 'firebase-admin.cjs'),
    '@': path.join(root, 'src'),
  },
});
const { mintGrants, buildKeyterms } = await jiti.import(path.join(root, 'src/lib/server/voice-grants.ts'));
const env = { deepgramKey: process.env.DEEPGRAM_API_KEY, elevenLabsKey: process.env.ELEVENLABS_API_KEY };
const audio = fs.readFileSync(path.join(root, 'scripts/voice/fixtures/short16k.pcm'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const record = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

function open(ws) {
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(new Error(e.message || 'socket error'));
    ws.onclose = (e) => reject(new Error(`closed ${e.code} ${e.reason}`));
  });
}

async function tryStt(grant) {
  const t0 = performance.now();
  let interim = null; let final = null;
  if (grant.provider === 'deepgram-flux') {
    const qs = new URLSearchParams({ model: grant.model, encoding: 'linear16', sample_rate: '16000', eot_threshold: String(grant.eotThreshold), eot_timeout_ms: String(grant.eotTimeoutMs) });
    for (const k of grant.keyterms) qs.append('keyterm', k);
    const ws = new WebSocket(`${grant.url}?${qs}`, ['bearer', grant.token]);
    ws.binaryType = 'arraybuffer';
    await open(ws);
    ws.onclose = null;
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      const m = JSON.parse(e.data);
      if (m.type === 'TurnInfo' && m.transcript && interim === null) interim = Math.round(performance.now() - t0);
      if (m.type === 'TurnInfo' && m.event === 'EndOfTurn' && final === null) final = m.transcript;
    };
    for (let off = 0; off < audio.length + 32000 * 2 && final === null; off += 2560) {
      ws.send(off < audio.length ? audio.subarray(off, Math.min(off + 2560, audio.length)) : Buffer.alloc(2560));
      await sleep(80);
    }
    ws.send(JSON.stringify({ type: 'CloseStream' })); ws.close();
  } else if (grant.provider === 'elevenlabs-scribe') {
    const qs = new URLSearchParams({ model_id: grant.model, token: grant.token, audio_format: 'pcm_16000', commit_strategy: 'vad', vad_silence_threshold_secs: String(grant.vadSilenceSecs), language_code: 'en' });
    for (const k of grant.keyterms) qs.append('keyterms', k);
    const ws = new WebSocket(`${grant.url}?${qs}`);
    await open(ws);
    ws.onclose = null;
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.message_type === 'partial_transcript' && m.text && interim === null) interim = Math.round(performance.now() - t0);
      if (m.message_type === 'committed_transcript' && m.text && final === null) final = m.text;
      if (/error|exceeded/.test(m.message_type || '')) final = `ERROR ${JSON.stringify(m)}`;
    };
    for (let off = 0; off < audio.length + 32000 * 3 && final === null; off += 3200) {
      const chunk = off < audio.length ? audio.subarray(off, Math.min(off + 3200, audio.length)) : Buffer.alloc(3200);
      ws.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: chunk.toString('base64'), commit: false, sample_rate: 16000 }));
      await sleep(100);
    }
    ws.close();
  } else return record(`stt ${grant.provider}`, true, 'browser-only provider, nothing to mint');
  record(`stt ${grant.provider}: grant opens the socket and transcribes`, !!final && /archive/i.test(final), `first interim ${interim} ms, final ${JSON.stringify(final)}, keyterms ${grant.keyterms.length}`);
}

async function tryTts(grant) {
  const t0 = performance.now();
  let firstAudio = null; let bytes = 0; let aligned = false; let error = null;
  if (grant.provider === 'elevenlabs') {
    const qs = new URLSearchParams({ model_id: grant.model, output_format: `pcm_${grant.sampleRate}`, sync_alignment: 'true', auto_mode: 'true', inactivity_timeout: '60', single_use_token: grant.token });
    const ws = new WebSocket(`${grant.url}?${qs}`);
    await open(ws);
    ws.onclose = null;
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.error) error = `${m.error} ${m.message || ''}`;
      if (m.audio) { bytes += Buffer.from(m.audio, 'base64').length; if (firstAudio === null) firstAudio = Math.round(performance.now() - t0); if (m.alignment?.chars?.length) aligned = true; }
    };
    ws.send(JSON.stringify({ text: ' ', context_id: 'u1', voice_settings: { stability: 0.5, similarity_boost: 0.8, speed: grant.speed || 1 } }));
    ws.send(JSON.stringify({ text: 'Archived the Klarna promo. ', context_id: 'u1' }));
    ws.send(JSON.stringify({ context_id: 'u1', flush: true }));
    await sleep(2500);
    ws.send(JSON.stringify({ close_socket: true })); ws.close();
    return record(`tts elevenlabs (${grant.voiceId}): grant opens the socket and speaks with alignment`, !error && bytes > 20000 && aligned, error || `first audio ${firstAudio} ms, ${Math.round(bytes / 48)} ms of audio`);
  }
  if (grant.provider === 'deepgram-aura') {
    const ws = new WebSocket(`${grant.url}?model=${grant.model}&encoding=linear16&sample_rate=${grant.sampleRate}`, ['bearer', grant.token]);
    ws.binaryType = 'arraybuffer';
    await open(ws);
    ws.onclose = null;
    let flushed = false;
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') { const m = JSON.parse(e.data); if (m.type === 'Flushed') flushed = true; if (m.type === 'Error') error = JSON.stringify(m); return; }
      bytes += e.data.byteLength; if (firstAudio === null) firstAudio = Math.round(performance.now() - t0);
    };
    ws.send(JSON.stringify({ type: 'Speak', text: 'Archived the Klarna promo. ' }));
    ws.send(JSON.stringify({ type: 'Flush' }));
    await sleep(2500);
    ws.send(JSON.stringify({ type: 'Close' })); ws.close();
    return record(`tts deepgram-aura (${grant.model}): grant opens the socket and speaks`, !error && bytes > 20000 && flushed, error || `first audio ${firstAudio} ms, ${Math.round(bytes / 48)} ms of audio`);
  }
  record(`tts ${grant.provider}`, true, 'browser-only provider, nothing to mint');
}

const keyterms = async () => buildKeyterms(['Parth Nikumbh', 'Farid Murodov']);
const cases = [
  { label: 'auto', request: { sessionId: 'voice:probe', want: ['stt', 'tts'], prefer: { stt: 'auto', tts: 'auto', ttsSpeed: 1.1 } } },
  { label: 'fallback (primaries excluded)', request: { sessionId: 'voice:probe', want: ['stt', 'tts'], prefer: { stt: 'auto', tts: 'auto', ttsVoice: 'aura-2-andromeda-en' }, exclude: { stt: ['deepgram-flux'], tts: ['elevenlabs'] } } },
];
for (const c of cases) {
  const grants = await mintGrants({ request: c.request, env, keyterms });
  console.log(`\n== ${c.label}: stt=${grants.stt?.provider} tts=${grants.tts?.provider} available=${JSON.stringify(grants.available)} notes=${JSON.stringify(grants.notes || [])}`);
  if (grants.stt) await tryStt(grants.stt).catch((e) => record(`stt ${grants.stt.provider}`, false, e.message));
  if (grants.tts) await tryTts(grants.tts).catch((e) => record(`tts ${grants.tts.provider}`, false, e.message));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
