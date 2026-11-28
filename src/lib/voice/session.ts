'use client';

/**
 * useVoiceSession — the React face of the voice engine (docs/VOICE-V3.md §4).
 * Creates one VoiceEngine per mount, bridges it to the shared reducer
 * (useAgentTurn's dispatch/update), exposes the session state through
 * useSyncExternalStore and keeps the iOS shell awake. Earcons are the engine's
 * (scheduled in its playback graph, VOICE-UX §8.2).
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useNativeVoiceSession } from '@/hooks/useNativeVoiceSession';
import type { UIEvent } from '@/lib/agent/types';
import type { CardAction } from './contract';
import { isNative } from '@/lib/native';
import { VoiceEngine, type ReducerBridge, type SpeechBoundary, type TurnContext, type UndoSendResult, type VoiceTransport, type VoiceView } from './engine';
import type { VoicePrefs } from './providers';
import type { Reveal } from './speech-queue';
import type { RevealStore } from './store';
import type { TraceFn } from './trace';

export interface UseVoiceSessionOptions {
  /** false = do nothing (no user yet). */
  enabled: boolean;
  sessionId: string;
  transport: VoiceTransport;
  /** The shared reducer: `dispatch` and `update` from useAgentTurn. */
  reducer: ReducerBridge;
  /** Focus, draft, model and time zone sent with every turn. */
  getContext: () => TurnContext;
  prefs: VoicePrefs;
  /** Start listening as soon as the hook mounts (default true). */
  autoStart?: boolean;
  /** Earcons (default on). */
  sounds?: boolean;
  /** After the reducer applied an event of the live turn. */
  onEvent?: (event: UIEvent) => void;
  /** The user started speaking. */
  onUserSpeech?: () => void;
  /** Calls a send inside its undo window off; hand the server's answer to `apply`. */
  undoSend?: (apply: (result: UndoSendResult) => void) => Promise<unknown>;
  /** Pause after this long in a hidden tab (default 60 s on the web, never in the native shell). */
  hiddenPauseMs?: number;
  /** A final utterance the screen handles itself (the reader's control words); true = consumed. */
  localCommand?: (text: string) => boolean;
  /** "Never mind": the screen drops what it showed for the request. */
  onDismiss?: () => void;
  trace?: TraceFn;
  audio?: { elementRoute?: boolean };
}

/** A voice session forgotten in a background tab closes its mic and sockets after this long without conversation. */
export const HIDDEN_PAUSE_MS = 60_000;

export interface VoiceSessionApi extends VoiceView {
  reveals: RevealStore;
  start: () => void;
  pause: () => void;
  resume: () => void;
  end: () => void;
  /** Big mic button. */
  tap: () => void;
  sendText: (text: string) => void;
  /** The user is typing: stop talking. */
  typing: () => void;
  /** The user opened another thread by hand. */
  focusChanged: () => void;
  /** A card button / key as a `card_action` turn (after interrupt-and-drain). */
  cardAction: (action: CardAction) => void;
  /** The automatic retry of a failed card action: sent only while nothing is going on (false = not now). */
  retryAction: (action: CardAction) => boolean;
  /** Mic only; speech goes on. */
  setMuted: (on: boolean) => void;
  /** Mic level (0..1) per 80 ms frame. */
  onLevel: (fn: (level: number) => void) => () => void;
  /** Dev harness: audio positions right now. */
  debug: () => ReturnType<VoiceEngine['debug']> | null;
  /** Speech boundaries as they are heard (card swaps, T1 bars). */
  onBoundary: (fn: (boundary: SpeechBoundary) => void) => () => void;
  /** The engine itself (the new voice screen drives reading / card actions through it). */
  engine: VoiceEngine | null;
}

const IDLE_VIEW: VoiceView = { state: 'idle', error: null, needsGesture: false, muted: false, stt: null, tts: null, timings: null };

export function useVoiceSession(opts: UseVoiceSessionOptions): VoiceSessionApi {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const engineRef = useRef<VoiceEngine | null>(null);

  // One engine per mount; everything it needs is read through refs so it never goes stale.
  const engine = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return new VoiceEngine({
      sessionId: opts.sessionId,
      transport: {
        fetchGrants: (request, attempt) => optsRef.current.transport.fetchGrants(request, attempt),
        streamTurn: (request, signal, onActivity) => optsRef.current.transport.streamTurn(request, signal, onActivity),
      },
      reducer: {
        dispatch: (event) => optsRef.current.reducer.dispatch(event),
        update: (fn) => optsRef.current.reducer.update(fn),
      },
      context: () => optsRef.current.getContext(),
      prefs: () => optsRef.current.prefs,
      // No per-turn sounds (VOICE-UX L19): outcome earcons come with the server's `speak` events.
      onEvent: (event) => optsRef.current.onEvent?.(event),
      earcons: () => optsRef.current.sounds !== false,
      localCommand: (text) => optsRef.current.localCommand?.(text) ?? false,
      onDismiss: () => optsRef.current.onDismiss?.(),
      onUserSpeech: () => optsRef.current.onUserSpeech?.(),
      // Only when the screen can undo a send (decided at mount): without it "Stop" / "No" stay ordinary utterances.
      undoSend: opts.undoSend ? (apply) => optsRef.current.undoSend?.(apply) ?? Promise.resolve() : undefined,
      // The native shell keeps a session alive in the background on purpose (screen off, pocket).
      hiddenPauseMs: opts.hiddenPauseMs ?? (isNative() ? 0 : HIDDEN_PAUSE_MS),
      trace: opts.trace,
      audio: opts.audio,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts.sessionId]);
  engineRef.current = engine;

  const subscribe = useCallback((fn: () => void) => (engine ? engine.view.subscribe(fn) : () => undefined), [engine]);
  const view = useSyncExternalStore(subscribe, () => (engine ? engine.view.get() : IDLE_VIEW), () => IDLE_VIEW);

  useEffect(() => {
    if (!engine) return;
    return () => engine.end();
  }, [engine]);

  useEffect(() => {
    if (engine && opts.enabled && opts.autoStart !== false) void engine.start();
  }, [engine, opts.enabled, opts.autoStart]);

  // Settings changed mid-session: reconnect only the layer that changed.
  const prefs = opts.prefs;
  const sttKey = prefs.stt;
  const ttsKey = [prefs.tts, prefs.elevenLabsVoice, prefs.deepgramVoice, prefs.speed].join('|');
  const prefsSeen = useRef({ sttKey, ttsKey, voiceInterrupt: prefs.voiceInterrupt });
  useEffect(() => {
    const seen = prefsSeen.current;
    const changed = { stt: seen.sttKey !== sttKey, tts: seen.ttsKey !== ttsKey };
    if (!changed.stt && !changed.tts && seen.voiceInterrupt === prefs.voiceInterrupt) return;
    prefsSeen.current = { sttKey, ttsKey, voiceInterrupt: prefs.voiceInterrupt };
    engine?.prefsChanged(changed);
  }, [engine, sttKey, ttsKey, prefs.voiceInterrupt]);

  // iOS shell: keep the screen awake while a session is live.
  useNativeVoiceSession(view.state !== 'idle' && view.state !== 'paused' && view.state !== 'error');

  return useMemo<VoiceSessionApi>(() => {
    const e = (): VoiceEngine | null => engineRef.current;
    return {
      ...view,
      reveals: (engine?.reveals ?? EMPTY_REVEALS) as RevealStore,
      start: () => void e()?.start(),
      pause: () => e()?.pause(),
      resume: () => void e()?.resume(),
      end: () => e()?.end(),
      tap: () => e()?.tap(),
      sendText: (text) => e()?.sendText(text),
      typing: () => e()?.typing(),
      focusChanged: () => e()?.focusChanged(),
      cardAction: (action) => e()?.cardAction(action),
      retryAction: (action) => e()?.retryAction(action) ?? false,
      setMuted: (on) => e()?.setMuted(on),
      onLevel: (fn) => e()?.onLevel(fn) ?? (() => undefined),
      debug: () => e()?.debug() ?? null,
      onBoundary: (fn) => e()?.onBoundary(fn) ?? (() => undefined),
      engine,
    };
  }, [engine, view]);
}

const EMPTY_REVEALS = { subscribe: () => () => undefined, get: () => undefined, apply: () => undefined, snapshot: () => ({}) };

/** Caption state for one key; `undefined` = not driven by speech (show the whole text). */
export function useReveal(store: RevealStore, key: string): Reveal | undefined {
  return useSyncExternalStore(
    store.subscribe,
    () => store.get(key),
    () => undefined,
  );
}
