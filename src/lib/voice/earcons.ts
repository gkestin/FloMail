/**
 * Earcons for voice mode (Web Audio oscillators, no assets): connect, tool
 * start, draft ready, send, error, disconnect, plus a soft "heard you" tick.
 * Moved here from src/lib/voice-agent.ts; that file re-exports the class.
 */

export class VoiceSoundEffects {
  private audioContext: AudioContext | null = null;
  private processingLoop: { osc1: OscillatorNode; osc2: OscillatorNode; gain: GainNode } | null = null;
  private processingLoopTimer: number | null = null;

  /** `shared`: play on the voice session's AudioContext (one gesture unlocks everything on iOS). */
  constructor(private readonly shared?: () => AudioContext) {}

  private getContext(): AudioContext {
    if (this.shared) {
      const ctx = this.shared();
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      return ctx;
    }
    if (!this.audioContext || this.audioContext.state === 'closed') {
      this.audioContext = new AudioContext();
    }
    if (this.audioContext.state === 'suspended') {
      this.audioContext.resume();
    }
    return this.audioContext;
  }

  /** Subtle connection established sound */
  playConnect() {
    try {
      const ctx = this.getContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(523, ctx.currentTime); // C5
      osc.frequency.setValueAtTime(659, ctx.currentTime + 0.08); // E5
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.2);
    } catch {}
  }

  /** Barely-there tick when an utterance is accepted (voice-first: "I heard you" without looking). */
  playHeard() {
    try {
      const ctx = this.getContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      gain.gain.setValueAtTime(0.03, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.07);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.08);
    } catch {}
  }

  /** Soft processing/thinking sound */
  playToolStart() {
    try {
      const ctx = this.getContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(440, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(660, ctx.currentTime + 0.15);
      gain.gain.setValueAtTime(0.05, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.2);
    } catch {}
  }

  /** Gentle chime for draft ready */
  playDraftReady() {
    try {
      const ctx = this.getContext();
      const notes = [523, 659, 784]; // C5, E5, G5 chord
      notes.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.frequency.setValueAtTime(freq, ctx.currentTime);
        gain.gain.setValueAtTime(0.04, ctx.currentTime + i * 0.05);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4 + i * 0.05);
        osc.start(ctx.currentTime + i * 0.05);
        osc.stop(ctx.currentTime + 0.5);
      });
    } catch {}
  }

  /** Whoosh sound for send/archive */
  playSend() {
    try {
      const ctx = this.getContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(300, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1200, ctx.currentTime + 0.15);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.2);
    } catch {}
  }

  /** Disconnect/end call sound */
  playDisconnect() {
    try {
      const ctx = this.getContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(440, ctx.currentTime);
      osc.frequency.setValueAtTime(330, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.25);
    } catch {}
  }

  /** Error alert sound */
  playError() {
    try {
      const ctx = this.getContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(220, ctx.currentTime);
      osc.frequency.setValueAtTime(185, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.04, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.25);
    } catch {}
  }

  /** Start a gentle ambient chime loop for ongoing operations (search, browse, etc.)
   *  Plays soft, musical arpeggiated notes like wind chimes — warm and friendly */
  startProcessingLoop() {
    this.stopProcessingLoop(); // Clean up any existing loop
    try {
      const ctx = this.getContext();

      // Master gain for the whole loop
      const gain = ctx.createGain();
      gain.connect(ctx.destination);
      gain.gain.setValueAtTime(0, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.04, ctx.currentTime + 0.5); // Gentle fade in

      // Warm pentatonic notes (C major pentatonic, octave 5-6 range — bright but soft)
      const notes = [523, 587, 659, 784, 880, 1047, 784, 659]; // C5 D5 E5 G5 A5 C6 G5 E5
      let noteIndex = 0;
      const timeOffset = 0.3; // Initial delay

      // Schedule a sequence of soft chime notes
      const scheduleChime = () => {
        if (!this.processingLoop) return;
        try {
          const osc = ctx.createOscillator();
          const noteGain = ctx.createGain();

          osc.type = 'triangle'; // Warmer than sine
          osc.connect(noteGain);
          noteGain.connect(gain);

          const freq = notes[noteIndex % notes.length];
          // Slight random detuning for organic feel
          osc.frequency.setValueAtTime(freq + (Math.random() - 0.5) * 4, ctx.currentTime);

          // Soft attack, gentle decay (like a wind chime)
          noteGain.gain.setValueAtTime(0, ctx.currentTime);
          noteGain.gain.linearRampToValueAtTime(0.6, ctx.currentTime + 0.04);
          noteGain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.8);

          osc.start(ctx.currentTime);
          osc.stop(ctx.currentTime + 0.85);

          noteIndex++;
          // Vary timing: 400-700ms between notes for natural rhythm
          const nextDelay = 400 + Math.random() * 300;
          this.processingLoopTimer = window.setTimeout(scheduleChime, nextDelay);
        } catch {}
      };

      // Use a dummy oscillator pair to satisfy the type (they produce no sound)
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      osc1.connect(gain);
      osc2.connect(gain);
      osc1.type = 'triangle';
      osc2.type = 'triangle';
      osc1.frequency.setValueAtTime(0, ctx.currentTime);
      osc2.frequency.setValueAtTime(0, ctx.currentTime);
      const silentGain = ctx.createGain();
      silentGain.gain.setValueAtTime(0, ctx.currentTime);
      osc1.disconnect();
      osc2.disconnect();
      osc1.connect(silentGain);
      osc2.connect(silentGain);
      silentGain.connect(ctx.destination);
      osc1.start(ctx.currentTime);
      osc2.start(ctx.currentTime);

      this.processingLoop = { osc1, osc2, gain };
      // Start the chime sequence after a brief initial delay
      this.processingLoopTimer = window.setTimeout(scheduleChime, timeOffset * 1000);
    } catch {}
  }

  /** Stop the processing loop with a gentle fade-out */
  stopProcessingLoop() {
    if (this.processingLoopTimer) {
      clearTimeout(this.processingLoopTimer);
      this.processingLoopTimer = null;
    }
    if (!this.processingLoop) return;
    try {
      const ctx = this.getContext();
      const { osc1, osc2, gain } = this.processingLoop;
      gain.gain.linearRampToValueAtTime(0.001, ctx.currentTime + 0.3);
      osc1.stop(ctx.currentTime + 0.35);
      osc2.stop(ctx.currentTime + 0.35);
    } catch {}
    this.processingLoop = null;
  }

  dispose() {
    this.stopProcessingLoop();
    if (this.processingLoopTimer) {
      clearTimeout(this.processingLoopTimer);
      this.processingLoopTimer = null;
    }
    if (this.audioContext && this.audioContext.state !== 'closed') {
      this.audioContext.close().catch(() => {});
    }
    this.audioContext = null;
  }
}
