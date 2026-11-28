/*
 * FloMail voice capture worklet (docs/VOICE-V3.md §4).
 *
 * Device-rate Float32 mic audio -> low-pass FIR -> 16 kHz PCM16, posted to the
 * main thread as fixed 80 ms frames (1,280 samples) with an RMS level each.
 *
 * Plain JS on purpose: the same file is loaded by the browser
 * (audioWorklet.addModule('/voice/capture-worklet.js'), see src/lib/voice/capture.ts)
 * and evaluated by scripts/test-voice.mjs, so there is one implementation.
 */
const OUT_RATE = 16000;
const FRAME_SAMPLES = 1280;
const FIR_TAPS = 63;

/*
 * Voice onset for duck-then-commit (docs/VOICE-UX.md L17): RMS of 20 ms windows;
 * while the agent's audio plays, a running floor (what the echo canceller lets
 * through, the room) is learned; two consecutive windows above
 * max(ONSET_ABS_FLOOR, ONSET_K × floor) post {type:'onset'}. Then a refractory
 * stretch of quiet windows before the next one.
 */
const WINDOW_SAMPLES = 320;
const ONSET_ABS_FLOOR = 0.012;
const ONSET_K = 3;
const ONSET_WINDOWS = 2;
const REFRACTORY_WINDOWS = 15;
const FLOOR_INIT = 0.003;

/** Windowed-sinc (Blackman) low-pass at 0.45 x the output rate, unity DC gain. */
function designLowpass(inRate, outRate, taps) {
  const fc = Math.min(0.5, (0.45 * outRate) / inRate);
  const h = new Float32Array(taps);
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const x = n - mid;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const window = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * n) / (taps - 1));
    h[n] = sinc * window;
    sum += h[n];
  }
  for (let n = 0; n < taps; n++) h[n] /= sum;
  return h;
}

/** Streaming rational/fractional decimator: filter at the input rate, pick samples by linear interpolation. */
class Downsampler {
  constructor(inRate, outRate) {
    this.step = inRate / outRate;
    this.passthrough = inRate === outRate;
    this.taps = designLowpass(inRate, outRate, FIR_TAPS);
    this.buf = new Float32Array(0);
    this.pos = FIR_TAPS - 1; // position (in `buf` samples) of the next output sample
  }

  filterAt(i) {
    const h = this.taps;
    const buf = this.buf;
    let acc = 0;
    for (let k = 0; k < h.length; k++) acc += h[k] * buf[i - k];
    return acc;
  }

  process(input) {
    if (this.passthrough) return input;
    const joined = new Float32Array(this.buf.length + input.length);
    joined.set(this.buf, 0);
    joined.set(input, this.buf.length);
    this.buf = joined;
    const out = [];
    for (;;) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      if (i + (frac > 0 ? 1 : 0) >= this.buf.length) break;
      const a = this.filterAt(i);
      out.push(frac > 0 ? a + frac * (this.filterAt(i + 1) - a) : a);
      this.pos += this.step;
    }
    // Keep only the history the next output still needs.
    const keepFrom = Math.max(0, Math.floor(this.pos) - (FIR_TAPS - 1));
    if (keepFrom > 0) {
      this.buf = this.buf.slice(keepFrom);
      this.pos -= keepFrom;
    }
    return Float32Array.from(out);
  }
}

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.down = new Downsampler(sampleRate, OUT_RATE);
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.fill = 0;
    this.sumSquares = 0;
    this.muted = false;
    this.playback = false;
    this.winSum = 0;
    this.winFill = 0;
    this.floor = FLOOR_INIT;
    this.above = 0;
    this.quiet = REFRACTORY_WINDOWS;
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'mute') this.muted = !!event.data.value;
      if (event.data && event.data.type === 'playback') {
        this.playback = !!event.data.value;
        this.above = 0;
      }
    };
  }

  /** One 20 ms window of (post-mute) audio. */
  onWindow(rms) {
    const threshold = Math.max(ONSET_ABS_FLOOR, ONSET_K * this.floor);
    if (rms > threshold) {
      this.above += 1;
      if (this.above === ONSET_WINDOWS && this.playback && this.quiet >= REFRACTORY_WINDOWS) {
        this.port.postMessage({ type: 'onset', rms, floor: this.floor, threshold });
        this.quiet = 0;
      }
      // Steady loud noise must not hold the detector above its threshold for good: creep up.
      this.floor = this.floor * 0.995 + rms * 0.005;
      return;
    }
    this.above = 0;
    this.quiet += 1;
    // The floor: down quickly; up faster while the agent plays (its echo residue is what must not count).
    const up = this.playback ? 0.03 : 0.01;
    this.floor = rms < this.floor ? this.floor * 0.8 + rms * 0.2 : this.floor * (1 - up) + rms * up;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length || !channels[0].length) return true;
    let mono = channels[0];
    if (channels.length > 1) {
      mono = new Float32Array(channels[0].length);
      for (let c = 0; c < channels.length; c++) for (let i = 0; i < mono.length; i++) mono[i] += channels[c][i] / channels.length;
    }
    const samples = this.down.process(mono);
    for (let i = 0; i < samples.length; i++) {
      const v = this.muted ? 0 : Math.max(-1, Math.min(1, samples[i]));
      this.frame[this.fill++] = v < 0 ? v * 32768 : v * 32767;
      this.sumSquares += v * v;
      this.winSum += v * v;
      if (++this.winFill === WINDOW_SAMPLES) {
        this.onWindow(Math.sqrt(this.winSum / WINDOW_SAMPLES));
        this.winSum = 0;
        this.winFill = 0;
      }
      if (this.fill === FRAME_SAMPLES) {
        const pcm = this.frame;
        const rms = Math.sqrt(this.sumSquares / FRAME_SAMPLES);
        this.port.postMessage({ type: 'frame', pcm: pcm.buffer, rms }, [pcm.buffer]);
        this.frame = new Int16Array(FRAME_SAMPLES);
        this.fill = 0;
        this.sumSquares = 0;
      }
    }
    return true;
  }
}

registerProcessor('flomail-capture', CaptureProcessor);
