import type { TtsGrant } from '../contract';
import type { SocketFactory } from '../emitter';
import { DeepgramAuraTts } from './deepgram-aura';
import { ElevenLabsTts } from './elevenlabs-ws';
import type { TtsAdapter } from './types';
import { WebSpeechTts } from './webspeech';

export type { TtsAdapter, TtsAlignment, TtsAudio, TtsClock, TtsEvents, TtsMark } from './types';

export function createTtsAdapter(grant: TtsGrant, createSocket?: SocketFactory): TtsAdapter {
  switch (grant.provider) {
    case 'elevenlabs':
      return new ElevenLabsTts(createSocket);
    case 'deepgram-aura':
      return new DeepgramAuraTts(createSocket);
    default:
      return new WebSpeechTts();
  }
}
