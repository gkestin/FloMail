'use client';

/**
 * Focus follows the sound on the v2 screen (docs/VOICE-UX-V2.md P5, §4.2, §10.8–10.10): who is
 * talking (the live signal, from the engine state, what is playing and the reader), whether the
 * document steps back (the dim timeline), and when the phone's lane opens and folds. The audio
 * clock drives it through the reveal store; React state changes only when the outcome does.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { DimTimeline, liveSignal, type LiveSignal } from '@/lib/voice/live-signal';
import type { RevealStore } from '@/lib/voice/store';
import type { VoiceState } from '@/lib/voice/turn-manager';
import type { LaneItem } from '@/lib/agent/lane';

/** An intro summary folds this long after it was heard (§10.8). */
export const SUMMARY_FOLD_MS = 1500;

export interface LiveSources {
  reveals: RevealStore;
  state: VoiceState;
  /** The user's live words count (admitted, not an exact command). */
  userWords: boolean;
  /** Caption keys of the lane's AI lines and receipt words. */
  laneKeys: string[];
  /** Caption keys of read audio on screen (a short email's intro read, a draft read back). */
  docKeys: string[];
  /** The reader is reading (reading view or an intro read). */
  readerPlaying: boolean;
}

export function useLiveDim(src: LiveSources): { dim: boolean; signal: LiveSignal; lift: () => void } {
  const timeline = useRef(new DimTimeline());
  const [dim, setDim] = useState(false);
  const [signal, setSignal] = useState<LiveSignal>('none');
  const srcRef = useRef(src);
  srcRef.current = src;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const check = useCallback(() => {
    const now = Date.now();
    const s = srcRef.current;
    const speaking = (k: string): boolean => s.reveals.get(k)?.status === 'speaking';
    const sig = liveSignal({ state: s.state, userWords: s.userWords, laneSpeaking: s.laneKeys.some(speaking), documentSpeaking: s.readerPlaying || s.docKeys.some(speaking) });
    const t = timeline.current;
    t.update(sig, now);
    setSignal(sig);
    setDim(t.dimmed(now));
    if (timer.current) clearTimeout(timer.current);
    const at = t.deadline();
    timer.current = at === null ? null : setTimeout(check, Math.max(0, at - now) + 5);
  }, []);
  useEffect(() => src.reveals.subscribe(check), [src.reveals, check]);
  useEffect(check, [check, src.state, src.userWords, src.readerPlaying, src.laneKeys, src.docKeys]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const lift = useCallback(() => {
    timeline.current.lift(Date.now());
    setDim(false);
  }, []);
  return { dim, signal, lift };
}

/**
 * The phone's lane (§4.2, §10.8): opens when anyone starts talking, when an email's summary
 * starts, or on a tap; folds when reading starts, when the document is tapped or scrolled, 1.5 s
 * after an intro summary was heard, and when the email in focus changes (an answer to your
 * question stays open until you act). Desktop: always open.
 */
export function useLaneOpen(opts: { desktop: boolean; signal: LiveSignal; lane: LaneItem[]; reveals: RevealStore; readerPlaying: boolean; displayed: string | null; quietAI?: boolean }): [boolean, (open: boolean) => void] {
  const { desktop, signal, lane, reveals, readerPlaying, displayed, quietAI } = opts;
  const [open, setOpen] = useState(false);
  const signalRef = useRef(signal);
  signalRef.current = signal;
  // `quietAI`: a document the user must see whole (a draft ready or being sent) — the AI's line plays on the
  // folded lane's one line (tinted there); only the user's own words open it.
  useEffect(() => {
    if (signal === 'user' || (signal === 'assistant' && !quietAI)) setOpen(true);
  }, [signal, quietAI]);
  useEffect(() => {
    if (readerPlaying) setOpen(false);
  }, [readerPlaying]);
  // A document read aloud takes over (a read resumed after "Back to the email —", a draft read back): the lane folds.
  useEffect(() => {
    if (signal === 'document') setOpen(false);
  }, [signal]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    setOpen(false);
  }, [displayed]);
  // An intro summary folds 1.5 s after it was heard, if nothing else is said meanwhile.
  const last = [...lane].reverse().find((x) => x.kind === 'assistant');
  const summaryKey = last?.kind === 'assistant' && last.role === 'summary' ? last.key : null;
  useEffect(() => {
    if (!summaryKey) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let was = reveals.get(summaryKey)?.status;
    const watch = (): void => {
      const now = reveals.get(summaryKey)?.status;
      if (now === was) return;
      was = now;
      if (now === 'done' && !timer)
        timer = setTimeout(() => {
          if (signalRef.current !== 'user' && signalRef.current !== 'assistant') setOpen(false);
        }, SUMMARY_FOLD_MS);
    };
    const off = reveals.subscribe(watch);
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [summaryKey, reveals]);
  return [desktop || open, setOpen];
}
