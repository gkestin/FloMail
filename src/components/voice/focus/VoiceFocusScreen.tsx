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
import {
  addSpokenLine,
  declineOffer,
  dismissFailure,
  dismissSheet,
  DOCK_ALERT_MS,
  INBOX_CARD,
  isEmailRef,
  newerPending,
  offerPrimary,
  outcomeSlot,
  PAGE_REF,
  RECEIPT_FULL_MS,
  RESULTS_REF,
  sheetToNote,
  toGo,
  type AgentViewState,
  type OutcomeView,
} from '@/lib/agent/view-model';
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
import { actionsFor, batchLabels, cardModel, draftForThread, nameForAddress, pageCardModel, readDuration, TOOL_ACTION, type ActionId } from './model';
import { AnswerSheet, needsYouCount, PageCardContent, ResultsCardContent, ToolsContext, useSpeakingRow, type ToolsApi } from './Tools';
import { firstPlace } from '@/lib/agent/read-plan';
import { BACK_TO_EMAIL } from '@/lib/voice/reader';
import { pinned, type LaneItem, type LaneRef, type MailChip } from '@/lib/agent/lane';
import { useReveal } from '@/lib/voice/session';
import { Lane, OutcomeRows, type LaneApi, type OutcomeHandlers } from './Lane';
import { ConversationStage, EmailStage, IdentityCard, ReplyingCard, SummaryBlock, type Affordances, type NameTint } from './Stage';
import { EmailBody } from './EmailBody';
import { askedAfterSummary, conversationLines, earlierTalk, hasTalk, returnOf, stageView, summaryOf, type Return } from '@/lib/voice/stage';
import { DraftDocument, PlanBody, SendingFooter } from './Document';
import { useLaneOpen, useLiveDim } from './useLive';
import { avatarColor } from './model';
import s from './focus.module.css';
import s2 from './v2.module.css';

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
  /** Set by the v2 screen: the AI summary sentence last heard or tapped (voice.summarySentence, VOICE-UX-V2 §12.7.1). */
  summarySentence: (() => { threadId: string; sentence: number } | null) | null = null;
  /** Set by the v2 screen: "show me the email" / "back to the summary" — what the stage shows (true = consumed). */
  stageCommand: ((text: string) => boolean) | null = null;
  private listeners = new Set<(event: UIEvent, state: AgentViewState) => void>();
  emit(event: UIEvent, state: AgentViewState): void {
    for (const fn of [...this.listeners]) fn(event, state);
  }
  subscribe(fn: (event: UIEvent, state: AgentViewState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

/** A tool run is still out (the status line keeps its label while its spoken status plays). */
function toolRunning(view: AgentViewState): boolean {
  for (let i = view.transcript.length - 1, n = 0; i >= 0 && n < 12; i -= 1, n += 1) {
    const it = view.transcript[i];
    if (it.kind === 'tool' && it.status === 'running') return true;
  }
  return false;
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
  /**
   * The card on screen changed: an email's threadId (sent as voice.displayedThreadId), the
   * results card `results:<id>`, the page card `page:<ref>`, or null (the inbox).
   */
  onDisplayed: (ref: string | null) => void;
  onEditPreference?: () => void;
  /**
   * Voice mode v2 (docs/VOICE-UX-V2.md, setting `voiceUiV2`): the email is a document (the
   * sender's content only), the conversation lives in its own labelled lane.
   */
  v2?: boolean;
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
    if (choreo.displayed === undefined) choreo.target(props.initialThreadId ?? stateRef.current.voice.focusCard ?? null, 'fade');
  }, [choreo, props.initialThreadId]);

  useEffect(
    () =>
      feed.subscribe((event, state) => {
        if (event.type === 'speak' && event.kind === 'ack') choreo.ack();
        else if (event.type === 'focus' || (event.type === 'navigate' && (event.target.kind === 'thread' || event.target.kind === 'inbox'))) {
          // The app focus' card: an email, the results card or the page card (VOICE-TOOLS §14.2).
          const to = state.voice.focusCard;
          choreo.target(to, swapDirection(choreo.displayed, to, state));
          // Same card, fresher queue ("N to go"); a card still waiting to be swapped keeps its own.
          if (choreo.displayed === to && !choreo.waiting) setShownFocus(state.focus);
        } else if (event.type === 'attention') attention.set(event.mode);
      }),
    [feed, choreo, attention],
  );
  useEffect(() => session.engine?.onBoundary((b) => choreo.boundary(b)), [session.engine, choreo]);

  // ── reading (§7.5–7.6) ────────────────────────────────────────────────────
  // v2: whether an answer mid-read asked something is read from the lane (§5), not from card notes.
  const answerSince = useCallback((_threadId: string, at: number): string | null => {
    const st = stateRef.current;
    const line = [...st.voice.lane].reverse().find((x) => x.kind === 'assistant' && x.at >= at);
    if (!line || line.kind !== 'assistant') return null;
    const item = st.transcript.find((t) => t.id === line.key);
    return item && (item.kind === 'assistant' || item.kind === 'summary') ? item.text : null;
  }, []);
  const reading = useReading({ session, feed, view, displayed: shown ?? null, desktop: props.desktop, answerSince: props.v2 ? answerSince : undefined });
  const readingRef = useRef(reading);
  readingRef.current = reading;
  // While a read is open, a web answer goes beside it, not over it (VOICE-TOOLS §13.8): the sheet becomes its aside.
  const sheetKey = view.voice.sheet?.key;
  useEffect(() => {
    const open = reading.openFor;
    if (!sheetKey || !open || props.v2) return;
    agent.update((st) => sheetToNote(st, open));
  }, [sheetKey, reading.openFor, agent, props.v2]);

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
    const action = matchReflex(lastUser.text, { hasThread: isEmailRef(shown), hasDraft: !!st.draft, sendPending: !!st.pendingSend, batchPending: !!st.batchPreview });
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
  // The card on screen: an email (threadId), the results card, the page card, or the inbox.
  const threadId = isEmailRef(shown) ? shown : null;
  const resultsShown = shown?.startsWith(RESULTS_REF) ? view.voice.results[shown.slice(RESULTS_REF.length)] ?? null : null;
  const pageShown = shown?.startsWith(PAGE_REF) ? view.voice.pages[shown.slice(PAGE_REF.length)] ?? null : null;
  /** What the reader reads on this card: the email, or the page (`page:<ref>`). */
  const readRef = threadId ?? (pageShown ? (shown as string) : null);
  const card = threadId ? view.voice.cards[threadId] ?? null : null;
  const model = threadId ? cardModel(threadId, card, props.threadFor(threadId), listById.get(threadId)) : null;
  // While a send waits in its undo window the draft stays on its card, dimmed (§7.7); the reducer has let it go.
  const lastDraft = useRef<EmailDraft | null>(null);
  if (view.draft) lastDraft.current = view.draft;
  const sending = !!view.pendingSend && (!view.pendingSend.threadId || view.pendingSend.threadId === threadId);
  const draft = threadId ? draftForThread(view.draft ?? (sending ? lastDraft.current : null), threadId) : null;
  const handled = new Set(shownFocus?.handled ?? []);
  const readerSnap = readRef && reading.openFor === readRef ? reading.snapshot(readRef) : null;
  const readModel = pageShown ? pageCardModel(pageShown) : model;
  const offer = offerPrimary(view, Date.now());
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
      : resultsShown
        ? { kind: 'results', confident: resultsShown.confident, hasMore: resultsShown.hasMore, catchUp: resultsShown.kind === 'catch_up' }
        : pageShown
          ? { kind: 'page' }
          : threadId && model
            ? { kind: 'email', category: model.category, hasUnsubscribe: model.hasUnsubscribe, inInbox: model.inInbox, starred: model.starred, draft: !!draft && !sending, sending, reading: !!readerSnap, offer: !!offer }
            : { kind: 'inbox', offer: !!offer },
  );
  // What is under the page / result ("Back to email", "Back to results").
  const below = shownFocus?.stack?.[shownFocus.stack.length - 1];
  const actionLabels: Partial<Record<ActionId, string>> = {
    ...(offer ? { offer: offer.label } : {}),
    ...(resultsShown?.kind === 'catch_up' ? { open_first: 'Start' } : {}),
    back: below?.subject === 'results' ? 'Back to results' : below?.subject === 'page' ? 'Back to page' : below?.threadId ? 'Back to email' : 'Back',
  };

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
    const resultRows = new Map(Object.values(view.voice.results).flatMap((r) => r.rows.map((row) => [row.threadId, row] as const)));
    return ids.map((id) => {
      const h = view.voice.cards[id]?.header;
      const t = listById.get(id);
      const last = t?.messages[t.messages.length - 1];
      const row = resultRows.get(id);
      return { threadId: id, name: h ? h.from.name || h.from.email : last?.from?.name || last?.from?.email || row?.from.name || row?.from.email || 'Email', subject: h?.subject ?? t?.subject ?? row?.subject ?? '', handled: done.has(id) };
    });
  }, [view.focus, props.list, view.voice.cards, view.voice.results, listById]);

  // ── actions ───────────────────────────────────────────────────────────────
  const card_ = useCallback(
    (action: CardAction) => {
      completeTransition();
      // Any command on the card folds the answer sheet away (§13.7).
      if (stateRef.current.voice.sheet) agent.update(dismissSheet);
      session.cardAction(action);
    },
    [agent, completeTransition, session],
  );
  const openRef = useCallback(
    (ref: string, resultsId?: string) => {
      const st = stateRef.current;
      const set = resultsId ? st.voice.results[resultsId] : undefined;
      const row = set?.rows.find((r) => r.ref === ref);
      setPressed(null);
      card_({ kind: 'open_result', ref, ...(resultsId ? { resultsId } : {}) });
      // A tapped row is on screen at once (the server's focus confirms it); a web source waits for its page.
      if (row) choreo.target(row.threadId, 'fade', { immediate: true });
    },
    [card_, choreo],
  );
  const tools = useMemo<ToolsApi>(
    () => ({
      web: (id) => stateRef.current.voice.web[id],
      results: (id) => stateRef.current.voice.results[id],
      open: openRef,
    }),
    [openRef],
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
          else if (tid.startsWith(PAGE_REF)) {
            // A page is read from the plan the page card already has (no round trip); its reports say source 'page'.
            const page = st.voice.pages[tid.slice(PAGE_REF.length)];
            const start = page ? firstPlace(page.plan) : null;
            if (page && start) agent.dispatch({ type: 'reading', plan: page.plan, startAt: start, reason: 'tool' });
          } else if (isEmailRef(tid)) session.cardAction({ kind: 'read', threadId: tid });
          break;
        case 'archive':
        case 'star':
        case 'unstar':
        case 'move_to_inbox':
          // Mail verbs act on an email card only (never the results or page card, §13.6).
          if (isEmailRef(tid)) card_({ kind: id, threadId: tid });
          break;
        case 'reply':
          session.sendText('Reply to this one.');
          break;
        case 'summary':
          session.sendText('Summarize this email.');
          break;
        case 'unsubscribe':
          // A tap is the user's own decision (VOICE-TOOLS §13.2): the card action passes the word gate.
          if (isEmailRef(tid)) card_({ kind: 'unsubscribe', threadId: tid });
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
        case 'open_first': {
          const set = resultsOf(choreo.displayed);
          if (set?.rows[0]) openRef(set.rows[0].ref, set.id);
          break;
        }
        case 'results_more': {
          const set = resultsOf(choreo.displayed);
          if (set) card_({ kind: 'results_more', resultsId: set.id });
          break;
        }
        case 'refine':
          setInputOpen(true);
          break;
        case 'archive_these':
          session.sendText('Archive these.');
          break;
        case 'back':
          card_({ kind: 'back' });
          break;
        case 'offer': {
          const o = st.voice.offer;
          if (o) {
            agent.update(declineOffer);
            card_(o.cardAction);
          }
          break;
        }
        case 'no_thanks':
          agent.update(declineOffer);
          setPressed(null);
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
    [agent, card_, choreo, completeTransition, openRef, session],
  );
  /** The results set a card ref shows (the results card), or the one an open result belongs to. */
  function resultsOf(ref: CardRef | undefined): AgentViewState['voice']['results'][string] | undefined {
    const st = stateRef.current;
    if (ref?.startsWith(RESULTS_REF)) return st.voice.results[ref.slice(RESULTS_REF.length)];
    const id = st.focus?.resultsId;
    return id ? st.voice.results[id] : undefined;
  }
  const remind = useCallback(
    (option: SnoozeOptionId) => {
      const tid = choreo.displayed;
      if (!isEmailRef(tid)) return;
      setPressed({ id: 'remind', at: Date.now(), threadId: tid });
      card_({ kind: 'follow_up', threadId: tid, option });
    },
    [card_, choreo],
  );
  const snooze = useCallback(
    (option: SnoozeOptionId) => {
      const tid = choreo.displayed;
      if (!isEmailRef(tid)) return;
      setPressed({ id: 'snooze', at: Date.now(), threadId: tid });
      card_({ kind: 'snooze', threadId: tid, option });
    },
    [card_, choreo],
  );
  const step = useCallback(
    (kind: 'skip' | 'previous') => {
      const ref = choreo.displayed;
      const f = stateRef.current.focus;
      // The results card: ‹ is "back" (the level under it), › opens the first result (VOICE-TOOLS §14.2).
      if (ref?.startsWith(RESULTS_REF)) {
        const set = resultsOf(ref);
        if (kind === 'previous') card_({ kind: 'back' });
        else if (set?.rows[0]) openRef(set.rows[0].ref, set.id);
        return;
      }
      // The page card: one way back, no stepper.
      if (ref?.startsWith(PAGE_REF)) {
        if (kind === 'previous') card_({ kind: 'back' });
        return;
      }
      // The first result: ‹ goes back up to the results card.
      if (kind === 'previous' && f?.queueSource === 'results' && f.index <= 0 && ref && f.queue.indexOf(ref) <= 0) {
        card_({ kind: 'back' });
        return;
      }
      if (ref) card_({ kind, threadId: ref });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [card_, choreo, openRef],
  );
  const undoLatest = useCallback(
    (undoId?: string) => {
      const st = stateRef.current;
      // One undo rule (VOICE-TOOLS §13.3, §14.1): the newest PENDING item first (a send or an unsubscribe) —
      // cancelling is the safe direction — then the undo stack.
      const pending = newerPending(st);
      const send = st.pendingSend;
      if (pending && !undoId) {
        card_({ kind: 'undo', undoId: pending.id });
        return;
      }
      // A reminder riding on the pending send comes off first (§14.1): the server's undo does that.
      if (send?.followUp && !undoId) {
        card_({ kind: 'undo' });
        return;
      }
      if (send) {
        completeTransition();
        propsRef.current.onUndoSend();
        // Not the newest action: say which one it was and what the next undo does (§14.1).
        const newer = st.voice.receipt && st.voice.receipt.kind === 'action' && st.voice.receipt.undo && st.voice.sendAt !== null && st.voice.receipt.at > st.voice.sendAt ? st.voice.receipt : null;
        if (newer) agent.dispatch({ type: 'notice', text: `Stopped the send — undo again for ${newer.who ? `${newer.who.split(' ')[0]}’s` : 'the last one'}.` });
        return;
      }
      const shownRef = choreo.displayed;
      const tid = (isEmailRef(shownRef) ? shownRef : null) ?? st.voice.receipt?.threadIds[0] ?? st.voice.done.filter((d) => !d.undone).at(-1)?.threadId ?? st.focus?.threadId;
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
    toolRunning: toolRunning(view),
    hint: view.voice.notice && Date.now() - view.voice.notice.at < 6000 ? view.voice.notice.text : hint && hintVisible && hint.id !== 'read' ? HINT_TEXT[hint.id] : null,
  };
  const readingStatus = reading.status && hint?.id === 'read' && hintVisible ? { ...reading.status, text: HINT_TEXT.read } : reading.status;

  const doneCount = view.voice.done.filter((d) => !d.undone).length;
  const togo = threadId ? toGo(shownFocus) : null;
  const atIndex = threadId && shownFocus ? shownFocus.queue.indexOf(threadId) : -1;
  // The stepper on tool cards (VOICE-TOOLS §3.5, §14.2): "3 results", "2 of 3 results", "web page".
  const inResults = !!threadId && shownFocus?.queueSource === 'results' && atIndex >= 0;
  const stepSet = resultsShown ?? (inResults && shownFocus?.resultsId ? view.voice.results[shownFocus.resultsId] : undefined);
  const noun = stepSet?.kind === 'catch_up' ? 'new' : 'results';
  const position = resultsShown
    ? resultsShown.kind === 'catch_up'
      ? `${resultsShown.rows.length} new`
      : `${resultsShown.total} ${resultsShown.total === 1 ? 'result' : 'results'}`
    : inResults && shownFocus
      ? `${atIndex + 1} of ${shownFocus.queue.length} ${noun}`
      : pageShown
        ? 'web page'
        : null;
  const canPrevious = resultsShown || pageShown ? true : inResults ? true : atIndex > 0;
  const canSkip = resultsShown ? resultsShown.rows.length > 0 : pageShown ? false : inResults ? true : togo !== null && togo > 0;
  // The row being heard on the results card carries the T1 bar (speak.ref {resultsId, row}).
  const rowLines = useMemo(
    () => (resultsShown ? Object.entries(view.voice.rowLines).filter(([, l]) => l.resultsId === resultsShown.id).map(([key, l]) => ({ key, row: l.row })) : []),
    [view.voice.rowLines, resultsShown],
  );
  const speakingRow = useSpeakingRow(session.reveals, rowLines);
  // The answer sheet sits over the card body, above the outcome slot (never over a pending item or a failure).
  const sheet = view.voice.sheet && !readerSnap && !batch ? view.voice.sheet : null;

  // ── v2: documents and the conversation lane (docs/VOICE-UX-V2.md) ─────────────
  const v2 = !!props.v2;
  const exact = session.tts === 'elevenlabs';
  const transcriptById = useMemo(() => new Map(view.transcript.map((t) => [t.id, t] as const)), [view.transcript]);
  const lane = view.voice.lane;
  const laneKeys = useMemo(() => lane.flatMap((x) => (x.kind === 'assistant' ? [x.key] : x.kind === 'receipt' && x.ackKey ? [x.ackKey] : [])), [lane]);
  // The draft (or the one being sent) is the document: on its email, or alone for a new email (§3, M6).
  const draftV2 = view.draft ?? view.voice.sending?.draft ?? null;
  const sendingV2 = !!view.voice.sending && !!view.pendingSend;
  const draftShown = v2 && draftV2 && !batch && (draftV2.threadId ? draftV2.threadId === threadId : true) ? draftV2 : null;
  const [replyEmailOpen, setReplyEmailOpen] = useState(false);
  useEffect(() => setReplyEmailOpen(false), [draftShown?.threadId, threadId]);
  const draftRead = useMemo(() => {
    for (let i = view.transcript.length - 1; i >= 0; i--) {
      const it = view.transcript[i];
      if (it.kind === 'reading' && it.source === 'draft') return it;
    }
    return null;
  }, [view.transcript]);
  // A short email's intro is the email read in place (§11.2): the server's `reading` (reason 'intro'),
  // or a `speak intro` whose words are the body (older servers).
  const introCard = threadId ? view.voice.cards[threadId] : null;
  const shortIntroKey = introCard?.introKey && introCard.header?.wordCount !== undefined && introCard.header.wordCount <= 60 ? introCard.introKey : undefined;
  const introStatus = useReveal(session.reveals, shortIntroKey ?? '\u0000')?.status;
  const introReader = reading.introFor && reading.introFor === threadId ? reading.reader(reading.introFor) : null;
  const introSnapshot = introReader?.snapshot ?? null;
  const introReading = introSnapshot?.state === 'reading';
  const docKeys = useMemo(() => [...(shortIntroKey ? [shortIntroKey] : []), ...(draftRead ? draftRead.parts.map((_, i) => `${draftRead.id}#${i}`) : [])], [shortIntroKey, draftRead]);
  const liveItem = view.liveUserId ? transcriptById.get(view.liveUserId) : undefined;
  const liveText = liveItem && liveItem.kind === 'user' ? liveItem.text : '';
  // An exact command ("archive it") is not talk: an earcon-only reflex never dims (§10.10).
  const userWords = session.state === 'hearing' && !!liveText.trim() && !matchReflex(liveText, { hasThread: isEmailRef(shown), hasDraft: !!view.draft, sendPending: !!view.pendingSend, batchPending: !!view.batchPreview });
  const readerPlaying = reading.playing || introReading;
  const liveV2 = useLiveDim({ reveals: session.reveals, state: session.state, userWords, laneKeys, docKeys, readerPlaying });
  // A document read aloud (an email, a draft read back) folds the lane to its line (§4.2, §10.9).
  const [laneOpen, setLaneOpen] = useLaneOpen({ desktop: props.desktop, signal: liveV2.signal, lane, reveals: session.reveals, readerPlaying: reading.playing, displayed: shown ?? null });
  const working = session.state === 'thinking' || session.state === 'acting';
  const [sweep, setSweep] = useState(false);
  useEffect(() => {
    if (!working) {
      setSweep(false);
      return;
    }
    const t = setTimeout(() => setSweep(true), 1000);
    return () => clearTimeout(t);
  }, [working]);
  // The outcome row (§10.6, §11.1): receipts timed from their onset on screen, like v1's slot.
  const hideReceipt = !!(view.voice.receipt && view.voice.receipt.kind === 'action' && shown && view.voice.receipt.threadIds.includes(shown) && view.voice.cards[shown]?.handled);
  const pinRows = v2
    ? pinned(hideReceipt ? { ...view, voice: { ...view.voice, receipt: null } } : view, Date.now(), {
        draftOnScreen: !!draftShown,
        receiptAt: (r) => {
          if (!onsets.current.has(r.id)) onsets.current.set(r.id, Date.now());
          return onsets.current.get(r.id) as number;
        },
      })
    : [];
  const pinReceipt = pinRows.find((r) => r.type === 'receipt');
  const pinTimer = pinReceipt && pinReceipt.type === 'receipt' ? (pinReceipt.dim ? pinReceipt.expiresAt : pinReceipt.expiresAt - RECEIPT_MS + RECEIPT_FULL_MS) : null;
  useEffect(() => {
    if (pinTimer === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(10, pinTimer - Date.now() + 5));
    return () => clearTimeout(timer);
  }, [pinTimer]);
  const bringDocumentForward = useCallback(() => {
    if (props.desktop) return;
    setLaneOpen(false);
    liveV2.lift();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.desktop, setLaneOpen, liveV2.lift]);
  const laneApi = useMemo<LaneApi>(
    () => ({
      reveals: session.reveals,
      exact,
      item: (id) => transcriptById.get(id),
      email: (tid) => {
        const h = view.voice.cards[tid]?.header;
        const t = props.threadFor(tid) ?? listById.get(tid);
        const last = t?.messages[t.messages.length - 1];
        const name = h ? h.from.name?.trim() || h.from.email : last?.from?.name || last?.from?.email;
        if (!name) return null;
        return { name, subject: h?.subject ?? t?.subject ?? '', color: avatarColor(h?.from.email ?? last?.from?.email ?? name) };
      },
      results: view.voice.results,
      web: view.voice.web,
      pages: view.voice.pages,
      onRef: (ref: LaneRef) => {
        // A note jumps to what it refers to (§10.16): the email (opened if another is on screen), else the document forward.
        if (ref.kind === 'email' && ref.id !== choreo.displayed) openThread(ref.id);
        else bringDocumentForward();
      },
      onMail: (chip: MailChip) => (chip.ref && chip.resultsId ? openRef(chip.ref, chip.resultsId) : openThread(chip.threadId)),
      onLevel: session.onLevel,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.reveals, session.onLevel, exact, transcriptById, view.voice.cards, view.voice.results, view.voice.web, view.voice.pages, listById, openRef, openThread, bringDocumentForward],
  );
  const outcomeHandlers: OutcomeHandlers = {
    onUndo: (undoId) => undoLatest(undoId),
    onUndoSend: props.onUndoSend,
    onUndoPending: (id) => card_({ kind: 'undo', undoId: id }),
    onAcceptOffer: (o) => {
      agent.update(declineOffer);
      card_(o.cardAction);
    },
    onRetry: (id) => {
      const f = view.voice.failures.find((x) => x.id === id);
      if (!f?.retry) return;
      retried.current.add(f.id);
      card_({ ...f.retry, retry: true });
    },
    onDismiss: (id) => agent.update((st) => dismissFailure(st, id)),
    onEditPreference: () => props.onEditPreference?.(),
    nameFor,
  };

  // ── v2 flow: an identity card and ONE stage (docs/VOICE-UX-V2.md §12) ────────
  // What the user chose to see per email ("Show email", the chip, "show me", a passage, a read): kept for revisits (G).
  const [choices, setChoices] = useState<Record<string, 'conversation' | 'email'>>({});
  const choose = useCallback((id: string | null, c: 'conversation' | 'email') => {
    if (id) setChoices((m) => (m[id] === c ? m : { ...m, [id]: c }));
  }, []);
  // A visit: when the email came on screen, and whether it came back (and how soon) — memory-aware (§12.7.5).
  const leftAt = useRef(new Map<string, number>());
  const visitRef = useRef<{ threadId: string | null; since: number; returned: Return }>({ threadId: null, since: 0, returned: null });
  if (visitRef.current.threadId !== threadId) {
    const at = Date.now();
    if (visitRef.current.threadId) leftAt.current.set(visitRef.current.threadId, at);
    visitRef.current = { threadId, since: at, returned: threadId ? returnOf(leftAt.current.get(threadId), at) : null };
  }
  const visit = visitRef.current;
  const summaryV = useMemo(() => (threadId ? summaryOf(view, threadId) : null), [threadId, view]);
  const convLines = useMemo(() => (threadId ? conversationLines(lane, threadId) : []), [lane, threadId]);
  // A line of this email's intro can land just before the card swap: lines of the last few seconds count as this visit.
  const visitLines = useMemo(() => (visit.returned ? convLines.filter((x) => x.at >= visit.since - 3000) : convLines), [convLines, visit]);
  const earlierLines = useMemo(() => (threadId && visit.returned ? earlierTalk(lane, threadId, visit.since - 3000) : []), [lane, threadId, visit]);
  const isOwnSummary = useCallback((x: LaneItem) => x.kind === 'assistant' && x.role === 'summary' && x.threadId === threadId, [threadId]);
  const stageLines = useMemo(() => visitLines.filter((x) => !isOwnSummary(x)), [visitLines, isOwnSummary]);
  const readingHere = !!readerSnap && !!threadId && readRef === threadId;
  // One line / two lines → a tap shows the whole summary again, until the next question.
  const userCount = visitLines.filter((x) => x.kind === 'user').length;
  const [summaryOpen, setSummaryOpen] = useState<{ threadId: string; users: number } | null>(null);
  const opened = !!threadId && summaryOpen?.threadId === threadId && summaryOpen.users === userCount;
  const draftHere = !!draftShown && (!draftShown.threadId || draftShown.threadId === threadId);
  const stageV = stageView({
    wordCount: model?.wordCount ?? 0,
    summary: !!summaryV,
    choice: threadId ? choices[threadId] ?? null : null,
    reading: readingHere,
    introRead: !!threadId && reading.introFor === threadId,
    draft: draftHere,
    asked: !!threadId && !opened && askedAfterSummary(visitLines, threadId),
    returned: opened ? 'later' : visit.returned,
    desktop: props.desktop,
    talk: !!threadId && hasTalk(visitLines, threadId),
  });
  // A read keeps the email on the stage afterwards (C); a passage asked for shows it (§12.7.1).
  useEffect(() => {
    if (reading.openFor && reading.openFor === threadId) choose(threadId, 'email');
  }, [reading.openFor, threadId, choose]);
  const passage = view.voice.passage && view.voice.passage.threadId === threadId ? view.voice.passage : null;
  const passageSeq = passage?.seq ?? 0;
  useEffect(() => {
    if (passageSeq && passage) choose(passage.threadId, 'email');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [passageSeq]);
  // The summary sentence last heard or tapped (voice.summarySentence: "where does it say that?").
  const heardSentence = useRef<{ threadId: string; sentence: number } | null>(null);
  useEffect(() => {
    feed.summarySentence = () => heardSentence.current;
    feed.stageCommand = (text) => {
      const t = text.trim().toLowerCase().replace(/[.!?]+$/, '');
      const id = isEmailRef(choreo.displayed) ? choreo.displayed : null;
      if (!id) return false;
      if (/^(show( me)?( the)?( whole| full)? (email|message|it|thing)|let me see( it| the (email|message))?|open the (email|message)|show email)$/.test(t)) {
        choose(id, 'email');
        return true;
      }
      if (/^(hide the (email|message)|back to the summary|show( me)? the summary)$/.test(t)) {
        choose(id, 'conversation');
        return true;
      }
      return false;
    };
    return () => {
      feed.summarySentence = null;
      feed.stageCommand = null;
    };
  }, [feed, choreo, choose]);
  const onSentence = useCallback(
    (i: number) => {
      const sn = summaryV?.sentences[i];
      if (!threadId || !sn) return;
      heardSentence.current = { threadId, sentence: i };
      completeTransition();
      choose(threadId, 'email');
      if (sn.quote) agent.dispatch({ type: 'passage', threadId, ...(sn.messageId ? { messageId: sn.messageId } : {}), quote: sn.quote, sentence: i });
    },
    [summaryV, threadId, choose, agent, completeTransition],
  );
  const onHeard = useCallback(
    (i: number) => {
      if (threadId) heardSentence.current = { threadId, sentence: i };
    },
    [threadId],
  );
  // "Back to the email —" (the read going on after an answer) is said in the conversation: an AI line, tinted while heard (§5, §10.11).
  const leadKey = readerSnap?.lead && readerSnap.lead.text === BACK_TO_EMAIL ? readerSnap.lead.key : null;
  useEffect(() => {
    if (!leadKey || !v2) return;
    agent.update((st) => addSpokenLine(st, leadKey, BACK_TO_EMAIL, isEmailRef(readRef) ? readRef : null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadKey]);
  const [hover, setHover] = useState<{ quote: string; messageId?: string } | null>(null);
  useEffect(() => setHover(null), [threadId]);
  const [docScrolled, setDocScrolled] = useState(false);
  useEffect(() => setDocScrolled(false), [threadId, stageV.stage]);

  if (v2) {
    const desktop = props.desktop;
    const draftReading = !!draftShown && liveV2.signal === 'document' && !readerSnap;
    const category = model?.category ?? summaryV?.category;
    // A new email's draft stands alone (no email under it): the draft's own actions, no identity card (§10, M7).
    const newDraft = !!draftShown && !draftShown.threadId;
    const actionSetV2 = draftShown && (!threadId || newDraft) && !sendingV2
      ? actionsFor({ kind: 'email', draft: true, reading: draftReading })
      : draftReading
        ? actionsFor({ kind: 'email', category, hasUnsubscribe: model?.hasUnsubscribe, inInbox: model?.inInbox, starred: model?.starred, draft: true, reading: true })
        : threadId && model && !batch && !resultsShown && !pageShown
          ? actionsFor({ kind: 'email', category, hasUnsubscribe: model.hasUnsubscribe, inInbox: model.inInbox, starred: model.starred, draft: !!draft && !sending, sending, reading: !!readerSnap, offer: !!offer })
          : actionSet;
    const introRead = model && threadId
      ? introReading && introReader
        ? { plan: introReader.plan, reader: introReader, snapshot: introSnapshot }
        : shortIntroKey && model.plan && (introStatus === 'speaking' || introStatus === 'pending')
          ? { plan: model.plan, introKey: shortIntroKey, introPrefix: introCard?.introPrefix ?? 0 }
          : null
      : null;
    // "From Maya —" tints the sender's name while heard (§12.7.6): the summary's intro, a short email's lead, or an older server's intro.
    const introLead = introReading && introSnapshot ? introSnapshot.lead?.key ?? `${Object.values(introSnapshot.keys)[0]}~lead` : undefined;
    const nameTint: NameTint = introLead
      ? { key: introLead, lead: true }
      : summaryV?.key && summaryV.prefixEnd > 0
        ? { key: summaryV.key, until: summaryV.prefixEnd }
        : shortIntroKey && introCard?.introPrefix
          ? { key: shortIntroKey, until: introCard.introPrefix }
          : null;
    const readLabel = model ? (model.wordCount === 0 && model.images > 0 ? null : reading.continueLabel(threadId ?? '') ?? `Read it · ${readDuration(model.wordCount, props.speed)}`) : null;
    const affordances: Affordances = {
      readLabel,
      quiet: model && model.wordCount === 0 && model.images > 0 ? `${model.images} images` : undefined,
      onShowEmail: () => {
        completeTransition();
        // Looking at the document is acting: the lane folds to its line (§10.2).
        setLaneOpen(false);
        choose(threadId, 'email');
      },
      onRead: () => act('read'),
    };
    // The conversation besides a document: the overlay lane (phone) / the side column (desktop, §12.4).
    const otherDoc = !threadId || !!batch;
    const lastDivider = (() => {
      for (let i = lane.length - 1; i >= 0; i--) if (lane[i].kind === 'divider') return i;
      return -1;
    })();
    const overlayItems = otherDoc ? lane.slice(lastDivider + 1) : stageLines;
    const overlayTalk = otherDoc ? hasTalk(overlayItems, '') : stageV.overlay;
    const onStage = !otherDoc && stageV.stage === 'conversation';
    const showOverlay = !desktop && !onStage && (overlayTalk || (liveV2.signal === 'user' && !!liveText.trim()));
    const showSide = desktop && !onStage && (otherDoc ? hasTalk(lane, '') : stageV.side);
    const dimDoc = liveV2.dim && !onStage;
    const docKind = batch ? 'batch' : readerSnap ? 'reading' : draftShown ? 'draft' : resultsShown ? 'results' : pageShown ? 'page' : threadId ? stageV.stage : 'inbox';

    const scrollArea = (child: React.ReactNode, kind: string) => (
      <div className={s2.docScroll} data-scroll="1" data-voice-document={kind === 'email' || kind === 'draft' ? undefined : kind} onWheel={bringDocumentForward} onTouchMove={bringDocumentForward}>
        {child}
      </div>
    );
    const replyModel = draftShown && model && threadId && draftShown.threadId === threadId ? model : null;
    let stageEl: React.ReactNode;
    if (batch && batchText) stageEl = scrollArea(<BatchCardContent title={batchText.title} items={batch.items} excluded={excluded} onToggle={toggleBatchRow} />, 'batch');
    else if (readModel && readerSnap && readRef)
      stageEl = (
        <ReadingView
          model={readModel}
          reader={reading.reader(readRef) as NonNullable<ReturnType<typeof reading.reader>>}
          snapshot={readerSnap}
          reveals={session.reveals}
          exact={exact}
          asides={[]}
          notesCount={0}
          onCollapse={reading.collapse}
          v2
          bare={!!model && readRef === threadId}
          laneCover={showOverlay && laneOpen ? 0.58 : 0}
        />
      );
    else if (draftShown)
      stageEl = scrollArea(
        <DraftDocument
          draft={draftShown}
          nameFor={nameFor}
          sending={sendingV2}
          readItem={draftRead}
          reveals={session.reveals}
          replyTo={replyModel && threadId ? { model: replyModel, thread: props.threadFor(threadId), card } : null}
          emailOpen={replyEmailOpen}
          onToggleEmail={() => setReplyEmailOpen((o) => !o)}
          headerOutside
        />,
        'draft',
      );
    else if (resultsShown)
      stageEl = scrollArea(
        <ResultsCardContent
          results={resultsShown}
          speakingRef={speakingRow}
          onOpen={(ref) => openRef(ref, resultsShown.id)}
          onClose={() => card_({ kind: 'close_results', resultsId: resultsShown.id })}
          onMore={() => card_({ kind: 'results_more', resultsId: resultsShown.id })}
          onArchiveFyi={() => card_({ kind: 'archive_rows', resultsId: resultsShown.id, refs: resultsShown.rows.slice(needsYouCount(resultsShown)).map((r) => r.ref) })}
        />,
        'results',
      );
    else if (pageShown) stageEl = scrollArea(<PageCardContent page={pageShown} speed={props.speed} continueLabel={reading.continueLabel(`${PAGE_REF}${pageShown.ref}`)} onRead={() => act('read')} />, 'page');
    else if (model && threadId && onStage)
      stageEl = (
        <ConversationStage
          summary={summaryV}
          shape={stageV.summary}
          lines={stageLines}
          earlier={earlierLines}
          api={laneApi}
          liveUserId={view.liveUserId}
          affordances={affordances}
          sweep={sweep}
          busy={!!view.streamingId}
          onSentence={onSentence}
          onHeard={onHeard}
          onExpandSummary={() => setSummaryOpen({ threadId, users: userCount })}
        />
      );
    else if (model && threadId) {
      const body = introRead ? (
        <PlanBody {...introRead} reveals={session.reveals} exact={exact} />
      ) : !introRead && !!shortIntroKey && introStatus === 'speaking' ? (
        <div className={s2.ls} data-on="1">
          <EmailBody thread={props.threadFor(threadId) ?? listById.get(threadId)} mode="full" fallback={model.paragraphs} />
        </div>
      ) : (
        <EmailBody thread={props.threadFor(threadId) ?? listById.get(threadId)} mode="full" fallback={model.paragraphs} />
      );
      stageEl = (
        <EmailStage
          model={model}
          thread={props.threadFor(threadId) ?? listById.get(threadId)}
          body={body}
          chip={stageV.summary === 'chip' && summaryV ? summaryV : null}
          onChip={() => choose(threadId, 'conversation')}
          readLabel={readLabel && !introRead ? readLabel.replace(/^Read it/, 'Read') : null}
          onRead={() => act('read')}
          passage={passage}
          hover={hover}
          onScrolled={setDocScrolled}
          coverPx={showOverlay && laneOpen ? 240 : 56}
        />
      );
    } else stageEl = scrollArea(<InboxCardContent brief={view.brief} rows={inboxRows} total={inboxRows.length} onOpen={openThread} />, 'inbox');

    const identityEl = replyModel ? (
      <ReplyingCard model={replyModel} forward={draftShown?.type === 'forward'} open={replyEmailOpen} onToggle={() => setReplyEmailOpen((o) => !o)} />
    ) : model && threadId && !batch && !resultsShown && !pageShown && !newDraft ? (
      <IdentityCard model={model} thread={props.threadFor(threadId) ?? listById.get(threadId)} card={card} reveals={session.reveals} tint={nameTint} compact={!desktop && (docScrolled || readingHere)} onMoveToInbox={() => act('move_to_inbox')} />
    ) : null;

    const sendTo = view.pendingSend ? view.pendingSend.to.map(nameFor).join(', ') : '';
    const footer = keyboard ? null : draftShown && sendingV2 ? (
      <SendingFooter to={sendTo} onUndo={props.onUndoSend} />
    ) : (
      <ActionBar
        set={actionSetV2}
        pressed={pressed && pressed.threadId === threadId ? pressed.id : null}
        pressedAt={pressed?.at ?? 0}
        onAction={act}
        onSnooze={snooze}
        waitingCount={view.brief?.waitingOn?.length}
        batchLabel={batchText?.primary}
        labels={actionLabels}
        onRemind={remind}
      />
    );
    // Desktop side column: the whole lane; the displayed email's summary is the summary block (tap / hover → its passage).
    const sideApi: LaneApi = {
      ...laneApi,
      summaryBlock: (item) =>
        threadId && summaryV && item.threadId === threadId && item.key === summaryV.key ? (
          <SummaryBlock
            summary={summaryV}
            shape="column"
            reveals={session.reveals}
            exact={exact}
            onSentence={onSentence}
            onHover={(i) => {
              const sn = i === null ? null : summaryV.sentences[i];
              setHover(sn?.quote ? { quote: sn.quote, ...(sn.messageId ? { messageId: sn.messageId } : {}) } : null);
            }}
            onHeard={onHeard}
          />
        ) : null,
    };
    const laneEl = (
      <Lane
        lane={desktop ? lane : overlayItems}
        api={desktop ? sideApi : laneApi}
        liveUserId={view.liveUserId}
        desktop={desktop}
        expanded={laneOpen}
        onExpand={setLaneOpen}
        live={liveV2.signal === 'user' || liveV2.signal === 'assistant' || (liveV2.signal === 'thinking' && sweep)}
        sweep={sweep}
        reading={reading.playing}
        busy={!!view.streamingId}
      />
    );
    const ackKey = [...lane].reverse().find((x): x is Extract<LaneItem, { kind: 'receipt' }> => x.kind === 'receipt')?.ackKey;
    const floor = (
      <div className={s2.floor} data-testid="vf-floor">
        {showOverlay && laneEl}
        <OutcomeRows rows={pinRows} h={outcomeHandlers} ackKey={ackKey} reveals={session.reveals} />
      </div>
    );
    const dockEl = (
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
        captions={false}
        className={s2.dock2}
      />
    );
    return (
      <ToolsContext.Provider value={tools}>
        <div
          className={[s.root, s2.v2, desktop ? s2.v2desk : '', showSide ? s2.v2side : ''].join(' ')}
          data-testid="voice-focus"
          data-ui="v2"
          data-displayed={shown ?? INBOX_CARD}
          data-attention={attention.mode}
          data-keyboard={keyboard ? '1' : '0'}
          data-live={liveV2.signal}
          data-stage={docKind}
          style={keyboard ? { position: 'fixed', left: 0, right: 0, top: keyboard.top, height: keyboard.height, zIndex: 50 } : undefined}
        >
          {desktop && <Rail items={railItems} current={threadId} doneCount={doneCount} onOpen={openThread} onDone={() => setDoneOpen(true)} />}
          <div className={s2.dcol}>
            <TopStrip
              toGo={togo}
              inboxLabel={`${toGo(shownFocus) || inboxRows.length} in inbox`}
              attention={attention.mode}
              doneCount={doneCount}
              desktop={desktop}
              position={position}
              canPrevious={canPrevious}
              canSkip={canSkip}
              onPrevious={() => step('previous')}
              onSkip={() => step('skip')}
              onToggleAttention={attention.toggle}
              onDone={() => setDoneOpen(true)}
              onEnd={props.onExit}
            />
            <div className={s2.area} data-testid="vf-card" data-thread-id={threadId ?? ''} data-card={shown ?? INBOX_CARD}>
              <div className={s2.swap} ref={scope}>
                {identityEl}
                <div
                  className={[s2.stageBox, onStage ? s2.stageConv : s2.docCard].join(' ')}
                  data-testid="vf-stage"
                  data-stage={docKind}
                  data-dim={dimDoc ? '1' : '0'}
                  onPointerDown={!onStage && laneOpen && !desktop ? bringDocumentForward : undefined}
                >
                  {stageEl}
                </div>
              </div>
              {floor}
            </div>
            <div className={s2.foot}>{footer}</div>
            {dockEl}
          </div>
          {showSide && <div className={s2.lcol}>{laneEl}</div>}
        </div>
        {doneOpen && (
          <DoneSheet
            done={view.voice.done}
            traces={view.voice.traces}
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
      </ToolsContext.Provider>
    );
  }

  return (
    <ToolsContext.Provider value={tools}>
    <div
      className={s.root}
      data-testid="voice-focus"
      data-displayed={shown ?? INBOX_CARD}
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
            position={position}
            canPrevious={canPrevious}
            canSkip={canSkip}
            onPrevious={() => step('previous')}
            onSkip={() => step('skip')}
            onToggleAttention={attention.toggle}
            onDone={() => setDoneOpen(true)}
            onEnd={props.onExit}
          />
          <div className={s.cardwrap}>
            <div className={s.card} data-testid="vf-card" data-thread-id={threadId ?? ''} data-card={shown ?? INBOX_CARD}>
              <div className={s.stage} ref={scope}>
                {batch && batchText ? (
                  <div className={s.scroll} data-scroll="1">
                    <BatchCardContent title={batchText.title} items={batch.items} excluded={excluded} onToggle={toggleBatchRow} />
                  </div>
                ) : readModel && readerSnap && readRef ? (
                  <ReadingView
                    model={readModel}
                    reader={reading.reader(readRef) as NonNullable<ReturnType<typeof reading.reader>>}
                    snapshot={readerSnap}
                    reveals={session.reveals}
                    exact={session.tts === 'elevenlabs'}
                    asides={reading.asides(readRef, view.voice.cards[readRef]?.notes ?? [])}
                    notesCount={view.voice.cards[readRef]?.notes.length ?? 0}
                    onCollapse={reading.collapse}
                    working={toolRunning(view) ? view.status : null}
                  />
                ) : resultsShown ? (
                  <div className={s.scroll} data-scroll="1">
                    <ResultsCardContent
                      results={resultsShown}
                      speakingRef={speakingRow}
                      onOpen={(ref) => openRef(ref, resultsShown.id)}
                      onClose={() => card_({ kind: 'close_results', resultsId: resultsShown.id })}
                      onMore={() => card_({ kind: 'results_more', resultsId: resultsShown.id })}
                      // C0.1: "Archive all" on the FYI row is one batch (archive_rows): one receipt, one undo.
                      onArchiveFyi={() => card_({ kind: 'archive_rows', resultsId: resultsShown.id, refs: resultsShown.rows.slice(needsYouCount(resultsShown)).map((r) => r.ref) })}
                    />
                  </div>
                ) : pageShown ? (
                  <div className={s.scroll} data-scroll="1">
                    <PageCardContent page={pageShown} speed={props.speed} continueLabel={reading.continueLabel(`${PAGE_REF}${pageShown.ref}`)} onRead={() => act('read')} />
                  </div>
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
              {sheet && <AnswerSheet sheet={sheet} reveals={session.reveals} aboveOutcome={!!outcome} onClose={() => agent.update(dismissSheet)} />}
              <OutcomeSlot
                outcome={outcome}
                onUndo={(undoId) => undoLatest(undoId)}
                onUndoSend={props.onUndoSend}
                onUndoPending={(id) => card_({ kind: 'undo', undoId: id })}
                onAcceptOffer={(o) => {
                  agent.update(declineOffer);
                  card_(o.cardAction);
                }}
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
                labels={actionLabels}
                onRemind={remind}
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
          traces={view.voice.traces}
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
    </ToolsContext.Provider>
  );
}
