/**
 * The ONE AudioContext of a voice session (capture worklet + playback share
 * it, so a single user gesture unlocks both). Browser-only.
 */

let shared: AudioContext | null = null;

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
  try {
    const ctx = getVoiceAudioContext();
    if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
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
