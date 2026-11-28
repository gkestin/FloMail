'use client';

/**
 * Dev harness: the real voice engine + the real transcript/controls, with the
 * brain and the grants injected (no Firebase auth, no Gmail). Every engine
 * decision is recorded in `window.__voiceTrace`; `window.__voiceProbe()` gives
 * a point-in-time snapshot. Driven by scripts/voice/e2e.mjs (Playwright).
 *
 * Query: ?stt=auto|deepgram-flux|elevenlabs-scribe|webspeech &tts=auto|elevenlabs|deepgram-aura|webspeech
 *        &interrupt=0 (tap to interrupt) &timings=0 &sounds=1 &autostart=1 &grants=<base64 JSON VoiceGrants>
 *        &idle=<ms> (auto-pause when idle; default never) &hidden=<ms> (auto-pause in a hidden tab; default never)
 *        &thread=0 (start on the inbox, no thread open)
 *
 * `window.__mockAction(kind)` answers POST /api/agent/action (undo-send); the
 * brain's `navigate` events move the harness between a fake thread and the inbox
 * through the same glue VoiceMode uses.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAgentTurn } from '@/hooks/useAgentTurn';
import { DEFAULT_VOICE_SETTINGS, voicePrefsFrom, type SttChoice, type TtsChoice } from '@/lib/voice-settings';
import { useVoiceSession } from '@/lib/voice/session';
import { arrayTrace, type TraceEntry } from '@/lib/voice/trace';
import { HARNESS_THREADS, createGrantSource, mockAction, mockStreamTurn } from './harness-mock';
import { VoiceControls } from './VoiceControls';
import { VoiceHeaderBar } from './VoiceHeaderBar';
import { ThinkingDots, VoiceTranscript } from './VoiceTranscript';
import { useVoiceNavigation } from './useVoiceNavigation';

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
  // The harness never pauses on its own unless a run asks for it.
  const timed = useMemo(() => ({ ...prefs, idlePauseMs: Number(query('idle')) || 0 }), [prefs]);

  // A two-thread "mailbox": the brain's navigate events move between t1, t2 and the inbox (no thread).
  const [threadId, setThreadId] = useState<string | undefined>(() => (query('thread') === '0' ? undefined : 't1'));
  const threadRef = useRef(threadId);
  useEffect(() => {
    threadRef.current = threadId;
  });
  const queue = useMemo(() => Object.keys(HARNESS_THREADS), []);
  const focusOf = (): { folder: 'inbox'; threadId: string | undefined; queue: string[]; index: number; queueSource: 'folder' } => ({
    folder: 'inbox',
    threadId: threadRef.current,
    queue,
    index: threadRef.current ? queue.indexOf(threadRef.current) : -1,
    queueSource: 'folder',
  });
  const step = (by: number): void => setThreadId((id) => queue[Math.max(0, Math.min(queue.length - 1, (id ? queue.indexOf(id) : -1) + by))]);
  const nav = useVoiceNavigation(() => ({
    threadId: threadRef.current,
    onNextEmail: () => step(1),
    onPreviousEmail: () => step(-1),
    onGoToInbox: () => setThreadId(undefined),
    onNavigateToThread: (id) => setThreadId(id),
  }));

  const agent = useAgentTurn({ enabled: false, sessionId: 'voice:harness', mode: 'voice', getFocus: focusOf, getDraft: () => null, onNavigate: nav.onNavigate });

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
    getContext: () => ({ tz: 'America/New_York', focus: focusOf(), threadId: threadRef.current }),
    prefs: timed,
    sounds: query('sounds') === '1',
    hiddenPauseMs: Number(query('hidden')) || 0,
    undoSend: async (apply) => {
      trace('action_request', { kind: 'undo_send' });
      apply(await mockAction('undo_send'));
    },
    trace,
  });

  // Same rules as VoiceMode: a thread the brain opened is not reported back; one opened by hand is.
  const seenThread = useRef(threadId);
  useEffect(() => {
    if (threadId === seenThread.current) return;
    seenThread.current = threadId;
    if (nav.arrivedByHand(threadId)) session.focusChanged();
  }, [threadId, nav, session]);
  const agentBusy = session.state === 'thinking' || session.state === 'acting' || session.state === 'speaking';
  useEffect(() => {
    if (!agentBusy) nav.turnEnded();
  }, [agentBusy, nav]);

  // Latest session + transcript for the probe (assigned after every render, read from outside React).
  const latest = useRef({ session, transcript: agent.state.transcript, pendingSend: agent.state.pendingSend, draft: agent.state.draft });
  useEffect(() => {
    latest.current = { session, transcript: agent.state.transcript, pendingSend: agent.state.pendingSend, draft: agent.state.draft };
  });

  useEffect(() => {
    window.__voiceTrace = log;
    window.__voiceProbe = () => {
      const { session: s, transcript, pendingSend, draft } = latest.current;
      return { state: s.state, stt: s.stt, tts: s.tts, error: s.error, reveals: s.reveals.snapshot(), audio: s.debug(), transcript, threadId: threadRef.current ?? null, pendingSend: !!pendingSend, draft: !!draft };
    };
    // "The user opened another thread by hand" (the list is outside the harness).
    window.__openThread = (id) => setThreadId(id ?? undefined);
  }, [log]);

  const view = agent.state;
  const waiting = (session.state === 'thinking' || session.state === 'acting') && !view.status;
  const thread = threadId ? HARNESS_THREADS[threadId] : undefined;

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
      <div style={{ borderBottom: '1px solid var(--border-subtle)' }}>
        <VoiceHeaderBar title={thread ? { sender: thread.sender, subject: thread.subject, count: 1 } : null} state={session.state} activity={view.status} onLevel={session.onLevel} onClose={session.end} />
      </div>
      {view.pendingSend && (
        <div className="px-4 py-1.5 text-xs" style={{ color: 'rgb(74,222,128)' }} data-testid="harness-pending-send">
          Sending to {view.pendingSend.to.join(', ')}…
        </div>
      )}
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
