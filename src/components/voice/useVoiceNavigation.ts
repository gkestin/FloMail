'use client';

/**
 * Navigation glue shared by VoiceMode and the dev harness: the brain's
 * `navigate` events drive the app's own handlers, and a thread that arrives on
 * screen is reported to the brain (`focus_changed`) only when the user opened
 * it by hand. Going back to the inbox never ends the voice session — the
 * session simply has no thread.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NavigateTarget } from '@/lib/agent-client';
import { ANY_THREAD, NO_THREAD, NavMarkers } from '@/lib/voice/nav-markers';

export interface VoiceNavigationTargets {
  /** Thread on screen right now (undefined = the inbox). */
  threadId: string | undefined;
  onNextEmail?: () => void;
  onPreviousEmail?: () => void;
  /** Shows the inbox INSIDE voice mode (no thread); must not leave voice mode. */
  onGoToInbox?: () => void;
  onNavigateToThread?: (threadId: string) => void;
}

export interface VoiceNavigation {
  /** `onNavigate` of useAgentTurn. */
  onNavigate: (target: NavigateTarget) => void;
  /** The thread on screen changed. True = by hand: tell the brain. False = the brain asked for it. */
  arrivedByHand: (threadId: string | undefined) => boolean;
  /** The turn in flight ended: navigation it asked for that never happened is forgotten. */
  turnEnded: () => void;
}

export function useVoiceNavigation(getTargets: () => VoiceNavigationTargets): VoiceNavigation {
  const targetsRef = useRef(getTargets);
  useEffect(() => {
    targetsRef.current = getTargets;
  });
  const [marks] = useState(() => new NavMarkers());

  const onNavigate = useCallback((target: NavigateTarget) => {
    const t = targetsRef.current();
    if (target.kind === 'next' || target.kind === 'previous') {
      // Relative navigation: the list decides which thread; the next turn's `focus` tells the brain.
      marks.mark(ANY_THREAD);
      if (target.kind === 'next') t.onNextEmail?.();
      else t.onPreviousEmail?.();
    } else if (target.kind === 'inbox') {
      marks.mark(NO_THREAD);
      t.onGoToInbox?.();
    } else if (target.kind === 'thread') {
      marks.mark(target.threadId);
      if (t.onNavigateToThread) t.onNavigateToThread(target.threadId);
      else if (t.threadId !== target.threadId) t.onNextEmail?.();
    }
  }, [marks]);

  const arrivedByHand = useCallback((threadId: string | undefined) => !marks.consume(threadId ?? NO_THREAD, Date.now()), [marks]);
  const turnEnded = useCallback(() => marks.turnEnded(Date.now()), [marks]);

  return useMemo(() => ({ onNavigate, arrivedByHand, turnEnded }), [onNavigate, arrivedByHand, turnEnded]);
}
