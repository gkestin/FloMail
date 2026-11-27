'use client';

/**
 * Voice mode on the v2 brain. ElevenLabs is ears + mouth only: its agent's LLM
 * is our /api/agent/llm, so every tool runs on the server and the screen is
 * driven by the session's Firestore event stream (same reducer as text mode).
 *
 * One continuous `voice:{uuid}` session per tab across threads: a thread change
 * PATCHes the focus and injects a "Now viewing" note — no session restart.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { AlertCircle, ArrowRight, ChevronDown, Ghost, Keyboard, Loader2, Pause, Play, RotateCcw, Send, X } from 'lucide-react';
import { useConversation } from '@elevenlabs/react';
import type { TentativeUserTranscript } from '@elevenlabs/types';
import { AgentBatchPreview, AgentBriefCard, AgentWaitingOnCard } from './AgentIntelCards';
import { DraftCard } from './DraftCard';
import { ProfessionalEmailRenderer } from './ProfessionalEmailRenderer';
import { TTSController } from './TTSController';
import type { MailFolder } from './InboxList';
import type { EmailDraft, EmailThread } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import { useAgentTurn } from '@/hooks/useAgentTurn';
import { useNativeVoiceSession } from '@/hooks/useNativeVoiceSession';
import { VoiceSoundEffects, buildDynamicFirstMessage } from '@/lib/voice-agent';
import {
  authedFetch,
  fetchSession,
  initialAgentView,
  patchSession,
  subscribeSessionEvents,
  userTz,
  voiceSessionId,
  type AgentViewState,
  type NavigateTarget,
  type TranscriptItem,
} from '@/lib/agent-client';
import type { AgentSession } from '@/lib/agent/types';

// ============================================================
// TYPES
// ============================================================

export interface VoiceModeInterfaceV2Props {
  thread?: EmailThread;
  folder?: MailFolder;
  /** Thread ids of the current list in order (server computes next/previous). */
  navQueue?: string[];
  onPreviousEmail?: () => void;
  onNextEmail?: () => void;
  onGoToInbox?: () => void;
  onNavigateToThread?: (threadId: string) => void;
  onAgentAction?: (action: { action: string; threadIds: string[]; label: string }) => void;
  onExitVoiceMode: () => void;
  voiceModeSettings?: { voiceId?: string; speed?: number; stability?: number };
  /** Claude model for spoken turns (Settings → Voice agent model); the server validates it. */
  voiceAgentModel?: string;
}

type VoiceStatus = 'disconnected' | 'connecting' | 'listening' | 'speaking' | 'processing' | 'paused' | 'thinking';

const STATUS_COLOR: Record<VoiceStatus, string> = {
  disconnected: 'rgb(107,114,128)',
  connecting: 'rgb(168,85,247)',
  listening: 'rgb(6,182,212)',
  speaking: 'rgb(168,85,247)',
  processing: 'rgb(251,191,36)',
  thinking: 'rgb(192,132,252)',
  paused: 'rgb(156,163,175)',
};

const STATUS_LABEL: Record<VoiceStatus, string> = {
  disconnected: 'Disconnected',
  connecting: 'Connecting...',
  listening: 'Listening...',
  speaking: 'Speaking...',
  processing: 'Working...',
  thinking: 'Thinking...',
  paused: 'Paused',
};

function threadHeadline(thread: EmailThread | undefined): string {
  if (!thread) return 'the inbox';
  const last = thread.messages[thread.messages.length - 1];
  const sender = last?.from?.name || last?.from?.email?.split('@')[0] || 'someone';
  return `${sender} — ${thread.subject || '(no subject)'}`;
}

const LAST_SEQ_KEY = 'flomail_v2_voice_lastseq';
/** Extra time the client commit waits once the user starts talking inside the undo window. */
const SPEECH_UNDO_GRACE_MS = 3_000;

/** False for "...", lone punctuation and other wordless ASR output. */
function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** Where the event subscription should start: after the last event this tab saw, else "now" with clock-skew slack. */
function initialSinceSeq(sessionId: string): number {
  try {
    const raw = sessionStorage.getItem(LAST_SEQ_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { sessionId?: string; seq?: number };
      if (parsed.sessionId === sessionId && typeof parsed.seq === 'number') return parsed.seq;
    }
  } catch {
    /* ignore */
  }
  return Date.now() - 30_000;
}

function rememberSeq(sessionId: string, seq: number): void {
  try {
    sessionStorage.setItem(LAST_SEQ_KEY, JSON.stringify({ sessionId, seq }));
  } catch {
    /* ignore */
  }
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

// ============================================================
// SMALL PIECES
// ============================================================

function secondsLeft(until: number | null | undefined, now: number): number {
  return until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
}

/** Re-renders every 200 ms while a deadline is in the future; returns whole seconds left. */
function useCountdown(until: number | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const first = setTimeout(() => setNow(Date.now()), 0);
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [until]);
  return Math.min(secondsLeft(until, now), 5);
}

function StatusDot({ status }: { status: VoiceStatus }) {
  const pulse = status === 'listening' ? [1, 1.3, 1] : status === 'speaking' ? [1, 1.2, 1] : status === 'processing' || status === 'thinking' ? [1, 1.4, 1] : 1;
  return (
    <motion.div
      className="w-2.5 h-2.5 rounded-full flex-shrink-0 mr-2.5"
      animate={{ scale: pulse, opacity: status === 'disconnected' ? 0.4 : status === 'paused' ? 0.6 : 1 }}
      transition={{ scale: { duration: status === 'listening' ? 2 : 0.8, repeat: Infinity, ease: 'easeInOut' } }}
      style={{ background: STATUS_COLOR[status], boxShadow: status === 'disconnected' || status === 'paused' ? 'none' : `0 0 8px ${STATUS_COLOR[status]}`, transition: 'background 0.6s ease' }}
    />
  );
}

function TranscriptBubble({ item, dimmed, readAloud, onOpenThread }: { item: TranscriptItem; dimmed: boolean; readAloud: boolean; onOpenThread?: (threadId: string) => void }) {
  // Inbox-level intelligence cards (brief / waiting-on) render as compact cards in the flow.
  if (item.kind === 'brief') {
    return <div className={`max-w-[92%] ${dimmed ? 'opacity-60' : ''}`}><AgentBriefCard brief={item.brief} onOpenThread={onOpenThread} /></div>;
  }
  if (item.kind === 'waiting_on') {
    return <div className={`max-w-[92%] ${dimmed ? 'opacity-60' : ''}`}><AgentWaitingOnCard items={item.items} onOpenThread={onOpenThread} /></div>;
  }
  if (item.kind === 'context') {
    return (
      <div className="flex items-center gap-2 py-1 w-full">
        <div className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
        <div className="flex items-center gap-1.5 px-3 py-1 rounded-full" style={{ background: 'rgba(168,85,247,0.1)', border: '1px solid rgba(168,85,247,0.2)' }}>
          <ArrowRight className="w-3 h-3 text-purple-400" />
          <span className="text-xs text-purple-300 truncate max-w-[220px]">{item.text}</span>
        </div>
        <div className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
      </div>
    );
  }
  const isUser = item.kind === 'user';
  const isTool = item.kind === 'tool';
  const isAction = item.kind === 'action' || item.kind === 'sent';
  const isError = item.kind === 'notice' && item.level === 'error';
  const text =
    item.kind === 'tool'
      ? `${item.status === 'running' ? '⏳' : item.status === 'done' ? '✓' : '✕'} ${item.label}`
      : item.kind === 'action'
      ? `${item.label}${item.undone ? ' (undone)' : ''}`
      : item.kind === 'sent'
      ? `Sent • ${item.to.join(', ')}`
      : item.text;
  const color = isError ? 'rgb(252,165,165)' : isAction ? 'rgb(74,222,128)' : isTool ? 'rgb(192,132,252)' : 'var(--text-primary)';
  const border = isError ? 'rgba(239,68,68,0.4)' : isAction ? 'rgba(34,197,94,0.4)' : isTool ? 'rgba(168,85,247,0.3)' : isUser ? 'rgba(6,182,212,0.3)' : 'var(--border-subtle)';
  const bg = isError ? 'rgba(239,68,68,0.08)' : isAction ? 'rgba(34,197,94,0.1)' : isTool ? 'rgba(168,85,247,0.08)' : isUser ? 'rgba(6,182,212,0.08)' : 'var(--bg-elevated)';
  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
      <div className={`max-w-[85%] px-3 py-1.5 rounded-2xl text-sm border ${dimmed ? 'opacity-60' : ''}`} style={{ borderColor: border, color, background: bg }}>
        <p className="leading-relaxed whitespace-pre-wrap">{text}</p>
        {readAloud && item.kind === 'assistant' && <TTSController content={item.text} id={item.id} className="mt-1" />}
      </div>
    </div>
  );
}

// ============================================================
// MAIN COMPONENT
// ============================================================

export function VoiceModeInterfaceV2({
  thread,
  folder = 'inbox',
  navQueue,
  onPreviousEmail,
  onNextEmail,
  onGoToInbox,
  onNavigateToThread,
  onAgentAction,
  onExitVoiceMode,
  voiceModeSettings,
  voiceAgentModel,
}: VoiceModeInterfaceV2Props) {
  const { user } = useAuth();
  const sessionIdRef = useRef<string>(voiceSessionId());
  const sessionId = sessionIdRef.current;

  const [error, setError] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [tentativeTranscript, setTentativeTranscript] = useState('');
  const [emailPreviewExpanded, setEmailPreviewExpanded] = useState(false);
  const [isIncognito, setIsIncognito] = useState(false);
  const [historyCount, setHistoryCount] = useState(0);
  const [offlineAssistantIds, setOfflineAssistantIds] = useState<Set<string>>(new Set());
  const [showInput, setShowInput] = useState(false);
  const [typed, setTyped] = useState('');

  const soundsRef = useRef<VoiceSoundEffects>(new VoiceSoundEffects());
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef({ thread, folder, navQueue, onPreviousEmail, onNextEmail, onGoToInbox, onNavigateToThread, onAgentAction, voiceAgentModel });
  propsRef.current = { thread, folder, navQueue, onPreviousEmail, onNextEmail, onGoToInbox, onNavigateToThread, onAgentAction, voiceAgentModel };
  const visitedThreadsRef = useRef<Set<string>>(new Set());
  const lastActionLabelRef = useRef<{ label: string; at: number } | null>(null);
  const prevThreadIdRef = useRef<string | undefined>(thread?.id);
  const hasAutoStarted = useRef(false);
  const draftRef = useRef<EmailDraft | null>(null);

  const focusOf = useCallback(() => {
    const p = propsRef.current;
    const queue = p.navQueue || [];
    return { folder: p.folder, threadId: p.thread?.id, queue, index: p.thread?.id ? queue.indexOf(p.thread.id) : -1, queueSource: 'folder' as const };
  }, []);

  // Thread ids the SERVER told us to open: when the matching thread prop arrives we must not
  // PATCH the focus back (the server already has it) — that echo rewrote the queue from the
  // client list and kept re-opening archived mail. Only user-initiated navigation patches.
  const serverNavigatedRef = useRef<Set<string>>(new Set());

  const onNavigate = useCallback((target: NavigateTarget) => {
    const p = propsRef.current;
    if (target.kind === 'next') p.onNextEmail?.();
    else if (target.kind === 'previous') p.onPreviousEmail?.();
    else if (target.kind === 'inbox') {
      serverNavigatedRef.current.add('');
      p.onGoToInbox?.();
    } else if (target.kind === 'thread') {
      serverNavigatedRef.current.add(target.threadId);
      if (p.onNavigateToThread) p.onNavigateToThread(target.threadId);
      else if (p.thread?.id !== target.threadId) p.onNextEmail?.();
    }
  }, []);

  const agent = useAgentTurn({
    enabled: true,
    sessionId,
    mode: 'voice',
    getFocus: focusOf,
    getDraft: () => draftRef.current,
    onNavigate,
    onEvent: (event) => {
      if (event.type === 'tool_started') soundsRef.current.playToolStart();
      if (event.type === 'draft') soundsRef.current.playDraftReady();
      if (event.type === 'send_pending') soundsRef.current.playSend();
      if (event.type === 'action') {
        lastActionLabelRef.current = { label: event.label, at: Date.now() };
        propsRef.current.onAgentAction?.({ action: event.action, threadIds: event.threadIds, label: event.label });
      }
      if (event.type === 'undone') propsRef.current.onAgentAction?.({ action: 'undo', threadIds: [], label: event.label });
      if (event.type === 'error') soundsRef.current.playError();
    },
  });
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const view: AgentViewState = agent.state;
  draftRef.current = view.draft;

  // ── Session bootstrap: focus, history, Firestore event stream ──
  useEffect(() => {
    if (!user?.uid) return;
    let cancelled = false;
    const since = initialSinceSeq(sessionId);
    patchSession({ sessionId, mode: 'voice', focus: focusOf() }).catch((e) => console.warn('[VoiceV2] focus patch failed', e));
    fetchSession(sessionId)
      .then((session) => {
        if (cancelled || !session) return;
        session.ledger.forEach((l) => l.threadId && visitedThreadsRef.current.add(l.threadId));
        const items = historyToItems(session);
        setHistoryCount(items.length);
        agentRef.current.replaceState({ ...initialAgentView(), transcript: items, draft: session.draft ?? null, ledger: session.ledger });
      })
      .catch(() => undefined);
    const unsubscribe = subscribeSessionEvents(
      user.uid,
      sessionId,
      since,
      (docs) => {
        for (const d of docs) {
          rememberSeq(sessionId, d.seq);
          // The spoken text reaches the transcript through ElevenLabs' agent_response; skip the duplicate.
          if (d.event.type === 'assistant_text') continue;
          agentRef.current.dispatch(d.event);
        }
      },
      (e) => console.warn('[VoiceV2] event subscription error', e.message),
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [user?.uid, sessionId, focusOf]);

  // ── ElevenLabs conversation ──
  const conversation = useConversation({
    micMuted: isPaused,
    onConnect: () => {
      setError(null);
      setIsInitializing(false);
      soundsRef.current.playConnect();
    },
    onDisconnect: () => setIsThinking(false),
    onError: (message: string) => {
      setError(message);
      setIsInitializing(false);
      soundsRef.current.playError();
    },
    onMessage: ({ message, role }) => {
      const text = typeof message === 'string' ? message.trim() : '';
      if (!text) return;
      // ASR sometimes delivers "..." for a spoken sentence; the server answers "didn't catch that",
      // but it is not something the user said — keep it out of the transcript and the undo clock.
      if (role === 'user' && !hasWords(text)) return;
      if (role === 'user') {
        setTentativeTranscript('');
        setIsThinking(true);
        // The user said something inside the undo window: hold the client commit so a spoken "undo" wins.
        agentRef.current.extendCommit(SPEECH_UNDO_GRACE_MS);
        agentRef.current.addItem({ kind: 'user', text });
      } else {
        setIsThinking(false);
        agentRef.current.addItem({ kind: 'assistant', text, streaming: false });
      }
    },
    onModeChange: ({ mode }) => {
      if (mode === 'speaking') setIsThinking(false);
    },
    onInterruption: () => agentRef.current.extendCommit(SPEECH_UNDO_GRACE_MS),
    // Verified against @elevenlabs/client (BaseConversation.onMessage): the SDK has no dedicated
    // callback for `tentative_user_transcript`; unhandled socket events fall through to `onDebug`
    // with the raw event, typed as TentativeUserTranscript in @elevenlabs/types. The agent's
    // client_events list includes it (buildAgentConfigV2).
    onDebug: (event: unknown) => {
      const e = event as Partial<TentativeUserTranscript> | null;
      if (e?.type !== 'tentative_user_transcript') return;
      const t = e.tentative_user_transcription_event?.user_transcript?.trim();
      if (!t || !hasWords(t)) return;
      setTentativeTranscript(t);
      agentRef.current.extendCommit(SPEECH_UNDO_GRACE_MS);
    },
  });
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  useNativeVoiceSession(conversation.status === 'connected'); // iOS shell: keep screen awake during a session

  const greeting = useCallback((): string => {
    const t = propsRef.current.thread;
    const recent = lastActionLabelRef.current && Date.now() - lastActionLabelRef.current.at < 60_000 ? lastActionLabelRef.current.label : undefined;
    return buildDynamicFirstMessage(t, { isReturningToThread: !!t && visitedThreadsRef.current.has(t.id), previousAction: recent });
  }, []);

  const startSession = useCallback(
    async (firstMessage?: string) => {
      if (!user?.uid) return;
      setError(null);
      setIsInitializing(true);
      try {
        const res = await authedFetch('/api/voice/elevenlabs', {
          method: 'POST',
          body: JSON.stringify({ action: 'get_agent', v2: true, voiceId: voiceModeSettings?.voiceId, speed: voiceModeSettings?.speed, sessionId }),
        });
        const data = (await res.json()) as { agentId?: string; sessionToken?: string; error?: string };
        if (!res.ok || !data.agentId || !data.sessionToken) throw new Error(data.error || 'Failed to initialize voice agent');
        const tz = userTz();
        await conversationRef.current.startSession({
          agentId: data.agentId,
          connectionType: 'webrtc',
          // Voice + speed are baked into the agent config (the server caches one
          // agent per voice/speed); the greeting travels as a dynamic variable.
          dynamicVariables: { uid: user.uid, sessionId, tz, first_message: firstMessage ?? greeting() },
          customLlmExtraBody: { uid: user.uid, sessionId, tz, sessionToken: data.sessionToken, modelId: propsRef.current.voiceAgentModel },
        });
        if (propsRef.current.thread) visitedThreadsRef.current.add(propsRef.current.thread.id);
      } catch (e) {
        setError(`Failed to connect: ${e instanceof Error ? e.message : String(e)}`);
        setIsInitializing(false);
        soundsRef.current.playError();
      }
    },
    [user?.uid, sessionId, voiceModeSettings?.voiceId, voiceModeSettings?.speed, voiceModeSettings?.stability, greeting],
  );

  const endSession = useCallback(async () => {
    soundsRef.current.stopProcessingLoop();
    setTentativeTranscript('');
    setIsPaused(false);
    soundsRef.current.playDisconnect();
    try {
      if (conversationRef.current.status === 'connected') await conversationRef.current.endSession();
    } catch {
      /* already closed */
    }
  }, []);

  const pauseConversation = useCallback(async () => {
    if (conversationRef.current.status !== 'connected') return;
    setIsPaused(true);
    setIsThinking(false);
    setTentativeTranscript('');
    await conversationRef.current.endSession(); // ends the paid session; UI stays "paused"
  }, []);

  const resumeConversation = useCallback(async () => {
    setIsPaused(false);
    await startSession("I'm here. How can I help?");
  }, [startSession]);

  useEffect(() => {
    if (!hasAutoStarted.current && user?.uid) {
      hasAutoStarted.current = true;
      void startSession();
    }
  }, [user?.uid, startSession]);

  useEffect(() => {
    const sounds = soundsRef.current;
    return () => {
      void agentRef.current.commitNow();
      try {
        void conversationRef.current.endSession();
      } catch {
        /* noop */
      }
      sounds.dispose();
    };
  }, []);

  // ── Thread change (no session restart) ──
  // User-initiated (Prev/Next buttons, tapping a thread): PATCH the focus and inject a
  // "Now viewing" note so the brain follows. Server-initiated (a `navigate` event we just
  // applied): the server already moved its focus — only the transcript divider is added.
  useEffect(() => {
    const id = thread?.id;
    if (id === prevThreadIdRef.current) return;
    prevThreadIdRef.current = id;
    const label = thread ? `Now viewing: ${threadHeadline(thread)}` : 'Now viewing: the inbox';
    agentRef.current.addItem({ kind: 'context', text: label });
    setEmailPreviewExpanded(false);
    if (id) visitedThreadsRef.current.add(id);
    const echoKey = id ?? '';
    if (serverNavigatedRef.current.has(echoKey)) {
      serverNavigatedRef.current.delete(echoKey);
      return;
    }
    patchSession({ sessionId, focus: focusOf() })
      .then(() => agentRef.current.runAction('inject_context', { text: label, draft: draftRef.current }))
      .catch((e) => console.warn('[VoiceV2] thread change sync failed', e));
    if (conversationRef.current.status === 'connected') {
      try {
        conversationRef.current.sendContextualUpdate(`[SYSTEM] ${label}. The brain has the details.`);
      } catch {
        /* ignore */
      }
    }
  }, [thread, sessionId, focusOf]);

  // ── Keyboard turn: through ElevenLabs when connected (it speaks the reply), else SSE + read-aloud ──
  const sendTyped = useCallback(async () => {
    const text = typed.trim();
    if (!text) return;
    setTyped('');
    setShowInput(false);
    if (conversationRef.current.status === 'connected' && !isPaused) {
      agentRef.current.addItem({ kind: 'user', text });
      conversationRef.current.sendUserMessage(text);
      return;
    }
    agentRef.current.addItem({ kind: 'user', text });
    const before = new Set(agentRef.current.state.transcript.filter((i) => i.kind === 'assistant').map((i) => i.id));
    await agentRef.current.sendTurn(text);
    const fresh = agentRef.current.state.transcript.filter((i) => i.kind === 'assistant' && !before.has(i.id)).map((i) => i.id);
    if (fresh.length) setOfflineAssistantIds((prev) => new Set([...prev, ...fresh]));
  }, [typed, isPaused]);

  // ── Draft card handlers (server-owned draft) ──
  const [draftBusy, setDraftBusy] = useState<'send' | 'save' | 'discard' | null>(null);
  const draftAction = useCallback(
    async (kind: 'send' | 'save_draft' | 'discard_draft', draft: EmailDraft) => {
      setDraftBusy(kind === 'send' ? 'send' : kind === 'save_draft' ? 'save' : 'discard');
      try {
        await agentRef.current.runAction(kind, { draft });
      } finally {
        setDraftBusy(null);
      }
    },
    [],
  );

  const toggleIncognito = useCallback(() => {
    setIsIncognito((v) => {
      patchSession({ sessionId, incognito: !v }).catch(() => undefined);
      return !v;
    });
  }, [sessionId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [view.transcript.length, tentativeTranscript]);

  // ── Computed status ──
  const isConnected = conversation.status === 'connected';
  const isConnecting = conversation.status === 'connecting' || isInitializing;
  const status: VoiceStatus = isConnecting
    ? 'connecting'
    : isPaused
    ? 'paused'
    : !isConnected
    ? 'disconnected'
    : view.status
    ? 'processing'
    : conversation.isSpeaking
    ? 'speaking'
    : isThinking || view.busy
    ? 'thinking'
    : 'listening';
  const statusLabel = status === 'processing' && view.status ? view.status : STATUS_LABEL[status];
  const sendCountdown = useCountdown(view.pendingSend?.commitAt);
  const actionCountdown = useCountdown(view.lastAction?.undoUntil);
  const lastMessage = thread?.messages[thread.messages.length - 1];
  const senderLabel = lastMessage?.from?.name || lastMessage?.from?.email?.split('@')[0] || '';
  const historyDividerIndex = useMemo(() => (historyCount > 0 && view.transcript.length > historyCount ? historyCount : -1), [historyCount, view.transcript.length]);

  // ============================================================
  // RENDER
  // ============================================================

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.3 }} className="flex flex-col h-full" style={{ background: 'var(--bg-primary)' }}>
      {/* Header: status dot + "Sender — Subject (N)" expandable + close */}
      <div className="flex-shrink-0" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
        <div className="flex items-center px-4 py-2.5">
          <StatusDot status={status} />
          {thread && thread.messages.length > 0 ? (
            <button onClick={() => setEmailPreviewExpanded((v) => !v)} className="flex-1 flex items-center gap-1.5 min-w-0 text-left">
              <span className="text-xs font-medium flex-shrink-0" style={{ color: 'rgb(147, 197, 253)' }}>{senderLabel}</span>
              <span className="text-xs mx-0.5 opacity-30" style={{ color: 'var(--text-muted)' }}>—</span>
              <span className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>{thread.subject || '(No Subject)'}</span>
              {thread.messages.length > 1 && (
                <span className="text-[10px] px-1.5 py-0.5 rounded-full flex-shrink-0" style={{ background: 'rgba(147,197,253,0.1)', color: 'rgba(147,197,253,0.7)' }}>
                  {thread.messages.length}
                </span>
              )}
              <motion.div animate={{ rotate: emailPreviewExpanded ? 180 : 0 }} transition={{ duration: 0.2 }} className="flex-shrink-0 ml-1">
                <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
              </motion.div>
            </button>
          ) : (
            <p className="flex-1 text-xs" style={{ color: 'var(--text-muted)' }}>Voice Mode · v2</p>
          )}
          <button onClick={() => { void endSession(); onExitVoiceMode(); }} className="p-1.5 rounded-lg hover:bg-white/5 transition-colors flex-shrink-0 ml-1" style={{ color: 'var(--text-muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <AnimatePresence>
          {emailPreviewExpanded && thread && thread.messages.length > 0 && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
              <div className="px-4 pb-3 overflow-y-auto space-y-3" style={{ maxHeight: '60vh', borderTop: '1px solid var(--border-subtle)' }}>
                {thread.messages.map((msg, idx) => (
                  <div key={msg.id || idx}>
                    <div className="flex items-center gap-2 mb-1 mt-2">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>{msg.from?.name || msg.from?.email || 'Unknown'}</span>
                      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>{new Date(msg.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
                    </div>
                    <ProfessionalEmailRenderer message={msg} />
                  </div>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Incognito bar */}
      <AnimatePresence>
        {isIncognito && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden flex-shrink-0">
            <div className="px-4 py-1.5 flex items-center justify-center gap-1.5" style={{ background: 'rgba(139,92,246,0.08)', borderBottom: '1px solid rgba(139,92,246,0.15)' }}>
              <Ghost className="w-3 h-3 text-purple-400" />
              <span className="text-[11px] text-purple-400 font-medium">Incognito — conversation won&apos;t be saved</span>
              <button onClick={toggleIncognito} className="ml-1 text-purple-400 hover:text-purple-300"><X className="w-3 h-3" /></button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Error banner */}
      <AnimatePresence>
        {error && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden flex-shrink-0">
            <div className="px-4 py-2 bg-red-500/10 border-b border-red-500/20 flex items-center gap-2">
              <AlertCircle className="w-3.5 h-3.5 text-red-400 flex-shrink-0" />
              <span className="text-xs text-red-300 flex-1">{error}</span>
              <button onClick={() => setError(null)} className="text-red-400 hover:text-red-300"><X className="w-3.5 h-3.5" /></button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Undo-send banner (5 s) */}
      <AnimatePresence>
        {view.pendingSend && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden flex-shrink-0">
            <div className="px-4 py-2 flex items-center gap-2" style={{ background: 'rgba(34,197,94,0.08)', borderBottom: '1px solid rgba(34,197,94,0.2)' }}>
              <Send className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'rgb(74,222,128)' }} />
              <span className="text-xs flex-1 truncate" style={{ color: 'rgb(74,222,128)' }}>Sending to {view.pendingSend.to.join(', ')}…</span>
              <button onClick={() => void agent.runAction('undo_send')} className="flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium" style={{ color: 'rgb(251,191,36)', border: '1px solid rgba(251,191,36,0.4)' }}>
                <RotateCcw className="w-3 h-3" /> Undo {sendCountdown}s
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Action undo banner (archive / snooze / star) */}
      <AnimatePresence>
        {view.lastAction && actionCountdown > 0 && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden flex-shrink-0">
            <div className="px-4 py-1.5 flex items-center gap-2" style={{ background: 'var(--bg-elevated)', borderBottom: '1px solid var(--border-subtle)' }}>
              <span className="text-xs flex-1 truncate" style={{ color: 'var(--text-secondary)' }}>{view.lastAction.label}</span>
              <button onClick={() => void agent.runAction('undo_last')} className="flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium" style={{ color: 'rgb(251,191,36)', border: '1px solid rgba(251,191,36,0.4)' }}>
                <RotateCcw className="w-3 h-3" /> Undo {actionCountdown}s
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Transcript */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5">
        <div className="flex items-center justify-end gap-1 -mt-1 mb-1">
          <button onClick={toggleIncognito} className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] transition-colors" style={{ color: isIncognito ? 'rgb(139,92,246)' : 'var(--text-muted)', background: isIncognito ? 'rgba(139,92,246,0.15)' : 'transparent', opacity: isIncognito ? 1 : 0.6 }} title={isIncognito ? 'Incognito ON' : 'Enable incognito'}>
            <Ghost className="w-3 h-3" />
            {isIncognito && <span>Incognito</span>}
          </button>
        </div>

        {view.transcript.length === 0 && !tentativeTranscript && (
          <div className="flex items-center justify-center h-full">
            <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
              {status === 'listening' ? 'Just start speaking...' : status === 'connecting' ? 'Getting ready...' : 'Voice mode is off'}
            </p>
          </div>
        )}

        {view.transcript.map((item, idx) => (
          <motion.div key={item.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.15 }}>
            {idx === historyDividerIndex && (
              <div className="flex items-center gap-3 py-1.5 w-full mb-2">
                <div className="h-px flex-1" style={{ background: 'var(--border-subtle)', opacity: 0.5 }} />
                <span className="text-[11px] font-medium px-2" style={{ color: 'var(--text-muted)', opacity: 0.7 }}>Now</span>
                <div className="h-px flex-1" style={{ background: 'var(--border-subtle)', opacity: 0.5 }} />
              </div>
            )}
            <TranscriptBubble item={item} dimmed={historyDividerIndex > 0 && idx < historyDividerIndex} readAloud={offlineAssistantIds.has(item.id)} onOpenThread={onNavigateToThread} />
          </motion.div>
        ))}

        {/* Pending batch preview (confirm / cancel go through the session so "undo" works) */}
        {view.batchPreview && (
          <motion.div key={view.batchPreview.batchId} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="max-w-[92%]">
            <AgentBatchPreview preview={view.batchPreview} runAction={agent.runAction} />
          </motion.div>
        )}

        {view.transcript.some((i) => i.kind === 'sent') && view.transcript[view.transcript.length - 1]?.kind === 'sent' && (
          <div className="flex items-center gap-1.5">
            <button onClick={() => onNextEmail?.()} className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium hover:bg-white/5" style={{ color: 'var(--text-muted)', border: '1px solid var(--border-subtle)' }}>
              Next <ArrowRight className="w-3 h-3" />
            </button>
          </div>
        )}

        {isThinking && !isPaused && !tentativeTranscript && !view.status && (
          <div className="flex justify-start">
            <div className="px-3.5 py-2 rounded-2xl border flex items-center gap-1.5" style={{ borderColor: 'rgba(168,85,247,0.2)', background: 'rgba(168,85,247,0.06)' }}>
              {[0, 1, 2].map((i) => (
                <motion.div key={i} className="w-1.5 h-1.5 rounded-full" style={{ background: 'rgb(192,132,252)' }} animate={{ scale: [1, 1.5, 1], opacity: [0.3, 0.8, 0.3] }} transition={{ duration: 0.8, repeat: Infinity, ease: 'easeInOut', delay: i * 0.2 }} />
              ))}
            </div>
          </div>
        )}

        {tentativeTranscript && !isPaused && (
          <div className="flex justify-end">
            <div className="max-w-[85%] px-3 py-1.5 rounded-2xl text-sm border" style={{ borderColor: 'rgba(6,182,212,0.2)', background: 'rgba(6,182,212,0.05)' }}>
              <p className="italic" style={{ color: 'rgba(6,182,212,0.7)' }}>{tentativeTranscript}...</p>
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Docked draft card (server-owned draft; user edits PATCHed back, debounced) */}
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
              onDraftChange={(d) => { draftRef.current = d; agent.onDraftChanged(d); }}
              isSending={draftBusy === 'send'}
              isSaving={draftBusy === 'save'}
              isDeleting={draftBusy === 'discard'}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Controls */}
      <div className="flex-shrink-0 flex items-center px-4 py-3" style={{ borderTop: '1px solid var(--border-subtle)' }}>
        {(isConnected || isPaused) && (
          <>
            <div className="flex items-center gap-2">
              <motion.button whileTap={{ scale: 0.95 }} onClick={isPaused ? () => void resumeConversation() : () => void pauseConversation()} className="p-2.5 rounded-full transition-colors" style={{ background: isPaused ? 'rgba(6,182,212,0.15)' : 'rgba(255,255,255,0.05)', color: isPaused ? 'rgb(6,182,212)' : 'var(--text-secondary)' }} title={isPaused ? 'Resume' : 'Pause'}>
                {isPaused ? <Play className="w-5 h-5" /> : <Pause className="w-5 h-5" />}
              </motion.button>
              {!showInput ? (
                <motion.button whileTap={{ scale: 0.95 }} onClick={() => setShowInput(true)} className="p-2.5 rounded-full transition-colors" style={{ background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)' }} title="Type a message">
                  <Keyboard className="w-5 h-5" />
                </motion.button>
              ) : (
                <div className="flex items-center gap-2 flex-1 max-w-xs">
                  <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void sendTyped()} placeholder="Type a message..." className="flex-1 px-3 py-2 rounded-full text-sm border focus:outline-none focus:ring-1" style={{ background: 'rgba(255,255,255,0.05)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
                  <button onClick={() => void sendTyped()} disabled={!typed.trim()} className="p-2 rounded-full text-white disabled:opacity-30" style={{ background: 'linear-gradient(135deg, rgb(168,85,247), rgb(6,182,212))' }}><Send className="w-4 h-4" /></button>
                  <button onClick={() => { setShowInput(false); setTyped(''); }} className="p-2 rounded-full hover:bg-white/5" style={{ color: 'var(--text-muted)' }}><X className="w-4 h-4" /></button>
                </div>
              )}
            </div>
            <span className="flex-1 text-center text-xs font-medium flex items-center justify-center gap-1.5" style={{ color: STATUS_COLOR[status], opacity: 0.8, transition: 'color 0.5s ease' }}>
              {(status === 'processing' || status === 'thinking') && <Loader2 className="w-3 h-3 animate-spin" />}
              {statusLabel}
            </span>
            <motion.button whileTap={{ scale: 0.95 }} onClick={() => { void endSession(); onExitVoiceMode(); }} className="px-4 py-2 rounded-full text-xs font-medium" style={{ background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }}>
              End
            </motion.button>
          </>
        )}
        {!isConnected && !isConnecting && !isPaused && (
          <motion.button whileTap={{ scale: 0.98 }} onClick={() => void startSession()} className="w-full px-5 py-2.5 rounded-full text-sm font-medium text-white" style={{ background: 'linear-gradient(135deg, rgb(168,85,247), rgb(6,182,212))' }}>
            Reconnect
          </motion.button>
        )}
        {isConnecting && (
          <div className="w-full flex items-center justify-center gap-2 py-2.5">
            <Loader2 className="w-4 h-4 animate-spin text-purple-400" />
            <span className="text-sm text-purple-300">Connecting...</span>
          </div>
        )}
      </div>
    </motion.div>
  );
}
