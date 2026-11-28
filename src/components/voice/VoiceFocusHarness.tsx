'use client';

/**
 * Dev harness for the focus screen (/dev/voice-harness?screen=focus): the real
 * engine + the real VoiceFocusScreen, with the brain, the grants and the mail
 * injected (no Firebase, no Gmail). Driven by scripts/voice/e2e.mjs, which
 * replays the shared contract fixtures through `window.__mockTurn`.
 *
 *   window.__mockMail   EmailThread[] — the mailbox (bodies for the cards)
 *   window.__mockTurn   (request) => Array<{ delayMs, event }>
 *   window.__voiceTrace / __voiceProbe() as in VoiceHarness, plus the displayed card
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { EmailThread } from '@/types';
import { useAgentTurn } from '@/hooks/useAgentTurn';
import { useAttention } from '@/hooks/useAttention';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { DEFAULT_VOICE_SETTINGS, voicePrefsFrom, type SttChoice, type TtsChoice } from '@/lib/voice-settings';
import { useVoiceSession } from '@/lib/voice/session';
import { arrayTrace, type TraceEntry } from '@/lib/voice/trace';
import { createGrantSource, mockAction, mockCommitPending, mockStreamTurn } from './harness-mock';
import { usePendingCommits } from './focus/usePendingCommits';
import { dismissSheet, isEmailRef, settlePending } from '@/lib/agent/view-model';
import { EventFeed, VoiceFocusScreen } from './focus/VoiceFocusScreen';
import { useVoiceNavigation } from './useVoiceNavigation';

declare global {
  interface Window {
    __mockMail?: EmailThread[];
    __setAttention?: (mode: 'screen' | 'eyes-free') => void;
  }
}

function query(name: string): string | null {
  return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(name);
}

/** Client-only: the mailbox and the brain are injected into the page (no server render to match). */
export function VoiceFocusHarness() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready ? <FocusHarness /> : null;
}

function FocusHarness() {
  const [{ log, trace }] = useState(() => {
    const entries: TraceEntry[] = [];
    return { log: entries, trace: arrayTrace(entries) };
  });
  const grants = useMemo(() => (typeof window === 'undefined' ? null : createGrantSource()), []);
  const mail = useMemo<EmailThread[]>(() => (typeof window === 'undefined' ? [] : window.__mockMail ?? []), []);
  const byId = useMemo(() => new Map(mail.map((t) => [t.id, t])), [mail]);
  const prefs = useMemo(
    () => ({
      ...voicePrefsFrom({
        ...DEFAULT_VOICE_SETTINGS,
        sttProvider: (query('stt') as SttChoice | null) ?? 'auto',
        ttsProvider: (query('tts') as TtsChoice | null) ?? 'auto',
        voiceInterrupt: query('interrupt') !== '0',
      }),
      idlePauseMs: 0,
    }),
    [],
  );

  const [threadId, setThreadId] = useState<string | undefined>(() => (query('thread') === '0' ? undefined : mail[0]?.id));
  const threadRef = useRef(threadId);
  useEffect(() => {
    threadRef.current = threadId;
  });
  const queue = useMemo(() => mail.map((t) => t.id), [mail]);
  const focusOf = () => ({ folder: 'inbox' as const, threadId: threadRef.current, queue, index: threadRef.current ? queue.indexOf(threadRef.current) : -1, queueSource: 'folder' as const });
  const step = (by: number): void => setThreadId((id) => queue[Math.max(0, Math.min(queue.length - 1, (id ? queue.indexOf(id) : -1) + by))]);
  const nav = useVoiceNavigation(() => ({ threadId: threadRef.current, onNextEmail: () => step(1), onPreviousEmail: () => step(-1), onGoToInbox: () => setThreadId(undefined), onNavigateToThread: (id) => setThreadId(id) }));

  const attention = useAttention(query('attention') !== 'full', query('attentionWindow') ? Number(query('attentionWindow')) : undefined);
  const feed = useMemo(() => new EventFeed(), []);
  const displayedRef = useRef<string | null>(threadId ?? null);
  const agent = useAgentTurn({ enabled: false, sessionId: 'voice:harness', mode: 'voice', getFocus: focusOf, getDraft: () => null, onNavigate: nav.onNavigate, onEvent: (event, state) => feed.emit(event, state) });

  const session = useVoiceSession({
    enabled: true,
    autoStart: query('autostart') === '1',
    sessionId: 'voice:harness',
    transport: {
      fetchGrants: (request) => {
        trace('grant_request', { want: request.want });
        return (grants ?? createGrantSource())(request);
      },
      streamTurn: mockStreamTurn,
    },
    reducer: { dispatch: agent.dispatch, update: agent.update },
    getContext: () => ({ tz: 'America/New_York', focus: focusOf(), threadId: threadRef.current, serverOwnedFocus: true, attention: attention.get(), displayedThreadId: displayedRef.current ?? undefined, reading: feed.readingReport?.() ?? undefined, summarySentence: feed.summarySentence?.() ?? undefined }),
    localCommand: (text) => (feed.localCommand?.(text) ?? false) || (feed.stageCommand?.(text) ?? false),
    onDismiss: () => agent.update(dismissSheet),
    prefs,
    sounds: query('sounds') !== '0',
    hiddenPauseMs: 0,
    undoSend: async (apply) => apply(await mockAction('undo_send')),
    trace,
  });

  usePendingCommits(agent.state.voice.pending, {
    commit: (kind, id) => {
      trace('commit_pending', { kind, id });
      return mockCommitPending(kind, id);
    },
    dispatch: (event) => agent.dispatch(event),
    settle: (id, outcome) => agent.update((st) => settlePending(st, id, outcome)),
    speak: (events, line) => session.engine?.applyExternal([...events, { type: 'speak', kind: 'canned', text: line }]),
  });

  const seen = useRef(threadId);
  useEffect(() => {
    if (threadId === seen.current) return;
    seen.current = threadId;
    if (nav.arrivedByHand(threadId)) session.focusChanged();
  }, [threadId, nav, session]);
  const busy = session.state === 'thinking' || session.state === 'acting' || session.state === 'speaking';
  useEffect(() => {
    if (!busy) nav.turnEnded();
  }, [busy, nav]);

  const latest = useRef({ session, view: agent.state });
  useEffect(() => {
    latest.current = { session, view: agent.state };
  });
  useEffect(() => {
    window.__voiceTrace = log;
    window.__voiceProbe = () => {
      const { session: s, view } = latest.current;
      return {
        state: s.state,
        tts: s.tts,
        stt: s.stt,
        muted: s.muted,
        reveals: s.reveals.snapshot(),
        audio: s.debug(),
        displayed: displayedRef.current,
        focus: view.voice.focusThreadId,
        voice: { receipt: view.voice.receipt, failures: view.voice.failures, ephemeral: view.voice.ephemeral, done: view.voice.done.length },
        attention: attention.get(),
        attentionLive: attention.live(),
      };
    };
    window.__openThread = (id) => setThreadId(id ?? undefined);
    window.__setAttention = (mode) => attention.set(mode);
  }, [log, attention]);

  const desktop = useMediaQuery('(min-width: 1024px)');
  return (
    <main style={{ height: '100dvh', display: 'flex', flexDirection: 'column', background: '#0d0d0d' }}>
      <button data-testid="harness-start" onClick={session.start} style={{ position: 'absolute', left: -9999, top: 0 }}>
        Start
      </button>
      <div style={{ flex: 1, minHeight: 0 }}>
        <VoiceFocusScreen
          agent={agent}
          session={session}
          attention={attention}
          feed={feed}
          initialThreadId={threadId ?? null}
          threadFor={(id) => byId.get(id)}
          list={mail}
          speed={1}
          desktop={desktop}
          v2={query('ui') === 'v2'}
          onOpenThread={(id) => setThreadId(id)}
          onExit={session.end}
          onUndoSend={() => {
            trace('undo_send_tap', {});
            void Promise.resolve(mockAction('undo_send')).then((res) => session.engine?.applyExternal(res.events));
          }}
          onBatch={(kind, batchId, threadIds) => {
            trace('batch_tap', { kind, batchId, threadIds });
            void Promise.resolve(mockAction(kind)).then((res) => session.engine?.applyExternal(res.events));
          }}
          onDisplayed={(ref) => {
            displayedRef.current = isEmailRef(ref) ? ref : null;
            trace('displayed', { threadId: ref });
          }}
        />
      </div>
    </main>
  );
}
