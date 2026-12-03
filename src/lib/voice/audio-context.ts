/**
 * The ONE AudioContext of a voice session (capture worklet + playback share
 * it, so a single user gesture unlocks both). Browser-only.
 */

let shared: AudioContext | null = null;
/** When primeVoiceAudio last ran (a voice-open tap): a release scheduled before it must not close what that tap just unlocked. */
let primedAt = Number.NEGATIVE_INFINITY;
/** When a voice session last took the context (start / resume): a release decided before that leaves it to the new session. */
let claimedAt = Number.NEGATIVE_INFINITY;

/** A voice session starts using the context (a pending release from an ended one — a quick reopen, React's dev double mount — is void). */
export function claimVoiceAudio(): void {
  claimedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function isIosUserAgent(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Mac') && navigator.maxTouchPoints > 1);
}

/** Where speech is played: the context destination, or (iOS) a MediaStream feeding an <audio> element. */
export interface VoiceOutput {
  node: AudioNode;
  element: HTMLAudioElement | null;
}

const outputs = new WeakMap<AudioContext, VoiceOutput>();

/**
 * iOS treats WebAudio straight to the destination as "ambient" (quiet earpiece
 * while the mic is open). Routed through an <audio> element it is media
 * playback. The element is created once per context so that the tap that
 * opened voice mode can unlock it.
 */
export function getVoiceOutput(ctx: AudioContext, elementRoute: boolean): VoiceOutput {
  const existing = outputs.get(ctx);
  if (existing && (existing.element !== null) === elementRoute) return existing;
  let output: VoiceOutput = { node: ctx.destination, element: null };
  if (elementRoute && typeof ctx.createMediaStreamDestination === 'function') {
    const dest = ctx.createMediaStreamDestination();
    const element = new Audio();
    element.autoplay = true;
    element.setAttribute('playsinline', '');
    element.srcObject = dest.stream;
    output = { node: dest, element };
  }
  outputs.set(ctx, output);
  return output;
}

/** Must run inside a user gesture at least once on iOS; harmless elsewhere. */
export function unlockVoiceOutput(ctx: AudioContext): void {
  const element = outputs.get(ctx)?.element;
  if (element && element.paused) void element.play().catch(() => undefined);
}

/** Paused voice (iOS): the output element stops too — a live element on a suspended graph is not silence on every iPhone. */
export function pauseVoiceOutput(ctx: AudioContext): void {
  const element = outputs.get(ctx)?.element;
  if (element && !element.paused) element.pause();
}

/**
 * Voice mode is over: nothing of its audio may keep running. On iOS the context's output goes
 * through an <audio> element (getVoiceOutput); left playing after the mic closed, that element and
 * the still-running context are heard as a steady ticking once iOS moves the audio route back from
 * play-and-record. So the element is stopped and emptied, and the context closed (the next voice-open
 * tap makes a new one, primeVoiceAudio). `sinceMs`: when the release was decided — a voice-open tap or
 * a session start after that (a quick reopen, React's dev double mount) keeps the context.
 */
export function releaseVoiceAudio(ctx: AudioContext | null, sinceMs: number): void {
  if (!ctx || primedAt > sinceMs || claimedAt > sinceMs) return;
  const output = outputs.get(ctx);
  if (output?.element) {
    try {
      output.element.pause();
      output.element.srcObject = null;
    } catch {
      /* already gone */
    }
  }
  outputs.delete(ctx);
  if (ctx === shared) shared = null;
  if (ctx.state !== 'closed') void ctx.close().catch(() => undefined);
}

export function getVoiceAudioContext(): AudioContext {
  if (!shared || shared.state === 'closed') {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    shared = new Ctor({ latencyHint: 'interactive' });
  }
  return shared;
}

/**
 * Call synchronously inside the click/tap that opens voice mode: iOS only lets
 * an AudioContext start from a user gesture.
 */
export function primeVoiceAudio(): void {
  if (typeof window === 'undefined') return;
  primedAt = performance.now();
  try {
    const ctx = getVoiceAudioContext();
    if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
    getVoiceOutput(ctx, isIosUserAgent());
    unlockVoiceOutput(ctx);
  } catch {
    /* no Web Audio: the engine reports it when the session starts */
  }
}

/** Resumes the context; false when the browser still wants a user gesture. */
export async function resumeAudio(ctx: AudioContext, timeoutMs = 400): Promise<boolean> {
  if (ctx.state === 'running') return true;
  await Promise.race([ctx.resume().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
  return (ctx.state as AudioContextState) === 'running';
}
