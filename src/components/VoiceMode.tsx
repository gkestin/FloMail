'use client';

/**
 * Voice mode (docs/VOICE-V3.md, docs/VOICE-UX.md): a client-orchestrated
 * cascade on the focus screen. The mic, speech recognition, the brain turn
 * (SSE — same endpoint as text mode), speech and reading are driven by
 * lib/voice/engine through useVoiceSession; the screen state comes from the ONE
 * reducer (useAgentTurn, its item-centric layer), which also owns the
 * undo-send clock; VoiceFocusScreen shows one email at a time.
 *
 * One continuous `voice:{uuid}` session per tab across threads and the inbox.
 * The server owns the voice queue: the client's list goes out once with `open`;
 * an email opened by hand is reported as `focus_changed`; navigation the brain
 * asked for is not echoed back.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MailFolder } from './InboxList';
import { EventFeed, VoiceFocusScreen } from './voice/focus/VoiceFocusScreen';
import { useVoiceNavigation } from './voice/useVoiceNavigation';
import type { EmailDraft, EmailThread } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import { useAgentTurn } from '@/hooks/useAgentTurn';
import { useAttention } from '@/hooks/useAttention';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { commitPending, dismissSheet, fetchSession, fetchVoiceGrants, isEmailRef, prefetchVoiceIntros, settlePending, streamTurn, userTz, voiceSessionId, type TranscriptItem } from '@/lib/agent-client';
import { usePendingCommits } from './voice/focus/usePendingCommits';
import type { AgentSession, UIEvent } from '@/lib/agent/types';
import { voicePrefsFrom, type VoiceSettings } from '@/lib/voice-settings';
import { useVoiceSession } from '@/lib/voice/session';

export interface VoiceModeProps {
  thread?: EmailThread;
  folder?: MailFolder;
  /** Thread ids of the current list in order (sent once, with `open`: the server owns the queue from there). */
  navQueue?: string[];
  onPreviousEmail?: () => void;
  onNextEmail?: () => void;
  /** The brain said "back to the inbox": close the thread but KEEP voice mode (this component stays mounted, `thread` goes away). */
  onGoToInbox?: () => void;
  onNavigateToThread?: (threadId: string) => void;
  /** The brain already executed an action: keep lists and caches in sync. */
  onAgentAction?: (action: { action: string; threadIds: string[]; label: string }) => void;
  onExitVoiceMode: () => void;
  voiceSettings: VoiceSettings;
  /** Claude model for spoken turns (Settings → Voice agent model); the server validates it. */
  voiceAgentModel?: string;
  /** The current list (the rail / inbox card; headers before the server's `item`). */
  listThreads?: EmailThread[];
}

/** Extra time the client commit waits once the user starts talking inside the undo window ("undo" must win). */
const SPEECH_UNDO_GRACE_MS = 3_000;
/** How many upcoming threads the brain is asked to warm after each navigation. */
const PREFETCH_AHEAD = 3;

/** Earlier turns of this tab's voice session (the Done sheet's Transcript tab). */
function historyToItems(session: AgentSession | null): TranscriptItem[] {
  if (!session) return [];
  return session.history
    .filter((m): m is Extract<typeof m, { role: 'user' | 'assistant' }> => m.role === 'user' || m.role === 'assistant')
    .filter((m) => m.content.trim())
    .slice(-20)
    .map((m, i) =>
      m.role === 'user'
        ? { kind: 'user', id: `hist-${i}`, text: m.content, at: m.at }
        : { kind: 'assistant', id: `hist-${i}`, text: m.content, at: m.at, streaming: false },
    );
}

export function VoiceMode({ thread, folder = 'inbox', navQueue, onPreviousEmail, onNextEmail, onGoToInbox, onNavigateToThread, onAgentAction, onExitVoiceMode, voiceSettings, voiceAgentModel, listThreads }: VoiceModeProps) {
  const { user } = useAuth();
  const attention = useAttention(true);
  const feed = useMemo(() => new EventFeed(), []);
  const displayedRef = useRef<string | null>(thread?.id ?? null);
  // Every thread shown in this session (the card's body after the app moved on).
  const [threadCache] = useState(() => new Map<string, EmailThread>());
  useLayoutEffect(() => {
    if (thread) threadCache.set(thread.id, thread);
  }, [thread, threadCache]);
  const desktop = useMediaQuery('(min-width: 1024px)');
  const [sessionId] = useState(voiceSessionId);

  // Callbacks the engine calls later read the latest props / state through these.
  const propsRef = useRef({ thread, folder, navQueue, onPreviousEmail, onNextEmail, onGoToInbox, onNavigateToThread, onAgentAction, voiceAgentModel });
  useLayoutEffect(() => {
    propsRef.current = { thread, folder, navQueue, onPreviousEmail, onNextEmail, onGoToInbox, onNavigateToThread, onAgentAction, voiceAgentModel };
  });
  const prevThreadIdRef = useRef<string | undefined>(thread?.id);
  const draftRef = useRef<EmailDraft | null>(null);

  const focusOf = useCallback(() => {
    const p = propsRef.current;
    const queue = p.navQueue || [];
    return { folder: p.folder, threadId: p.thread?.id, queue, index: p.thread?.id ? queue.indexOf(p.thread.id) : -1, queueSource: 'folder' as const };
  }, []);

  // Threads the BRAIN asked to open are not reported back to it; only navigation by hand is.
  const nav = useVoiceNavigation(() => {
    const p = propsRef.current;
    return { threadId: p.thread?.id, onNextEmail: p.onNextEmail, onPreviousEmail: p.onPreviousEmail, onGoToInbox: p.onGoToInbox, onNavigateToThread: p.onNavigateToThread };
  });

  // The reducer + undo-send clock. Voice turns arrive through `dispatch` (from the engine).
  const agent = useAgentTurn({
    enabled: true,
    sessionId,
    mode: 'voice',
    // On a results card, a result or a page the focus (stack, subject, resultsId) is the server's (§14.16):
    // the fast-path actions (undo_send, batches) send no focus patch then.
    getFocus: () => {
      const f = agentRef.current?.state.focus;
      return f && (f.subject === 'results' || f.subject === 'page' || f.queueSource === 'results') ? undefined : focusOf();
    },
    getDraft: () => draftRef.current,
    onNavigate: nav.onNavigate,
    onEvent: (event: UIEvent, state) => {
      if (event.type === 'action') propsRef.current.onAgentAction?.({ action: event.action, threadIds: event.threadIds, label: event.label });
      if (event.type === 'undone') propsRef.current.onAgentAction?.({ action: 'undo', threadIds: event.threadIds ?? [], label: event.label });
      feed.emit(event, state);
    },
  });
  const agentRef = useRef(agent);
  useLayoutEffect(() => {
    agentRef.current = agent;
    draftRef.current = agent.state.draft;
  });

  const prefs = useMemo(() => voicePrefsFrom(voiceSettings), [voiceSettings]);
  const transport = useMemo(() => ({ fetchGrants: fetchVoiceGrants, streamTurn }), []);
  const session = useVoiceSession({
    enabled: !!user?.uid,
    sessionId,
    transport,
    reducer: { dispatch: (event) => agentRef.current.dispatch(event), update: (fn) => agentRef.current.update(fn) },
    getContext: () => ({
      tz: userTz(),
      modelId: propsRef.current.voiceAgentModel,
      focus: focusOf(),
      draft: draftRef.current,
      threadId: propsRef.current.thread?.id,
      serverOwnedFocus: true,
      attention: attention.get(),
      displayedThreadId: displayedRef.current ?? undefined,
      reading: feed.readingReport?.() ?? undefined,
      summarySentence: feed.summarySentence?.() ?? undefined,
    }),
    localCommand: (text) => (feed.localCommand?.(text) ?? false) || (feed.stageCommand?.(text) ?? false),
    // "Never mind": the answer sheet folds away with the request (VOICE-TOOLS §13.14).
    onDismiss: () => agentRef.current.update(dismissSheet),
    prefs,
    // A spoken "undo" inside the send window must win over the client commit timer.
    onUserSpeech: () => agentRef.current.extendCommit(SPEECH_UNDO_GRACE_MS),
    // "Stop!" / "Wait" / "No" while a send is pending: undo it now (same bookkeeping as the Undo button);
    // the engine shows the result and speaks its line.
    undoSend: (apply) => agentRef.current.performAction('undo_send', undefined, (res) => apply({ ok: res.ok, events: res.events, spoken: res.spoken })),
  });
  const sessionRef = useRef(session);
  useLayoutEffect(() => {
    sessionRef.current = session;
  });

  const prefetchAhead = useCallback(() => {
    const { navQueue: queue = [], thread: current } = propsRef.current;
    const at = current?.id ? queue.indexOf(current.id) : -1;
    prefetchVoiceIntros(sessionId, queue.slice(at + 1, at + 1 + PREFETCH_AHEAD));
  }, [sessionId]);

  // ── Session bootstrap: earlier turns of this tab's voice session (Transcript tab), a stored draft ──
  useEffect(() => {
    if (!user?.uid) return;
    let cancelled = false;
    prefetchAhead();
    fetchSession(sessionId)
      .then((stored) => {
        if (cancelled || !stored) return;
        const items = historyToItems(stored);
        // Merge: the opening turn may already have put items on screen.
        agentRef.current.update((s) => ({ ...s, transcript: [...items, ...s.transcript], draft: s.draft ?? stored.draft ?? null, ledger: stored.ledger }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [user?.uid, sessionId, prefetchAhead]);

  // Leaving voice mode inside the undo window: the send goes out now (the draft is the user's decision).
  useEffect(() => () => void agentRef.current.commitNow(), []);

  // A pending unsubscribe commits at its time (silently); leaving voice mode commits it now (the cron job is the backstop).
  usePendingCommits(agent.state.voice.pending, {
    commit: (kind, id) => commitPending(sessionId, kind, id),
    dispatch: (event) => agentRef.current.dispatch(event),
    speak: (events, line) => sessionRef.current.engine?.applyExternal([...events, { type: 'speak', kind: 'canned', text: line }]),
    settle: (id, outcome) => agentRef.current.update((st) => settlePending(st, id, outcome)),
  });
  const pendingIds = agent.state.voice.pending.map((p) => p.id).join(' ');
  const pendingIdsRef = useRef(pendingIds);
  useLayoutEffect(() => {
    pendingIdsRef.current = pendingIds;
  });
  useEffect(
    () => () => {
      for (const id of pendingIdsRef.current.split(' ').filter(Boolean)) void commitPending(sessionId, 'unsubscribe', id).catch(() => undefined);
    },
    [sessionId],
  );

  // ── Thread change (no session restart): one opened by hand is introduced by the brain ──
  useEffect(() => {
    const id = thread?.id;
    if (id === prevThreadIdRef.current) return;
    prevThreadIdRef.current = id;
    prefetchAhead();
    if (nav.arrivedByHand(id)) sessionRef.current.focusChanged();
  }, [thread, prefetchAhead, nav]);

  // The agent's turn is over (or was interrupted): navigation it asked for that turned out to be a
  // no-op must not swallow the next navigation by hand.
  const agentBusy = session.state === 'thinking' || session.state === 'acting' || session.state === 'speaking';
  useEffect(() => {
    if (!agentBusy) nav.turnEnded();
  }, [agentBusy, nav]);

  const exit = useCallback(() => {
    sessionRef.current.end();
    onExitVoiceMode();
  }, [onExitVoiceMode]);

  return (
    <VoiceFocusScreen
      agent={agent}
      session={session}
      attention={attention}
      feed={feed}
      initialThreadId={thread?.id ?? null}
      threadFor={(id) => (thread?.id === id ? thread : threadCache.get(id))}
      list={listThreads ?? []}
      speed={voiceSettings.speed}
      desktop={desktop}
      tapReads={voiceSettings.tapReads}
      v2={voiceSettings.voiceUiV2}
      onOpenThread={(id) => onNavigateToThread?.(id)}
      onExit={exit}
      // undo_send keeps its fast path (/api/agent/action); its events are spoken like a turn.
      onUndoSend={() => void agentRef.current.performAction('undo_send', undefined, (res) => session.engine?.applyExternal(res.events))}
      onBatch={(kind, batchId, threadIds) => void agentRef.current.performAction(kind, { batchId, threadIds }, (res) => session.engine?.applyExternal(res.events))}
      onDisplayed={(ref) => {
        // Only an email is "the email on screen" (voice.displayedThreadId); the results / page cards are not.
        displayedRef.current = isEmailRef(ref) ? ref : null;
      }}
    />
  );
}
