'use client';

/**
 * useVoiceSession — the React face of the voice engine (docs/VOICE-V3.md §4).
 * Creates one VoiceEngine per mount, bridges it to the shared reducer
 * (useAgentTurn's dispatch/update), exposes the session state through
 * useSyncExternalStore, plays earcons and keeps the iOS shell awake.
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useNativeVoiceSession } from '@/hooks/useNativeVoiceSession';
import type { UIEvent } from '@/lib/agent/types';
import { getVoiceAudioContext } from './audio-context';
import { VoiceSoundEffects } from './earcons';
import { VoiceEngine, type ReducerBridge, type TurnContext, type VoiceTransport, type VoiceView } from './engine';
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
  trace?: TraceFn;
  audio?: { elementRoute?: boolean };
}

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
  /** Mic level (0..1) per 80 ms frame. */
  onLevel: (fn: (level: number) => void) => () => void;
  /** Dev harness: audio positions right now. */
  debug: () => ReturnType<VoiceEngine['debug']> | null;
}

const IDLE_VIEW: VoiceView = { state: 'idle', error: null, needsGesture: false, stt: null, tts: null, timings: null };

export function useVoiceSession(opts: UseVoiceSessionOptions): VoiceSessionApi {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const engineRef = useRef<VoiceEngine | null>(null);
  const soundsRef = useRef<VoiceSoundEffects | null>(null);
  const viewRef = useRef<VoiceView>(IDLE_VIEW);

  // One engine per mount; everything it needs is read through refs so it never goes stale.
  const engine = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return new VoiceEngine({
      sessionId: opts.sessionId,
      transport: {
        fetchGrants: (request) => optsRef.current.transport.fetchGrants(request),
        streamTurn: (request, signal) => optsRef.current.transport.streamTurn(request, signal),
      },
      reducer: {
        dispatch: (event) => optsRef.current.reducer.dispatch(event),
        update: (fn) => optsRef.current.reducer.update(fn),
      },
      context: () => optsRef.current.getContext(),
      prefs: () => optsRef.current.prefs,
      onEvent: (event) => {
        const sounds = optsRef.current.sounds === false ? null : soundsRef.current;
        if (event.type === 'tool_started') sounds?.playToolStart();
        else if (event.type === 'draft') sounds?.playDraftReady();
        else if (event.type === 'send_pending') sounds?.playSend();
        else if (event.type === 'error') sounds?.playError();
        optsRef.current.onEvent?.(event);
      },
      onUserSpeech: () => optsRef.current.onUserSpeech?.(),
      trace: opts.trace,
      audio: opts.audio,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts.sessionId]);
  engineRef.current = engine;

  const subscribe = useCallback((fn: () => void) => (engine ? engine.view.subscribe(fn) : () => undefined), [engine]);
  const view = useSyncExternalStore(subscribe, () => (engine ? engine.view.get() : IDLE_VIEW), () => IDLE_VIEW);

  // Earcons on state changes: connected, utterance accepted, disconnected, failure.
  useEffect(() => {
    const previous = viewRef.current.state;
    viewRef.current = view;
    const sounds = optsRef.current.sounds === false ? null : soundsRef.current;
    if (!sounds || previous === view.state) return;
    if (previous === 'connecting' && view.state !== 'error' && view.state !== 'idle') sounds.playConnect();
    else if (previous === 'hearing' && (view.state === 'thinking' || view.state === 'acting')) sounds.playHeard();
    else if (view.state === 'error') sounds.playError();
    else if ((view.state === 'paused' || view.state === 'idle') && previous !== 'connecting') sounds.playDisconnect();
  }, [view]);

  useEffect(() => {
    if (!engine) return;
    const sounds = new VoiceSoundEffects(getVoiceAudioContext);
    soundsRef.current = sounds;
    return () => {
      engine.end();
      sounds.dispose();
      soundsRef.current = null;
    };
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
      onLevel: (fn) => e()?.onLevel(fn) ?? (() => undefined),
      debug: () => e()?.debug() ?? null,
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
