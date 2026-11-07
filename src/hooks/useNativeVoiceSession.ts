'use client';

import { useEffect } from 'react';
import { keepAwake } from '@/lib/native';

/**
 * Native-shell side effects for a live voice session. Pass `true` while the
 * ElevenLabs conversation is connected and `false` otherwise.
 *
 * On the iOS shell this keeps the screen from auto-locking while a session
 * runs (the microphone itself survives the lock screen thanks to
 * UIBackgroundModes=audio, see docs/runbook/ios.md). On the web it is a no-op.
 *
 * Usage (VoiceModeInterface / VoiceModeInterfaceV2):
 *   useNativeVoiceSession(conversation.status === 'connected');
 */
export function useNativeVoiceSession(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    void keepAwake(true);
    return () => {
      void keepAwake(false);
    };
  }, [active]);
}
