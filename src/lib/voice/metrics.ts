/** Client-side timings of one voice turn (docs/VOICE-V3.md §3.13). Pure; `now` is passed in. */
import type { ClientTurnMetrics, ServerTurnMetrics, SttProviderId, TtsProviderId } from './contract';

export interface TurnStart {
  turnId: string;
  sttProvider: SttProviderId;
  ttsProvider: TtsProviderId;
  /** End-of-turn decision (or the moment a typed turn / session event was submitted). */
  endOfTurnAt: number;
  /** First interim text of the utterance. */
  speechStartAt?: number;
  /** Last time the interim text changed before the end-of-turn decision. */
  lastSpeechAt?: number;
}

export class TurnMetricsRecorder {
  private metrics: ClientTurnMetrics | null = null;
  private endOfTurnAt = 0;

  begin(start: TurnStart): void {
    this.endOfTurnAt = start.endOfTurnAt;
    this.metrics = { turnId: start.turnId, sttProvider: start.sttProvider, ttsProvider: start.ttsProvider };
    if (start.speechStartAt !== undefined) this.metrics.utteranceMs = Math.max(0, Math.round(start.endOfTurnAt - start.speechStartAt));
    if (start.lastSpeechAt !== undefined) this.metrics.endpointMs = Math.max(0, Math.round(start.endOfTurnAt - start.lastSpeechAt));
  }

  get current(): ClientTurnMetrics | null {
    return this.metrics;
  }

  requestSent(now: number): void {
    this.once('requestMs', now);
  }

  firstEvent(now: number): void {
    this.once('firstEventMs', now);
  }

  firstText(now: number): void {
    this.once('firstTextMs', now);
  }

  firstAudio(now: number): void {
    this.once('firstAudioMs', now);
  }

  setSttProvider(provider: SttProviderId): void {
    if (this.metrics) this.metrics.sttProvider = provider;
  }

  setTtsProvider(provider: TtsProviderId): void {
    if (this.metrics) this.metrics.ttsProvider = provider;
  }

  markInterrupted(): void {
    if (this.metrics) this.metrics.interrupted = true;
  }

  markReflex(reflex: boolean): void {
    if (this.metrics && reflex) this.metrics.reflex = true;
  }

  private once(field: 'requestMs' | 'firstEventMs' | 'firstTextMs' | 'firstAudioMs', now: number): void {
    if (!this.metrics || this.metrics[field] !== undefined) return;
    this.metrics[field] = Math.max(0, Math.round(now - this.endOfTurnAt));
  }
}

const ms = (value: number | undefined): string => (value === undefined ? '–' : `${value} ms`);

/** "heard→sent 40 ms · first event 310 ms · first audio 620 ms · deepgram-flux / elevenlabs" */
export function formatTimings(client: ClientTurnMetrics, server?: ServerTurnMetrics | null): string {
  const parts = [`heard→sent ${ms(client.requestMs)}`, `first event ${ms(client.firstEventMs)}`, `first audio ${ms(client.firstAudioMs)}`];
  if (server?.firstTokenMs !== undefined) parts.push(`model ${ms(server.firstTokenMs)}`);
  if (server?.path === 'reflex') parts.push('instant');
  parts.push(`${client.sttProvider} / ${client.ttsProvider}`);
  return parts.join(' · ');
}
