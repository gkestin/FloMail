/** WAV timelines for the fake microphone (Chromium --use-file-for-fake-audio-capture loops the file). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const RATE = 16000;
const BYTES_PER_MS = (RATE * 2) / 1000;

export const FIXTURES = {
  short: { file: 'short16k.pcm', text: 'Archive it.' },
  stop: { file: 'stop16k.pcm', text: 'Stop. Skip this one.' },
  cmd: { file: 'cmd16k.pcm', text: 'Archive it. Then snooze the next one until Monday morning, and read me the message from Parth Nikumbh about Thanksgiving.' },
};

export function loadFixture(name) {
  const pcm = fs.readFileSync(path.join(here, 'fixtures', FIXTURES[name].file));
  return { name, pcm, ms: Math.round(pcm.length / BYTES_PER_MS), text: FIXTURES[name].text };
}

const silence = (ms) => Buffer.alloc(Math.round(ms) * BYTES_PER_MS);

/** Deterministic noise (street-like hiss) at `level` RMS. */
function noisePcm(ms, level, seed = 11) {
  const n = Math.round((ms / 1000) * RATE);
  const out = Buffer.alloc(n * 2);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    const v = ((x / 0x7fffffff) * 2 - 1) * level * Math.sqrt(3);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  return out;
}

function scaled(pcm, gain) {
  if (gain === undefined || gain === 1) return pcm;
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i += 2) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain))), i);
  return out;
}

/**
 * parts: [{ silence: ms } | { say: 'short' | 'stop' | 'cmd', gain?, text? } | { noise: ms, level, text? }]
 * `text` overrides what the mocked recogniser "hears" for that part ('' = nothing intelligible).
 * Returns the WAV path and where each utterance starts (ms into the loop).
 */
export function buildTimeline(parts, outFile) {
  const buffers = [];
  const utterances = [];
  let at = 0;
  for (const part of parts) {
    if (part.silence) {
      buffers.push(silence(part.silence));
      at += part.silence;
    } else if (part.noise) {
      buffers.push(noisePcm(part.noise, part.level ?? 0.03));
      utterances.push({ name: 'noise', text: part.text ?? '', startMs: at, ms: part.noise });
      at += part.noise;
    } else {
      const f = loadFixture(part.say);
      buffers.push(scaled(f.pcm, part.gain));
      utterances.push({ name: f.name, text: part.text ?? f.text, startMs: at, ms: f.ms });
      at += f.ms;
    }
  }
  const data = Buffer.concat(buffers);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(outFile, Buffer.concat([header, data]));
  return { file: outFile, totalMs: at, utterances };
}

/** RMS (0..1) of a PCM16 buffer. */
export function rms(buf) {
  const n = Math.floor(buf.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}
