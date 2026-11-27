'use client';

/**
 * Dev harness: the real voice engine + the real transcript/controls, with the
 * brain and the grants injected (no Firebase auth, no Gmail). Every engine
 * decision is recorded in `window.__voiceTrace`; `window.__voiceProbe()` gives
 * a point-in-time snapshot. Driven by scripts/voice/e2e.mjs (Playwright).
 *
 * Query: ?stt=auto|deepgram-flux|elevenlabs-scribe|webspeech &tts=auto|elevenlabs|deepgram-aura|webspeech
 *        &interrupt=0 (tap to interrupt) &timings=0 &sounds=1 &autostart=1 &grants=<base64 JSON VoiceGrants>
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAgentTurn } from '@/hooks/useAgentTurn';
import { DEFAULT_VOICE_SETTINGS, voicePrefsFrom, type SttChoice, type TtsChoice } from '@/lib/voice-settings';
import { useVoiceSession } from '@/lib/voice/session';
import { arrayTrace, type TraceEntry } from '@/lib/voice/trace';
import { createGrantSource, mockStreamTurn } from './harness-mock';
import { VoiceControls } from './VoiceControls';
import { ThinkingDots, VoiceTranscript } from './VoiceTranscript';

function query(name: string): string | null {
  return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(name);
}

export function VoiceHarness() {
  const [{ log, trace }] = useState(() => {
    const entries: TraceEntry[] = [];
    return { log: entries, trace: arrayTrace(entries) };
  });
  const grants = useMemo(() => (typeof window === 'undefined' ? null : createGrantSource()), []);

  const prefs = useMemo(
    () =>
      voicePrefsFrom({
        ...DEFAULT_VOICE_SETTINGS,
        sttProvider: (query('stt') as SttChoice | null) ?? 'auto',
        ttsProvider: (query('tts') as TtsChoice | null) ?? 'auto',
        voiceInterrupt: query('interrupt') !== '0',
        speed: Number(query('speed')) || 1,
      }),
    [],
  );

  const agent = useAgentTurn({ enabled: false, sessionId: 'voice:harness', mode: 'voice', getFocus: () => ({ folder: 'inbox', threadId: 't1', queue: ['t1', 't2'], index: 0, queueSource: 'folder' }), getDraft: () => null });

  const session = useVoiceSession({
    enabled: true,
    // ?autostart=1 mirrors the app (VoiceMode starts on mount; dev StrictMode mounts twice).
    autoStart: query('autostart') === '1',
    sessionId: 'voice:harness',
    transport: {
      fetchGrants: (request) => {
        trace('grant_request', { want: request.want, prefer: request.prefer, exclude: request.exclude });
        return (grants ?? createGrantSource())(request);
      },
      streamTurn: mockStreamTurn,
    },
    // dispatch / update are stable callbacks of useAgentTurn.
    reducer: { dispatch: agent.dispatch, update: agent.update },
    getContext: () => ({ tz: 'America/New_York', focus: { folder: 'inbox', threadId: 't1', queue: ['t1', 't2'], index: 0, queueSource: 'folder' }, threadId: 't1' }),
    prefs,
    sounds: query('sounds') === '1',
    trace,
  });
  // Latest session + transcript for the probe (assigned after every render, read from outside React).
  const latest = useRef({ session, transcript: agent.state.transcript });
  useEffect(() => {
    latest.current = { session, transcript: agent.state.transcript };
  });

  useEffect(() => {
    window.__voiceTrace = log;
    window.__voiceProbe = () => {
      const { session: s, transcript } = latest.current;
      return { state: s.state, stt: s.stt, tts: s.tts, error: s.error, reveals: s.reveals.snapshot(), audio: s.debug(), transcript };
    };
  }, [log]);

  const view = agent.state;
  const waiting = (session.state === 'thinking' || session.state === 'acting') && !view.status;

  return (
    <main className="flex flex-col h-screen max-w-xl mx-auto" style={{ background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
      <header className="flex items-center gap-3 px-4 py-2 text-xs" style={{ borderBottom: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}>
        <span className="font-medium">Voice harness</span>
        <span data-testid="harness-providers">{session.stt ?? '—'} / {session.tts ?? '—'}</span>
        {session.error && <span className="text-red-300" data-testid="harness-error">{session.error}</span>}
        <button onClick={session.start} className="ml-auto px-3 py-1 rounded-full border" style={{ borderColor: 'var(--border-subtle)' }} data-testid="harness-start">
          Start
        </button>
      </header>
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5">
        <VoiceTranscript items={view.transcript} reveals={session.reveals} lastAction={view.lastAction} onUndoAction={() => undefined} />
        {waiting && <ThinkingDots />}
      </div>
      <VoiceControls
        state={session.state}
        activity={view.status}
        needsGesture={session.needsGesture}
        timings={session.timings}
        showTimings={query('timings') !== '0'}
        onLevel={session.onLevel}
        onTap={session.tap}
        onPause={session.pause}
        onResume={session.resume}
        onEnd={session.end}
        onSendText={session.sendText}
        onTyping={session.typing}
      />
    </main>
  );
}
