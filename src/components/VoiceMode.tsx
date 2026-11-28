'use client';

/**
 * Voice mode (v3, docs/VOICE-V3.md): a client-orchestrated cascade. The mic,
 * speech recognition, the brain turn (SSE — same endpoint as text mode), speech
 * and captions are driven by lib/voice/engine through useVoiceSession; the
 * screen state comes from the ONE reducer (useAgentTurn), which also owns the
 * undo-send clock.
 *
 * One continuous `voice:{uuid}` session per tab across threads — and across the
 * inbox: with no thread open the header says "Inbox" and the brief / intel
 * cards land in the transcript. When the user opens another thread by hand the
 * brain gets `event:'focus_changed'` and introduces it; navigation the brain
 * asked for is not echoed back, and "back to the inbox" keeps the session.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ArrowRight, Ghost } from 'lucide-react';
import { AgentBatchPreview } from './AgentIntelCards';
import { DraftCard } from './DraftCard';
import type { MailFolder } from './InboxList';
import { EventFeed, VoiceFocusScreen } from './voice/focus/VoiceFocusScreen';
import { VoiceBanners } from './voice/VoiceBanners';
import { VoiceControls } from './voice/VoiceControls';
import { VoiceHeader } from './voice/VoiceHeader';
import { ThinkingDots, VoiceTranscript } from './voice/VoiceTranscript';
import { useVoiceNavigation } from './voice/useVoiceNavigation';
import type { EmailDraft, EmailThread } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import { useAgentTurn } from '@/hooks/useAgentTurn';
import { useAttention } from '@/hooks/useAttention';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import {
  fetchSession,
  fetchVoiceGrants,
  patchSession,
  prefetchVoiceIntros,
  streamTurn,
  userTz,
  voiceSessionId,
  type AgentViewState,
  type TranscriptItem,
} from '@/lib/agent-client';
import type { AgentSession, UIEvent } from '@/lib/agent/types';
import { voicePrefsFrom, type VoiceSettings } from '@/lib/voice-settings';
import { useVoiceSession } from '@/lib/voice/session';

export interface VoiceModeProps {
  thread?: EmailThread;
  folder?: MailFolder;
  /** Thread ids of the current list in order (the server computes next/previous). */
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
  /** The current list (the focus screen's rail / inbox card; headers before the server's `item`). */
  listThreads?: EmailThread[];
}

/** Extra time the client commit waits once the user starts talking inside the undo window ("undo" must win). */
const SPEECH_UNDO_GRACE_MS = 3_000;
/** How many upcoming threads the brain is asked to warm after each navigation. */
const PREFETCH_AHEAD = 3;

function threadHeadline(thread: EmailThread | undefined): string {
  if (!thread) return 'the inbox';
  const last = thread.messages[thread.messages.length - 1];
  const sender = last?.from?.name || last?.from?.email?.split('@')[0] || 'someone';
  return `${sender} — ${thread.subject || '(no subject)'}`;
}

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
  // The focus screen (VOICE-UX) or the transcript screen; decided when voice mode opens.
  const [focusScreen] = useState(voiceSettings.focusScreen);
  const attention = useAttention(true);
  const feed = useMemo(() => new EventFeed(), []);
  const displayedRef = useRef<string | null>(thread?.id ?? null);
  const threadCache = useRef(new Map<string, EmailThread>());
  if (thread) threadCache.current.set(thread.id, thread);
  const desktop = useMediaQuery('(min-width: 1024px)');
  const sessionIdRef = useRef<string>(voiceSessionId());
  const sessionId = sessionIdRef.current;

  const [headerExpanded, setHeaderExpanded] = useState(false);
  const [isIncognito, setIsIncognito] = useState(false);
  const [historyCount, setHistoryCount] = useState(0);
  const [draftBusy, setDraftBusy] = useState<'send' | 'save' | 'discard' | null>(null);

  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef({ thread, folder, navQueue, onPreviousEmail, onNextEmail, onGoToInbox, onNavigateToThread, onAgentAction, voiceAgentModel });
  propsRef.current = { thread, folder, navQueue, onPreviousEmail, onNextEmail, onGoToInbox, onNavigateToThread, onAgentAction, voiceAgentModel };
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
    getFocus: focusOf,
    getDraft: () => draftRef.current,
    onNavigate: nav.onNavigate,
    onEvent: (event: UIEvent, state) => {
      if (event.type === 'action') propsRef.current.onAgentAction?.({ action: event.action, threadIds: event.threadIds, label: event.label });
      if (event.type === 'undone') propsRef.current.onAgentAction?.({ action: 'undo', threadIds: event.threadIds ?? [], label: event.label });
      feed.emit(event, state);
    },
  });
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const view: AgentViewState = agent.state;
  draftRef.current = view.draft;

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
      ...(focusScreen ? { serverOwnedFocus: true, attention: attention.get(), displayedThreadId: displayedRef.current ?? undefined, reading: feed.readingReport?.() ?? undefined } : {}),
    }),
    localCommand: (text) => (focusScreen ? feed.localCommand?.(text) ?? false : false),
    prefs,
    // A spoken "undo" inside the send window must win over the client commit timer.
    onUserSpeech: () => agentRef.current.extendCommit(SPEECH_UNDO_GRACE_MS),
    // "Stop!" / "Wait" / "No" while a send is pending: undo it now (same bookkeeping as the Undo button);
    // the engine shows the result and speaks its line.
    undoSend: (apply) => agentRef.current.performAction('undo_send', undefined, (res) => apply({ ok: res.ok, events: res.events, spoken: res.spoken })),
  });
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const prefetchAhead = useCallback(() => {
    const { navQueue: queue = [], thread: current } = propsRef.current;
    const at = current?.id ? queue.indexOf(current.id) : -1;
    prefetchVoiceIntros(sessionId, queue.slice(at + 1, at + 1 + PREFETCH_AHEAD));
  }, [sessionId]);

  // ── Session bootstrap: earlier turns of this tab's voice session, dimmed above "Now" ──
  useEffect(() => {
    if (!user?.uid) return;
    let cancelled = false;
    prefetchAhead();
    fetchSession(sessionId)
      .then((stored) => {
        if (cancelled || !stored) return;
        const items = historyToItems(stored);
        setHistoryCount(items.length);
        setIsIncognito(!!stored.incognito);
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

  // ── Thread change (no session restart) ──
  useEffect(() => {
    const id = thread?.id;
    if (id === prevThreadIdRef.current) return;
    prevThreadIdRef.current = id;
    agentRef.current.addItem({ kind: 'context', text: thread ? `Now viewing: ${threadHeadline(thread)}` : 'Now viewing: the inbox' });
    setHeaderExpanded(false);
    prefetchAhead();
    if (nav.arrivedByHand(id)) sessionRef.current.focusChanged();
  }, [thread, prefetchAhead, nav]);

  // The agent's turn is over (or was interrupted): navigation it asked for that turned out to be a
  // no-op must not swallow the next navigation by hand.
  const agentBusy = session.state === 'thinking' || session.state === 'acting' || session.state === 'speaking';
  useEffect(() => {
    if (!agentBusy) nav.turnEnded();
  }, [agentBusy, nav]);

  // ── Draft card (server-owned draft; edits are PATCHed back, debounced) ──
  const draftAction = useCallback(async (kind: 'send' | 'save_draft' | 'discard_draft', draft: EmailDraft) => {
    setDraftBusy(kind === 'send' ? 'send' : kind === 'save_draft' ? 'save' : 'discard');
    try {
      await agentRef.current.runAction(kind, { draft });
    } finally {
      setDraftBusy(null);
    }
  }, []);

  const toggleIncognito = useCallback(() => {
    setIsIncognito((v) => {
      patchSession({ sessionId, incognito: !v }).catch(() => undefined);
      return !v;
    });
  }, [sessionId]);

  const exit = useCallback(() => {
    sessionRef.current.end();
    onExitVoiceMode();
  }, [onExitVoiceMode]);

  const liveText = view.liveUserId ? view.transcript.find((i) => i.id === view.liveUserId) : null;
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [view.transcript.length, liveText, session.state]);

  // Captions grow word by word without re-rendering this component: keep the newest words in view
  // (unless the user scrolled up to read something).
  const reveals = session.reveals;
  useEffect(() => {
    let frame = 0;
    const follow = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const box = scrollRef.current;
        if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 160) bottomRef.current?.scrollIntoView({ block: 'end' });
      });
    };
    const unsubscribe = reveals.subscribe(follow);
    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [reveals]);

  // The message being read aloud right now (highlighted in the header thread view).
  const readingMessageId = useMemo(() => {
    if (session.state !== 'speaking') return null;
    const reading = [...view.transcript].reverse().find((i) => i.kind === 'reading');
    return reading?.kind === 'reading' && reading.source === 'email' ? reading.ref?.messageId ?? null : null;
  }, [session.state, view.transcript]);

  const waiting = (session.state === 'thinking' || session.state === 'acting') && !view.status;
  const lastItem = view.transcript[view.transcript.length - 1];
  const empty = view.transcript.length === 0;

  if (focusScreen) {
    return (
      <VoiceFocusScreen
        agent={agent}
        session={session}
        attention={attention}
        feed={feed}
        initialThreadId={thread?.id ?? null}
        threadFor={(id) => threadCache.current.get(id) ?? (thread?.id === id ? thread : undefined)}
        list={listThreads ?? []}
        speed={voiceSettings.speed}
        desktop={desktop}
        tapReads={voiceSettings.tapReads}
        onOpenThread={(id) => onNavigateToThread?.(id)}
        onExit={exit}
        onDraftAction={(kind) => {
          const draft = draftRef.current;
          if (!draft) return;
          void agentRef.current.performAction(kind, { draft }, (res) => session.engine?.applyExternal(res.events));
        }}
        onUndoSend={() => void agentRef.current.performAction('undo_send', undefined, (res) => session.engine?.applyExternal(res.events))}
        onDisplayed={(id) => {
          displayedRef.current = id;
        }}
      />
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.3 }} className="flex flex-col h-full" style={{ background: 'var(--bg-primary)' }}>
      <VoiceHeader thread={thread} state={session.state} activity={view.status} onLevel={session.onLevel} expanded={headerExpanded} onToggle={() => setHeaderExpanded((v) => !v)} readingMessageId={readingMessageId} onClose={exit} />

      <VoiceBanners error={session.error} onReconnect={session.start} incognito={isIncognito} onToggleIncognito={toggleIncognito} pendingSend={view.pendingSend} onUndoSend={() => void agent.runAction('undo_send')} />

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5">
        <div className="flex items-center justify-end gap-1 -mt-1 mb-1">
          <button onClick={toggleIncognito} className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] transition-colors" style={{ color: isIncognito ? 'rgb(139,92,246)' : 'var(--text-muted)', background: isIncognito ? 'rgba(139,92,246,0.15)' : 'transparent', opacity: isIncognito ? 1 : 0.6 }} title={isIncognito ? 'Incognito ON' : 'Enable incognito'}>
            <Ghost className="w-3 h-3" />
            {isIncognito && <span>Incognito</span>}
          </button>
        </div>

        {empty && (
          <div className="flex items-center justify-center h-full">
            <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
              {session.needsGesture ? 'Tap the mic to start' : session.state === 'listening' ? 'Just start speaking…' : session.state === 'connecting' ? 'Getting ready…' : session.state === 'paused' ? 'Paused — the mic is off' : session.state === 'error' || session.state === 'idle' ? 'Voice is off' : ''}
            </p>
          </div>
        )}

        <VoiceTranscript items={view.transcript} reveals={session.reveals} historyCount={historyCount} lastAction={view.lastAction} onUndoAction={() => void agent.runAction('undo_last')} onOpenThread={onNavigateToThread} />

        {/* Pending batch preview (confirm / cancel go through the session so "undo" works) */}
        {view.batchPreview && (
          <motion.div key={view.batchPreview.batchId} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="max-w-[92%]">
            <AgentBatchPreview preview={view.batchPreview} runAction={agent.runAction} />
          </motion.div>
        )}

        {lastItem?.kind === 'sent' && (
          <div className="flex items-center gap-1.5">
            <button onClick={() => onNextEmail?.()} className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium hover:bg-white/5" style={{ color: 'var(--text-muted)', border: '1px solid var(--border-subtle)' }}>
              Next <ArrowRight className="w-3 h-3" />
            </button>
          </div>
        )}

        {waiting && <ThinkingDots />}
        <div ref={bottomRef} />
      </div>

      {/* Docked draft card, at most half the screen */}
      <AnimatePresence mode="wait">
        {view.draft && (
          <motion.div key={view.draft.gmailDraftId || 'draft'} initial={{ y: 20, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 20, opacity: 0 }} className="w-full px-4 py-2 flex-shrink-0 overflow-y-auto" style={{ maxHeight: '50vh' }}>
            <DraftCard
              draft={view.draft}
              thread={thread}
              userEmail={user?.email}
              onSend={(d) => void draftAction('send', d)}
              onSaveDraft={(d) => draftAction('save_draft', d)}
              onDiscard={(d) => void draftAction('discard_draft', d)}
              onDraftChange={(d) => {
                draftRef.current = d;
                agent.onDraftChanged(d);
              }}
              isSending={draftBusy === 'send'}
              isSaving={draftBusy === 'save'}
              isDeleting={draftBusy === 'discard'}
            />
          </motion.div>
        )}
      </AnimatePresence>

      <VoiceControls
        state={session.state}
        activity={view.status}
        needsGesture={session.needsGesture}
        timings={session.timings}
        showTimings={voiceSettings.showTimings}
        onLevel={session.onLevel}
        onTap={session.tap}
        onPause={session.pause}
        onResume={session.resume}
        onEnd={exit}
        onSendText={session.sendText}
        onTyping={session.typing}
      />
    </motion.div>
  );
}
