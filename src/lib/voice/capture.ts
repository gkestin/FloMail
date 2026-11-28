/**
 * Microphone capture for the voice engine: getUserMedia (echo cancellation on)
 * → AudioWorklet (public/voice/capture-worklet.js) → 16 kHz PCM16 frames of
 * 80 ms + an RMS level per frame. Browser-only; the DSP lives in the worklet.
 */
import { CAPTURE_FRAME_MS, CAPTURE_SAMPLE_RATE } from './contract';
import { Emitter } from './emitter';

export const CAPTURE_WORKLET_URL = '/voice/capture-worklet.js';
const PROCESSOR_NAME = 'flomail-capture';
const REBUILD_DEBOUNCE_MS = 400;

export const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
};

export interface CaptureFrame {
  /** 1,280 samples of 16 kHz PCM16 (80 ms). */
  pcm: Int16Array;
  /** RMS level of the frame, 0..1. */
  rms: number;
}

export type CaptureErrorKind = 'denied' | 'no_device' | 'failed';

interface CaptureEvents {
  frame: CaptureFrame;
  level: number;
  error: { kind: CaptureErrorKind; message: string };
  /** The AudioContext stopped running (iOS re-suspends on interruptions) or came back. */
  running: boolean;
  /** Voice energy rose above the floor while the agent plays (duck-then-commit, VOICE-UX L17). */
  onset: { rms: number; floor: number };
}

function classify(e: unknown): CaptureErrorKind {
  const name = e instanceof Error ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'no_device';
  return 'failed';
}

const loadedContexts = new WeakSet<AudioContext>();

/**
 * Every microphone track this module has opened and not yet stopped. One
 * invariant, checked by the engine on pause and end: after `stop()` this is 0 —
 * the browser's recording indicator must never outlive the session.
 */
const openTracks = new Set<MediaStreamTrack>();

export function liveMicTracks(): number {
  for (const track of openTracks) if (track.readyState === 'ended') openTracks.delete(track);
  return openTracks.size;
}

/** Last resort when the invariant is broken: stop whatever is still open. Returns how many there were. */
export function stopAllMicTracks(): number {
  const count = liveMicTracks();
  for (const track of openTracks) track.stop();
  openTracks.clear();
  return count;
}

export class MicCapture {
  private readonly events = new Emitter<CaptureEvents>();
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private started = false;
  private muted = false;
  private playback = false;
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private rebuilding = false;
  /** Bumped by every stop(): a getUserMedia that resolves afterwards belongs to nobody. */
  private epoch = 0;

  constructor(
    private readonly ctx: AudioContext,
    private readonly workletUrl: string = CAPTURE_WORKLET_URL,
  ) {}

  get active(): boolean {
    return this.started;
  }

  onFrame(fn: (frame: CaptureFrame) => void): () => void {
    return this.events.on('frame', fn);
  }

  onLevel(fn: (level: number) => void): () => void {
    return this.events.on('level', fn);
  }

  onError(fn: (e: { kind: CaptureErrorKind; message: string }) => void): () => void {
    return this.events.on('error', fn);
  }

  onRunning(fn: (running: boolean) => void): () => void {
    return this.events.on('running', fn);
  }

  onOnset(fn: (onset: { rms: number; floor: number }) => void): () => void {
    return this.events.on('onset', fn);
  }

  /** The agent's audio is playing: the worklet learns the floor and may report an onset. */
  setPlayback(on: boolean): void {
    this.playback = on;
    this.node?.port.postMessage({ type: 'playback', value: on });
  }

  /** Call from a user gesture when possible: resumes the context and opens the mic. */
  async start(): Promise<void> {
    if (this.started) return;
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('This browser has no microphone access.'), { kind: 'no_device' as const });
    const epoch = this.epoch;
    if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => undefined);
    if (!loadedContexts.has(this.ctx)) {
      await this.ctx.audioWorklet.addModule(this.workletUrl);
      loadedContexts.add(this.ctx);
    }
    let opened = false;
    try {
      opened = await this.openStream(epoch);
    } catch (e) {
      throw Object.assign(new Error(e instanceof Error ? e.message : String(e)), { kind: classify(e) });
    }
    if (!opened) return; // stopped while the permission prompt was up
    this.started = true;
    navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChange);
    this.ctx.addEventListener('statechange', this.onContextState);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  stop(): void {
    this.started = false;
    this.epoch += 1;
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = null;
    navigator.mediaDevices?.removeEventListener('devicechange', this.onDeviceChange);
    this.ctx.removeEventListener('statechange', this.onContextState);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.closeStream();
    this.events.emit('level', 0);
  }

  /** Muted frames are still delivered (as silence) so STT sockets stay alive. */
  mute(on: boolean): void {
    this.muted = on;
    this.node?.port.postMessage({ type: 'mute', value: on });
  }

  /** Opens the mic. False = `stop()` ran while the browser was opening it: the new stream was closed again. */
  private async openStream(epoch: number): Promise<boolean> {
    const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    stream.getAudioTracks().forEach((track) => openTracks.add(track));
    if (epoch !== this.epoch) {
      // Nobody owns this stream any more — without this the mic stays hot with no session.
      stream.getTracks().forEach((track) => {
        track.stop();
        openTracks.delete(track);
      });
      return false;
    }
    const node = new AudioWorkletNode(this.ctx, PROCESSOR_NAME, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = (event: MessageEvent<{ type: string; pcm: ArrayBuffer; rms: number; floor?: number }>) => {
      if (event.data?.type === 'onset') {
        this.events.emit('onset', { rms: event.data.rms, floor: event.data.floor ?? 0 });
        return;
      }
      if (event.data?.type !== 'frame') return;
      const frame: CaptureFrame = { pcm: new Int16Array(event.data.pcm), rms: event.data.rms };
      this.events.emit('frame', frame);
      this.events.emit('level', frame.rms);
    };
    node.port.postMessage({ type: 'mute', value: this.muted });
    node.port.postMessage({ type: 'playback', value: this.playback });
    const source = this.ctx.createMediaStreamSource(stream);
    // A silent path to the destination keeps the worklet pulled on every browser.
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    source.connect(node);
    node.connect(sink);
    sink.connect(this.ctx.destination);
    stream.getAudioTracks().forEach((track) => track.addEventListener('ended', this.onTrackEnded));
    this.stream = stream;
    this.source = source;
    this.node = node;
    this.sink = sink;
    return true;
  }

  private closeStream(): void {
    this.stream?.getTracks().forEach((track) => {
      track.removeEventListener('ended', this.onTrackEnded);
      track.stop();
      openTracks.delete(track);
    });
    if (this.node) this.node.port.onmessage = null;
    try {
      this.source?.disconnect();
      this.node?.disconnect();
      this.sink?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.stream = null;
    this.source = null;
    this.node = null;
    this.sink = null;
  }

  /** Device unplugged / default input changed / track died: reopen the mic on the same context. */
  private scheduleRebuild(): void {
    if (!this.started || this.rebuildTimer) return;
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = null;
      void this.rebuild();
    }, REBUILD_DEBOUNCE_MS);
  }

  private async rebuild(): Promise<void> {
    if (!this.started || this.rebuilding) return;
    this.rebuilding = true;
    const epoch = this.epoch;
    try {
      this.closeStream();
      await this.openStream(epoch);
    } catch (e) {
      // A capture that was stopped meanwhile has nobody to tell.
      if (epoch === this.epoch) this.events.emit('error', { kind: classify(e), message: e instanceof Error ? e.message : String(e) });
    } finally {
      this.rebuilding = false;
    }
  }

  private readonly onTrackEnded = (): void => this.scheduleRebuild();

  private readonly onDeviceChange = (): void => {
    const track = this.stream?.getAudioTracks()[0];
    // Only rebuild when our track is gone; a new device appearing must not interrupt a live capture.
    if (!track || track.readyState !== 'live') this.scheduleRebuild();
  };

  private readonly onContextState = (): void => {
    if (!this.started) return;
    if (this.ctx.state === 'running') {
      this.events.emit('running', true);
      return;
    }
    if (this.ctx.state === 'closed') return;
    // 'suspended' / 'interrupted' (iOS phone call, Siri, tab switch): try to come back.
    this.ctx.resume().then(
      () => this.events.emit('running', this.ctx.state === 'running'),
      () => this.events.emit('running', false),
    );
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'visible' && this.started && this.ctx.state !== 'running') this.onContextState();
  };
}

/** Frames per second delivered by the worklet (for timers that expect a steady stream). */
export const CAPTURE_FRAMES_PER_SECOND = 1000 / CAPTURE_FRAME_MS;
export const CAPTURE_FRAME_SAMPLES = (CAPTURE_SAMPLE_RATE * CAPTURE_FRAME_MS) / 1000;
