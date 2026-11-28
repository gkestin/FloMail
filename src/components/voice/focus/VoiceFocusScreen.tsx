'use client';

/**
 * Voice mode, focus design (docs/VOICE-UX.md): one email in focus, the screen
 * as the shared memory of the conversation, the voice setting its pace.
 *
 *   top strip · focus card (header, gist, body, Read row, notes, draft, outcome slot, action bar) · dock
 *   desktop: + rail (Queue, Done, keys)
 *
 * Displayed card ≠ app focus: the reducer's focus moves at once; the card on
 * screen is swapped by the Choreographer at the audio boundary (the ack heard)
 * with exit 180 ms → enter 260 ms; a new input completes a running transition
 * (useAnimate().complete(), L3); reduced motion = cross-fades.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useAnimate, useReducedMotion, type AnimationPlaybackControls } from 'framer-motion';
import type { EmailDraft, EmailThread } from '@/types';
import type { AgentTurnApi } from '@/hooks/useAgentTurn';
import type { AttentionApi } from '@/hooks/useAttention';
import type { UIEvent } from '@/lib/agent/types';
import { matchReflex } from '@/lib/agent/reflex';
import { dismissFailure, DOCK_ALERT_MS, INBOX_CARD, outcomeSlot, RECEIPT_FULL_MS, toGo, type AgentViewState, type OutcomeView } from '@/lib/agent/view-model';
import { RECEIPT_MS } from '@/lib/voice/contract';
import { Choreographer, swapDirection, type CardRef, type Swap, type SwapDirection } from '@/lib/voice/choreographer';
import type { CardAction, ReadingReport } from '@/lib/voice/contract';
import type { VoiceSessionApi } from '@/lib/voice/session';
import type { SnoozeOptionId } from '@/lib/snooze-options';
import { BatchCardContent, EmailCardContent, InboxCardContent, type InboxRow } from './Card';
import { ActionBar, DoneSheet, OutcomeSlot, Rail, TopStrip, type RailItem } from './Chrome';
import { Dock, Transport, type DockView, type RightButton } from './Dock';
import { ReadingView } from './ReadingView';
import { browserHintStorage, HINT_MS, HINT_TEXT, HintBook, type HintId } from './hints';
import { useReading } from './useReading';
import { actionsFor, batchLabels, cardModel, draftForThread, nameForAddress, TOOL_ACTION, type ActionId } from './model';
import s from './focus.module.css';

/**
 * The screen's line to the session that owns it: events of the live turn (arrival
 * order, with the reducer state after each), and two hooks the engine calls —
 * the reader's local control words and its place report for the next turn.
 */
export class EventFeed {
  /** Set by the screen: a control word for the reader (true = consumed). */
  localCommand: ((text: string) => boolean) | null = null;
  /** Set by the screen: where the reader of the email on screen is (voice.reading). */
  readingReport: (() => ReadingReport | null) | null = null;
  private listeners = new Set<(event: UIEvent, state: AgentViewState) => void>();
  emit(event: UIEvent, state: AgentViewState): void {
    for (const fn of [...this.listeners]) fn(event, state);
  }
  subscribe(fn: (event: UIEvent, state: AgentViewState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

/** A failed card action is re-sent once, automatically, after this (§7.9)… */
export const AUTO_RETRY_MS = 3000;
/** …or, when the user is talking / the agent busy then, as soon as it is quiet (checked this often). */
const AUTO_RETRY_POLL_MS = 400;
/** A retry still not sent after this (a long conversation in between) is left to the Retry button. */
const AUTO_RETRY_GIVE_UP_MS = 60_000;
/** Z with nothing on screen to undo. */
export const NOTHING_TO_UNDO = 'Nothing to undo';
/** A pressed button lets go if nothing came back. */
const PRESS_MAX_MS = 6000;

const EXIT_EASE: [number, number, number, number] = [0.3, 0, 0.8, 0.15];
const ENTER_EASE: [number, number, number, number] = [0.05, 0.7, 0.1, 1];
const EXIT: Record<SwapDirection, Record<string, number>> = {
  up: { y: -28, x: 0, opacity: 0 },
  left: { x: -40, y: 0, opacity: 0 },
  right: { x: 40, y: 0, opacity: 0 },
  undo: { x: 40, y: 0, opacity: 0 },
  fade: { opacity: 0 },
};
const ENTER_FROM: Record<SwapDirection, Record<string, number>> = {
  up: { y: 18, x: 0, opacity: 0 },
  left: { x: 40, y: 0, opacity: 0 },
  right: { x: -40, y: 0, opacity: 0 },
  undo: { y: -28, x: 0, opacity: 0 },
  fade: { x: 0, y: 0, opacity: 0 },
};

export interface VoiceFocusScreenProps {
  agent: AgentTurnApi;
  session: VoiceSessionApi;
  attention: AttentionApi;
  feed: EventFeed;
  /** The email shown before the server's first `focus` (the one voice mode was opened on). */
  initialThreadId?: string | null;
  /** Full thread data the app holds for an id (its open thread, its cache). */
  threadFor: (id: string) => EmailThread | undefined;
  /** The client's list (rail / inbox fallbacks). */
  list: EmailThread[];
  speed: number;
  /** Desktop layout (≥ 1024 px): rail on, done count only there. */
  desktop: boolean;
  /** Setting "Tap opens and reads aloud" (§4.3). */
  tapReads?: boolean;
  /** The user opened an email by hand (rail, inbox row, Done list). */
  onOpenThread: (threadId: string) => void;
  onExit: () => void;
  /** Undo of a pending send: its fast path (/api/agent/action undo_send), never a card_action turn. */
  onUndoSend: () => void;
  /** The batch card's answer (confirm_batch with the emails left in, or cancel_batch). */
  onBatch: (kind: 'confirm_batch' | 'cancel_batch', batchId: string, threadIds?: string[]) => void;
  /** The card on screen changed (sent as voice.displayedThreadId). */
  onDisplayed: (threadId: string | null) => void;
  onEditPreference?: () => void;
}

export function VoiceFocusScreen(props: VoiceFocusScreenProps) {
  const { agent, session, attention, feed } = props;
  const view = agent.state;
  const reduced = !!useReducedMotion();
  const [shown, setShown] = useState<CardRef | undefined>(undefined);
  const [shownFocus, setShownFocus] = useState(view.focus);
  const [scope, animate] = useAnimate<HTMLDivElement>();
  const animateEl = animate as unknown as (el: Element, keyframes: Record<string, number>, options: { duration: number; ease?: [number, number, number, number] }) => AnimationPlaybackControls;
  const running = useRef<AnimationPlaybackControls | null>(null);
  const fast = useRef(false);
  const swapSeq = useRef(0);
  const stateRef = useRef(view);
  stateRef.current = view;
  const propsRef = useRef(props);
  propsRef.current = props;
  const [doneOpen, setDoneOpen] = useState(false);
  const [inputOpen, setInputOpen] = useState(false);
  const [pressed, setPressed] = useState<{ id: ActionId; at: number; threadId: string | null } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // ── choreography ──────────────────────────────────────────────────────────
  const commit = useCallback(
    (to: CardRef) => {
      setShown(to);
      setShownFocus(stateRef.current.focus);
      propsRef.current.onDisplayed(to);
      attention.boundary();
      setPressed(null);
    },
    [attention],
  );

  /** A swap whose exit animation is running: its card is committed when it ends, or at once by new input. */
  const pendingCommit = useRef<{ seq: number; to: CardRef } | null>(null);
  const settleCard = useCallback((el: HTMLDivElement) => {
    const heading = el.querySelector<HTMLElement>('[data-voice-heading]');
    heading?.focus({ preventScroll: true });
    el.querySelector('[data-scroll]')?.scrollTo({ top: 0 });
  }, []);

  const performSwap = useCallback(
    async (swap: Swap) => {
      const seq = ++swapSeq.current;
      running.current?.complete();
      pendingCommit.current = null;
      const el = scope.current;
      if (!el || swap.from === undefined) {
        commit(swap.to);
        return;
      }
      if (fast.current) {
        // New input completes the transition: the card is the new one NOW, so the input acts on it (L3, m9).
        flushSync(() => commit(swap.to));
        settleCard(el);
        running.current = null;
        await animateEl(el, { x: 0, y: 0, opacity: 1 }, { duration: 0 });
        return;
      }
      const dir = reduced ? 'fade' : swap.direction;
      const tapFade = swap.direction === 'fade';
      pendingCommit.current = { seq, to: swap.to };
      running.current = animateEl(el, EXIT[dir], { duration: reduced ? 0.075 : tapFade ? 0.1 : 0.18, ease: EXIT_EASE });
      await running.current;
      if (seq !== swapSeq.current) return;
      // Committed already when an input completed the exit (completeTransition).
      if (pendingCommit.current?.seq === seq) {
        pendingCommit.current = null;
        flushSync(() => commit(swap.to));
      }
      settleCard(el);
      if (seq !== swapSeq.current) return;
      await animateEl(el, ENTER_FROM[dir], { duration: 0 });
      running.current = animateEl(el, { x: 0, y: 0, opacity: 1 }, { duration: fast.current ? 0 : reduced ? 0.075 : tapFade ? 0.1 : 0.26, ease: ENTER_EASE });
      await running.current;
      if (seq === swapSeq.current) running.current = null;
    },
    [animateEl, commit, reduced, scope, settleCard],
  );
  const performRef = useRef(performSwap);
  performRef.current = performSwap;

  const choreo = useMemo(
    () =>
      new Choreographer({
        setTimer: (fn, ms) => {
          const t = setTimeout(fn, ms);
          return () => clearTimeout(t);
        },
        onSwap: (swap) => void performRef.current(swap),
      }),
    [],
  );
  useEffect(() => () => choreo.dispose(), [choreo]);

  /**
   * L3: a key or tap first completes any running transition — a waiting swap and an
   * exit in progress are committed synchronously — then acts on the card now displayed
   * (so voice.displayedThreadId of the turn it sends is that card, m9).
   */
  const completeTransition = useCallback(() => {
    fast.current = true;
    choreo.flush();
    running.current?.complete();
    const waiting = pendingCommit.current;
    if (waiting) {
      pendingCommit.current = null;
      flushSync(() => commit(waiting.to));
    }
    setTimeout(() => {
      fast.current = false;
    }, 0);
  }, [choreo, commit]);

  // The first card: the email voice mode was opened on (the server's first focus confirms or moves it).
  useEffect(() => {
    if (choreo.displayed === undefined) choreo.target(props.initialThreadId ?? stateRef.current.voice.focusThreadId ?? null, 'fade');
  }, [choreo, props.initialThreadId]);

  useEffect(
    () =>
      feed.subscribe((event, state) => {
        if (event.type === 'speak' && event.kind === 'ack') choreo.ack();
        else if (event.type === 'focus' || (event.type === 'navigate' && (event.target.kind === 'thread' || event.target.kind === 'inbox'))) {
          const to = state.voice.focusThreadId;
          choreo.target(to, swapDirection(choreo.displayed, to, state));
          // Same card, fresher queue ("N to go"); a card still waiting to be swapped keeps its own.
          if (choreo.displayed === to && !choreo.waiting) setShownFocus(state.focus);
        } else if (event.type === 'attention') attention.set(event.mode);
      }),
    [feed, choreo, attention],
  );
  useEffect(() => session.engine?.onBoundary((b) => choreo.boundary(b)), [session.engine, choreo]);

  // ── reading (§7.5–7.6) ────────────────────────────────────────────────────
  const reading = useReading({ session, feed, view, displayed: shown ?? null, desktop: props.desktop });
  const readingRef = useRef(reading);
  readingRef.current = reading;

  // ── one-time hints in the status line (§13) ──────────────────────────────
  const hintBook = useMemo(() => new HintBook(browserHintStorage()), []);
  // A hint waits for the dock to be idle (listening; the read hint: reading), then stays HINT_MS.
  const [hint, setHint] = useState<{ id: HintId; until: number | null } | null>(null);
  const showHint = useCallback(
    (id: HintId) => {
      if (!hintBook.take(id)) return;
      setHint({ id, until: null });
    },
    [hintBook],
  );
  const hintVisible = !!hint && (hint.id === 'read' ? reading.playing : session.state === 'listening' && !session.muted);
  useEffect(() => {
    if (!hint) return;
    if (hint.until === null) {
      if (hintVisible) setHint({ ...hint, until: Date.now() + HINT_MS });
      return;
    }
    const timer = setTimeout(() => setHint(null), Math.max(0, hint.until - Date.now()));
    return () => clearTimeout(timer);
  }, [hint, hintVisible]);
  useEffect(() => {
    if (reading.playing) showHint('read');
  }, [reading.playing, showHint]);
  const lastReceipt = view.voice.receipt;
  useEffect(() => {
    if (lastReceipt?.kind === 'action' && lastReceipt.action === 'archive') showHint('undo');
  }, [lastReceipt, showHint]);
  const handledCount = view.voice.done.filter((d) => !d.undone).length;
  useEffect(() => {
    if (handledCount >= 3) showHint('snooze');
  }, [handledCount, showHint]);

  // ── the keyboard on a phone (edge 22): the dock rides above it, the action bar steps aside ──
  const [keyboard, setKeyboard] = useState<{ height: number; top: number } | null>(null);
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv || !inputOpen) {
      setKeyboard(null);
      return;
    }
    const update = (): void => {
      const open = vv.height < window.innerHeight - 120;
      setKeyboard(open ? { height: Math.round(vv.height), top: Math.round(vv.offsetTop) } : null);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [inputOpen]);

  // ── receipts (RECEIPT_MS timer), automatic retry ─────────────────────────
  // Receipts are timed by the screen from their ONSET on screen (below), not from the event; `now` re-renders.
  void now;
  const outcomeRaw = outcomeSlot(view, view.voice.receipt?.at ?? Date.now());
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), 0);
    return () => clearTimeout(timer);
  }, [view.voice.receipt]);
  const failure = view.voice.failures[view.voice.failures.length - 1];
  // One automatic retry per failure (§7.9, M1): AUTO_RETRY_MS after it, and only while nothing is going on —
  // it never cuts the user or the agent off (no reset, no interrupt); a failure over by then is not retried.
  const retried = useRef(new Set<string>());
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const autoRetryIds = view.voice.failures
    .filter((f) => f.retry && f.attempts === 1 && !retried.current.has(f.id))
    .map((f) => f.id)
    .join(' ');
  useEffect(() => {
    if (!autoRetryIds) return;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    for (const id of autoRetryIds.split(' ')) {
      const due = Date.now() + AUTO_RETRY_MS;
      const attempt = (): void => {
        timers.delete(id);
        const f = stateRef.current.voice.failures.find((x) => x.id === id);
        if (!f?.retry || retried.current.has(id) || Date.now() - due > AUTO_RETRY_GIVE_UP_MS) return;
        if (sessionRef.current.retryAction({ ...f.retry, retry: true })) {
          retried.current.add(id);
          return;
        }
        timers.set(id, setTimeout(attempt, AUTO_RETRY_POLL_MS));
      };
      timers.set(id, setTimeout(attempt, AUTO_RETRY_MS));
    }
    return () => timers.forEach((t) => clearTimeout(t));
  }, [autoRetryIds]);

  // The receipt of an action that takes the displayed email away has its onset with the swap (§7.1);
  // its 1 s of full salience and its RECEIPT_MS count from that onset.
  const onsets = useRef(new Map<string, number>());
  let outcome: OutcomeView | null =
    outcomeRaw?.type === 'receipt' && outcomeRaw.receipt.kind === 'action' && shown && outcomeRaw.receipt.threadIds.includes(shown) && view.voice.cards[shown]?.handled ? null : outcomeRaw;
  if (outcome?.type === 'receipt') {
    const id = outcome.receipt.id;
    if (!onsets.current.has(id)) onsets.current.set(id, Date.now());
    const onset = onsets.current.get(id) as number;
    const age = Date.now() - onset;
    outcome = age >= RECEIPT_MS ? null : { ...outcome, dim: age >= RECEIPT_FULL_MS, expiresAt: onset + RECEIPT_MS };
  }
  const receiptTimer = outcome?.type === 'receipt' ? (outcome.dim ? outcome.expiresAt : outcome.expiresAt - RECEIPT_MS + RECEIPT_FULL_MS) : null;
  useEffect(() => {
    if (receiptTimer === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(10, receiptTimer - Date.now() + 5));
    return () => clearTimeout(timer);
  }, [receiptTimer]);

  // ── pressed state (L4): taps at once; exact spoken commands through the pure reflex matcher ──
  const lastUser = [...view.transcript].reverse().find((it) => it.kind === 'user' && !it.interim);
  const lastUserId = lastUser?.id;
  useEffect(() => {
    if (!lastUser || lastUser.kind !== 'user') return;
    const st = stateRef.current;
    const action = matchReflex(lastUser.text, { hasThread: !!shown, hasDraft: !!st.draft, sendPending: !!st.pendingSend, batchPending: !!st.batchPreview });
    const id = action?.kind === 'tool' ? TOOL_ACTION[action.tool] : undefined;
    if (id) setPressed({ id, at: Date.now(), threadId: shown ?? null });
    // Only when a new final utterance arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastUserId]);
  useEffect(() => {
    if (!pressed) return;
    const timer = setTimeout(() => setPressed(null), PRESS_MAX_MS);
    return () => clearTimeout(timer);
  }, [pressed]);
  useEffect(() => {
    // The outcome is in (receipt / failure / the turn ended): the button lets go.
    if (session.state === 'listening' && !view.busy) setPressed(null);
  }, [session.state, view.busy, view.voice.receipt, view.voice.failures.length]);

  // ── what is on screen ─────────────────────────────────────────────────────
  const listById = useMemo(() => new Map(props.list.map((t) => [t.id, t])), [props.list]);
  const threadId = shown ?? null;
  const card = threadId ? view.voice.cards[threadId] ?? null : null;
  const model = threadId ? cardModel(threadId, card, props.threadFor(threadId), listById.get(threadId)) : null;
  // While a send waits in its undo window the draft stays on its card, dimmed (§7.7); the reducer has let it go.
  const lastDraft = useRef<EmailDraft | null>(null);
  if (view.draft) lastDraft.current = view.draft;
  const sending = !!view.pendingSend && (!view.pendingSend.threadId || view.pendingSend.threadId === threadId);
  const draft = threadId ? draftForThread(view.draft ?? (sending ? lastDraft.current : null), threadId) : null;
  const handled = new Set(shownFocus?.handled ?? []);
  const readerSnap = threadId && reading.openFor === threadId ? reading.snapshot(threadId) : null;
  // The batch card (M8): while the brain's preview waits for an answer it is the card.
  const batch = view.batchPreview;
  const [batchOut, setBatchOut] = useState<{ batchId: string; ids: Set<string> } | null>(null);
  const excluded = useMemo(() => {
    if (!batch) return new Set<string>();
    if (batchOut?.batchId === batch.batchId) return batchOut.ids;
    return new Set(batch.items.filter((i) => !i.selected).map((i) => i.threadId));
  }, [batch, batchOut]);
  const batchOutRef = useRef(excluded);
  batchOutRef.current = excluded;
  const batchCount = batch ? batch.items.length - batch.items.filter((i) => excluded.has(i.threadId)).length : 0;
  const batchText = batch ? batchLabels(batch.action, batchCount) : null;
  const toggleBatchRow = useCallback(
    (id: string) => {
      if (!batch) return;
      const ids = new Set(excluded);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      setBatchOut({ batchId: batch.batchId, ids });
    },
    [batch, excluded],
  );
  const actionSet = actionsFor(
    batch
      ? { kind: 'batch' }
      : threadId && model
        ? { kind: 'email', category: model.category, hasUnsubscribe: model.hasUnsubscribe, inInbox: model.inInbox, starred: model.starred, draft: !!draft && !sending, sending, reading: !!readerSnap }
        : { kind: 'inbox' },
  );

  const known = useMemo(
    () => [
      ...Object.values(view.voice.cards).flatMap((c) => (c.header ? [c.header.from] : [])),
      ...props.list.flatMap((t) => t.messages.map((m) => m.from)),
    ],
    [view.voice.cards, props.list],
  );
  const nameFor = useCallback((address: string) => nameForAddress(address, known), [known]);
  const inboxRows: InboxRow[] = useMemo(() => {
    if (view.brief) {
      return view.brief.items
        .filter((i) => i.category === 'needs_you' && !handled.has(i.threadId))
        .slice(0, 6)
        .map((i) => ({ threadId: i.threadId, name: i.from.replace(/<.*>/, '').trim() || i.from, why: i.reason }));
    }
    const ids = shownFocus?.queue?.length ? shownFocus.queue : props.list.map((t) => t.id);
    return ids
      .filter((id) => !handled.has(id))
      .slice(0, 6)
      .map((id) => {
        const h = view.voice.cards[id]?.header;
        const t = listById.get(id);
        const last = t?.messages[t.messages.length - 1];
        return { threadId: id, name: h ? h.from.name || h.from.email : last?.from?.name || last?.from?.email || 'Email', why: h?.subject ?? t?.subject ?? '', email: h?.from.email ?? last?.from?.email };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.brief, shownFocus, props.list, view.voice.cards]);

  const railItems: RailItem[] = useMemo(() => {
    const ids = view.focus?.queue?.length ? view.focus.queue : props.list.map((t) => t.id);
    const done = new Set(view.focus?.handled ?? []);
    return ids.map((id) => {
      const h = view.voice.cards[id]?.header;
      const t = listById.get(id);
      const last = t?.messages[t.messages.length - 1];
      return { threadId: id, name: h ? h.from.name || h.from.email : last?.from?.name || last?.from?.email || 'Email', subject: h?.subject ?? t?.subject ?? '', handled: done.has(id) };
    });
  }, [view.focus, props.list, view.voice.cards, listById]);

  // ── actions ───────────────────────────────────────────────────────────────
  const card_ = useCallback(
    (action: CardAction) => {
      completeTransition();
      session.cardAction(action);
    },
    [completeTransition, session],
  );
  const openThread = useCallback(
    (id: string) => {
      completeTransition();
      choreo.target(id, 'fade', { immediate: true });
      propsRef.current.onOpenThread(id);
    },
    [choreo, completeTransition],
  );
  const act = useCallback(
    (id: ActionId) => {
      completeTransition();
      const tid = choreo.displayed ?? null;
      setPressed({ id, at: Date.now(), threadId: tid });
      const st = stateRef.current;
      switch (id) {
        case 'read':
          if (!tid) break;
          // Open with a place: go on from it (no server turn). Open: pause / go on.
          if (readingRef.current.openFor === tid) readingRef.current.toggle();
          else if (readingRef.current.continueLabel(tid)) readingRef.current.continueReading(tid);
          else session.cardAction({ kind: 'read', threadId: tid });
          break;
        case 'archive':
        case 'star':
        case 'unstar':
        case 'move_to_inbox':
          if (tid) session.cardAction({ kind: id, threadId: tid });
          break;
        case 'reply':
          session.sendText('Reply to this one.');
          break;
        case 'summary':
          session.sendText('Summarize this email.');
          break;
        case 'unsubscribe':
          session.sendText('Unsubscribe me from these.');
          break;
        case 'send':
        case 'discard': {
          // Card actions after C0.1 (M5): a turn under the session lock, acked by the server (earcon "sent").
          const on = st.draft?.threadId ?? tid;
          if (st.draft && on) session.cardAction({ kind: id === 'send' ? 'send' : 'discard_draft', threadId: on });
          break;
        }
        case 'batch_confirm':
        case 'batch_cancel': {
          const batch = st.batchPreview;
          if (!batch) break;
          if (id === 'batch_cancel') propsRef.current.onBatch('cancel_batch', batch.batchId);
          else propsRef.current.onBatch('confirm_batch', batch.batchId, batch.items.filter((i) => !batchOutRef.current.has(i.threadId)).map((i) => i.threadId));
          break;
        }
        case 'edit':
        case 'search':
          setInputOpen(true);
          break;
        case 'start':
          session.sendText("Let's start.");
          break;
        case 'cleanup':
          session.sendText('Clean up the noise.');
          break;
        case 'waiting':
          session.sendText('What am I waiting on?');
          break;
        default:
          break;
      }
    },
    [choreo, completeTransition, session],
  );
  const snooze = useCallback(
    (option: SnoozeOptionId) => {
      const tid = choreo.displayed;
      if (!tid) return;
      setPressed({ id: 'snooze', at: Date.now(), threadId: tid });
      card_({ kind: 'snooze', threadId: tid, option });
    },
    [card_, choreo],
  );
  const step = useCallback(
    (kind: 'skip' | 'previous') => {
      const tid = choreo.displayed;
      if (tid) card_({ kind, threadId: tid });
    },
    [card_, choreo],
  );
  const undoLatest = useCallback(
    (undoId?: string) => {
      const st = stateRef.current;
      // While a send waits in its undo window, "undo" is always the send's (§7.7, B1) — its fast path.
      if (st.pendingSend) {
        completeTransition();
        propsRef.current.onUndoSend();
        return;
      }
      const tid = choreo.displayed ?? st.voice.receipt?.threadIds[0] ?? st.voice.done.filter((d) => !d.undone).at(-1)?.threadId;
      if (!tid) {
        // Nothing on screen and nothing done: no request (a card action needs its email, m6).
        agent.dispatch({ type: 'notice', text: NOTHING_TO_UNDO });
        return;
      }
      card_({ kind: 'undo', threadId: tid, ...(undoId ? { undoId } : {}) });
    },
    [agent, card_, choreo, completeTransition],
  );
  const onRight = useCallback(
    (button: RightButton) => {
      if (button === 'mic') session.setMuted(true);
      else if (button === 'muted') session.setMuted(false);
      else session.tap(); // ■ stops / cancels; ▶ resumes; blocked retries the mic
    },
    [session],
  );

  // Keys (desktop §3): E archive · R reply · S snooze · Space read · J/K next/previous · Z undo · Esc stop · / type.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable))) return;
      const key = e.key.toLowerCase();
      const map: Record<string, () => void> = {
        e: () => act('archive'),
        r: () => act('reply'),
        s: () => (document.querySelector('[data-testid="vf-action-snooze"]') as HTMLButtonElement | null)?.click(),
        ' ': () => act('read'),
        j: () => step('skip'),
        k: () => step('previous'),
        z: () => undoLatest(),
        escape: () => {
          completeTransition();
          const st = session.state;
          if (st === 'speaking' || st === 'thinking' || st === 'acting') session.tap();
        },
        '/': () => setInputOpen(true),
      };
      const fn = map[key];
      if (!fn) return;
      e.preventDefault();
      fn();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [act, step, undoLatest, completeTransition, session]);

  // ── dock ──────────────────────────────────────────────────────────────────
  // A non-action error is the dock's caption for DOCK_ALERT_MS (M7), then gone.
  const alert = view.voice.alert;
  const alertShown = !!alert && Date.now() - alert.at < DOCK_ALERT_MS;
  const alertAt = alert?.at ?? null;
  useEffect(() => {
    if (alertAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, alertAt + DOCK_ALERT_MS - Date.now()) + 10);
    return () => clearTimeout(timer);
  }, [alertAt]);
  const live = view.liveUserId ? view.transcript.find((i) => i.id === view.liveUserId) : null;
  const dockView: DockView = {
    state: session.state,
    muted: session.muted,
    needsGesture: session.needsGesture,
    error: session.error,
    activity: view.status,
    live: live && live.kind === 'user' ? live.text : null,
    final: lastUser && lastUser.kind === 'user' && (session.state === 'thinking' || session.state === 'acting') ? lastUser.text : null,
    ephemeral: view.voice.ephemeral,
    alert: alertShown ? view.voice.alert : null,
    hint: view.voice.notice && Date.now() - view.voice.notice.at < 6000 ? view.voice.notice.text : hint && hintVisible && hint.id !== 'read' ? HINT_TEXT[hint.id] : null,
  };
  const readingStatus = reading.status && hint?.id === 'read' && hintVisible ? { ...reading.status, text: HINT_TEXT.read } : reading.status;

  const doneCount = view.voice.done.filter((d) => !d.undone).length;
  const togo = threadId ? toGo(shownFocus) : null;
  const queueLen = shownFocus?.queue?.length ?? 0;
  const atIndex = threadId && shownFocus ? shownFocus.queue.indexOf(threadId) : -1;

  return (
    <div
      className={s.root}
      data-testid="voice-focus"
      data-displayed={threadId ?? INBOX_CARD}
      data-attention={attention.mode}
      data-keyboard={keyboard ? '1' : '0'}
      style={keyboard ? { position: 'fixed', left: 0, right: 0, top: keyboard.top, height: keyboard.height, zIndex: 50 } : undefined}
    >
      {props.desktop && <Rail items={railItems} current={threadId} doneCount={doneCount} onOpen={openThread} onDone={() => setDoneOpen(true)} />}
      <div className={s.main}>
        <div className={s.col}>
          <TopStrip
            toGo={togo}
            inboxLabel={`${toGo(shownFocus) || inboxRows.length} in inbox`}
            attention={attention.mode}
            doneCount={doneCount}
            desktop={props.desktop}
            canPrevious={atIndex > 0}
            canSkip={togo !== null && togo > 0}
            onPrevious={() => step('previous')}
            onSkip={() => step('skip')}
            onToggleAttention={attention.toggle}
            onDone={() => setDoneOpen(true)}
            onEnd={props.onExit}
          />
          <div className={s.cardwrap}>
            <div className={s.card} data-testid="vf-card" data-thread-id={threadId ?? ''}>
              <div className={s.stage} ref={scope}>
                {batch && batchText ? (
                  <div className={s.scroll} data-scroll="1">
                    <BatchCardContent title={batchText.title} items={batch.items} excluded={excluded} onToggle={toggleBatchRow} />
                  </div>
                ) : model && readerSnap && threadId ? (
                  <ReadingView
                    model={model}
                    reader={reading.reader(threadId) as NonNullable<ReturnType<typeof reading.reader>>}
                    snapshot={readerSnap}
                    reveals={session.reveals}
                    exact={session.tts === 'elevenlabs'}
                    asides={reading.asides(threadId, card?.notes ?? [])}
                    notesCount={card?.notes.length ?? 0}
                    onCollapse={reading.collapse}
                  />
                ) : (
                <div className={s.scroll} data-scroll="1">
                  {model ? (
                    <EmailCardContent
                      model={model}
                      card={card}
                      draft={draft}
                      sending={sending}
                      reveals={session.reveals}
                      speed={props.speed}
                      onRead={() => act('read')}
                      onBodyTap={props.tapReads === false ? undefined : () => act('read')}
                      continueLabel={threadId ? reading.continueLabel(threadId) : null}
                      onMoveToInbox={() => act('move_to_inbox')}
                      nameFor={nameFor}
                    />
                  ) : (
                    <InboxCardContent brief={view.brief} rows={inboxRows} total={inboxRows.length} onOpen={openThread} />
                  )}
                </div>
                )}
              </div>
              <OutcomeSlot
                outcome={outcome}
                onUndo={(undoId) => undoLatest(undoId)}
                onUndoSend={props.onUndoSend}
                onRetry={() => {
                  if (!failure?.retry) return;
                  retried.current.add(failure.id);
                  card_({ ...failure.retry, retry: true });
                }}
                onDismiss={(id) => agent.update((st) => dismissFailure(st, id))}
                onEditPreference={() => props.onEditPreference?.()}
                nameFor={nameFor}
              />
              {!keyboard && (
              <ActionBar
                set={actionSet}
                pressed={pressed && pressed.threadId === threadId ? pressed.id : null}
                pressedAt={pressed?.at ?? 0}
                onAction={act}
                onSnooze={snooze}
                waitingCount={view.brief?.waitingOn?.length}
                batchLabel={batchText?.primary}
              />
              )}
            </div>
          </div>
          <Dock
            view={dockView}
            reveals={session.reveals}
            onLevel={session.onLevel}
            onRight={onRight}
            onSendText={session.sendText}
            onTyping={session.typing}
            inputOpen={inputOpen}
            onInputOpen={setInputOpen}
            transport={readerSnap ? <Transport speed={reading.speed} playing={reading.playing} onSpeed={reading.cycleSpeed} onBack={reading.back} onToggle={reading.toggle} onForward={reading.forward} /> : undefined}
            readingStatus={readerSnap ? readingStatus : null}
            readingPlays={!!readerSnap && reading.playing}
          />
        </div>
      </div>
      {doneOpen && (
        <DoneSheet
          done={view.voice.done}
          transcript={view.transcript}
          onUndo={(d) => {
            setDoneOpen(false);
            card_({ kind: 'undo', threadId: d.threadId, ...(d.undo ? { undoId: d.undo.id } : {}) });
          }}
          onReopen={(id) => {
            setDoneOpen(false);
            openThread(id);
          }}
          onClose={() => setDoneOpen(false)}
        />
      )}
    </div>
  );
}
