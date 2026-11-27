import type { SttGrant } from '../contract';
import type { SocketFactory } from '../emitter';
import { DeepgramFluxStt } from './deepgram-flux';
import { ElevenLabsScribeStt } from './elevenlabs-scribe';
import type { SttAdapter } from './types';
import { WebSpeechStt } from './webspeech';

export type { SttAdapter, SttEvents, SttEndOfTurn, SttInterim } from './types';

export function createSttAdapter(grant: SttGrant, createSocket?: SocketFactory): SttAdapter {
  switch (grant.provider) {
    case 'deepgram-flux':
      return new DeepgramFluxStt(createSocket);
    case 'elevenlabs-scribe':
      return new ElevenLabsScribeStt(createSocket);
    default:
      return new WebSpeechStt();
  }
}
