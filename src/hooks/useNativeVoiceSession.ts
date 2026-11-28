'use client';

import { useEffect } from 'react';
import { keepAwake } from '@/lib/native';

/**
 * Native-shell side effects for a live voice session. Pass `true` while the
 * session is live (listening, hearing, thinking, speaking) and `false` otherwise.
 *
 * On the iOS shell this keeps the screen from auto-locking while a session
 * runs (the microphone itself survives the lock screen thanks to
 * UIBackgroundModes=audio, see docs/runbook/ios.md). On the web it is a no-op.
 *
 * Used by useVoiceSession (src/lib/voice/session.ts).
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
