/** PCM helpers shared by capture, the STT/TTS adapters and playback. Pure (Node + browser). */

const B64_CHUNK = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + B64_CHUNK));
  }
  return btoa(binary);
}

/** Little-endian PCM16 → base64 (ElevenLabs Scribe `audio_base_64`). */
export function int16ToBase64(pcm: Int16Array): string {
  return bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
}

/** base64 PCM16 (ElevenLabs TTS `audio`) → Int16Array. A trailing odd byte is dropped. */
export function base64ToInt16(b64: string): Int16Array {
  const binary = atob(b64);
  const samples = binary.length >> 1;
  const out = new Int16Array(samples);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples * 2; i++) view.setUint8(i, binary.charCodeAt(i));
  return out;
}

/** Raw PCM16 bytes (Deepgram Aura binary frames) → Int16Array; copies so odd offsets are safe. */
export function bytesToInt16(data: ArrayBuffer, carry?: Uint8Array): { pcm: Int16Array; carry: Uint8Array | undefined } {
  let bytes = new Uint8Array(data);
  if (carry && carry.length) {
    const joined = new Uint8Array(carry.length + bytes.length);
    joined.set(carry, 0);
    joined.set(bytes, carry.length);
    bytes = joined;
  }
  const samples = bytes.length >> 1;
  const pcm = new Int16Array(samples);
  new Uint8Array(pcm.buffer).set(bytes.subarray(0, samples * 2));
  return { pcm, carry: bytes.length % 2 ? bytes.slice(samples * 2) : undefined };
}

export function int16ToFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
  return out;
}

export function pcmDurationMs(samples: number, sampleRate: number): number {
  return (samples / sampleRate) * 1000;
}

/** Root-mean-square level of a PCM16 frame, 0..1. */
export function rmsLevel(pcm: Int16Array): number {
  if (!pcm.length) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / pcm.length);
}
