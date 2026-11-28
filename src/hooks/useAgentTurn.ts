'use client';

/**
 * Brain session hook shared by text mode (ChatInterface) and voice mode
 * (VoiceMode): runs every UIEvent through the ONE reducer (lib/agent-client
 * applyUIEvent) and hands each event + the resulting view state to the
 * consumer. Text mode sends turns with `sendTurn`; voice mode streams its own
 * turns (lib/voice/engine) and feeds the events in through `dispatch`.
 *
 * Also owns the undo-send clock for v2: on `send_pending` it arms a timer that
 * commits via /api/agent/commit-send, prefetches an ID token for the
 * `pagehide` sendBeacon path, and exposes undo/commit-now for the UI.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EmailDraft } from '@/types';
import type { AgentMode, PendingSend, SessionFocus, UIEvent } from '@/lib/agent/types';
import {
  addTranscriptItem,
  agentAction,
  applyUIEvent,
  commitSend,
  commitSendBeacon,
  consumeNavigate,
  fetchSession,
  getIdToken,
  initialAgentView,
  patchSession,
  resolveCommitFromSession,
  streamTurn,
  userTz,
  type AgentActionKind,
  type AgentActionResponse,
  type AgentViewState,
  type NavigateTarget,
  type NewTranscriptItem,
} from '@/lib/agent-client';

export interface UseAgentTurnOptions {
  enabled: boolean;
  sessionId: string | null;
  mode: AgentMode;
  modelId?: string;
  /** Current on-screen focus (folder, thread, queue) sent with each turn. */
  getFocus: () => Partial<SessionFocus> | undefined;
  /** Current on-screen draft (user edits included) sent with each turn / action. */
  getDraft: () => EmailDraft | null;
  /** Called for every event after the reducer ran (projection into local UI state). */
  onEvent?: (event: UIEvent, state: AgentViewState) => void;
  onNavigate?: (target: NavigateTarget) => void;
}

export interface AgentActionExtra {
  text?: string;
  draft?: EmailDraft | null;
  /** confirm_batch / cancel_batch */
  batchId?: string;
  threadIds?: string[];
}

export interface AgentTurnApi {
  state: AgentViewState;
  sendTurn: (text: string) => Promise<void>;
  cancel: () => void;
  runAction: (kind: AgentActionKind, extra?: AgentActionExtra) => Promise<boolean>;
  /**
   * Same request and the same undo-send bookkeeping as `runAction`, but the caller
   * applies the response (voice mode routes the events through its speech queue).
   */
  performAction: (kind: AgentActionKind, extra: AgentActionExtra | undefined, apply: (response: AgentActionResponse) => void) => Promise<boolean>;
  /** Debounced PATCH of the DraftCard's edits to the session. */
  onDraftChanged: (draft: EmailDraft) => void;
  /** Commit a pending send right now (thread change / unmount). */
  commitNow: () => Promise<void>;
  /** Push the client commit back (user started talking: a spoken "undo" must win). */
  extendCommit: (ms: number) => void;
  /** Whether a send is inside its undo window. */
  hasPendingSend: () => boolean;
  /** Feed an event from another transport (the voice engine's turn stream, action responses). */
  dispatch: (event: UIEvent) => AgentViewState;
  /** Apply a client-side change (the live voice bubble, an interrupted turn); returns the new state. */
  update: (fn: (state: AgentViewState) => AgentViewState) => AgentViewState;
  /** Add a client-side transcript item ("Now viewing" divider). */
  addItem: (item: NewTranscriptItem) => void;
  /** Replace the whole view state (e.g. restoring history on mount). */
  replaceState: (state: AgentViewState) => void;
}

const DRAFT_PATCH_DEBOUNCE_MS = 500;
/** Wait before re-checking a commit the server reported as retrying / in progress. */
const COMMIT_RECHECK_MS = 15_000;
/** An undo that failed on the network is tried once more before giving up. */
const UNDO_RETRY_MS = 300;

interface ArmedSend {
  /** Session the send belongs to — captured when it was armed, so a later thread change cannot redirect the commit. */
  sessionId: string;
  pending: PendingSend;
  deadline: number;
}

export function useAgentTurn(opts: UseAgentTurnOptions): AgentTurnApi {
  const [state, setState] = useState<AgentViewState>(() => initialAgentView(opts.mode));
  const stateRef = useRef(state);
  stateRef.current = state;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const abortRef = useRef<AbortController | null>(null);
  const commitTimerRef = useRef<NodeJS.Timeout | null>(null);
  const beaconTokenRef = useRef<string | null>(null);
  const draftPatchTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastDraftRef = useRef<EmailDraft | null>(null);
  const armedRef = useRef<ArmedSend | null>(null);

  const dispatch = useCallback((event: UIEvent): AgentViewState => {
    if (event.type === 'send_pending' && optsRef.current.sessionId) {
      armedRef.current = { sessionId: optsRef.current.sessionId, pending: event.pending, deadline: event.pending.commitAt };
    } else if (event.type === 'send_committed' || event.type === 'send_cancelled') {
      armedRef.current = null;
    }
    const next = applyUIEvent(stateRef.current, event);
    stateRef.current = next;
    setState(next);
    optsRef.current.onEvent?.(event, next);
    if (next.navigateRequest) {
      const target = next.navigateRequest.target;
      stateRef.current = consumeNavigate(next);
      setState(stateRef.current);
      optsRef.current.onNavigate?.(target);
    }
    return next;
  }, []);

  const clearCommitTimer = useCallback(() => {
    if (commitTimerRef.current) clearTimeout(commitTimerRef.current);
    commitTimerRef.current = null;
  }, []);

  const armTimer = useCallback((fn: () => void, delayMs: number) => {
    if (commitTimerRef.current) clearTimeout(commitTimerRef.current);
    commitTimerRef.current = setTimeout(() => {
      commitTimerRef.current = null;
      fn();
    }, Math.max(0, delayMs));
  }, []);

  /**
   * The server has no pendingSend for this session ('none'): it was committed
   * (cron / another tab) or cancelled (undo elsewhere). Only a `send_committed`
   * event is proof of sending, so look at the live session: the draft is gone
   * once drafts.send ran and still there after a cancel.
   */
  const resolveUnknownOutcome = useCallback(async (armed: ArmedSend) => {
    let verdict: ReturnType<typeof resolveCommitFromSession> = 'unknown';
    let session: Awaited<ReturnType<typeof fetchSession>> = null;
    try {
      session = await fetchSession(armed.sessionId);
      verdict = resolveCommitFromSession(session, armed.pending);
    } catch {
      verdict = 'unknown';
    }
    if (verdict === 'sent') {
      dispatch({ type: 'send_committed', draftId: armed.pending.draftId, to: armed.pending.to });
      return;
    }
    dispatch({ type: 'send_cancelled', draftId: armed.pending.draftId });
    if (verdict === 'cancelled') {
      if (session?.draft) dispatch({ type: 'draft', draft: session.draft });
      dispatch({ type: 'notice', text: 'That send was cancelled elsewhere; the draft is still here.' });
      return;
    }
    dispatch({ type: 'notice', text: `Couldn't confirm whether the email to ${armed.pending.to.join(', ')} went out — check Sent in Gmail.` });
  }, [dispatch]);

  const commitNow = useCallback(async () => {
    const armed = armedRef.current;
    clearCommitTimer();
    if (!armed) return;
    const { pending, sessionId } = armed;
    try {
      const outcome = await commitSend(sessionId);
      switch (outcome.status) {
        case 'sent':
        case 'already_gone':
          dispatch({ type: 'send_committed', draftId: pending.draftId, to: pending.to });
          return;
        case 'failed':
          dispatch({ type: 'send_cancelled', draftId: pending.draftId });
          if (lastDraftRef.current) dispatch({ type: 'draft', draft: lastDraftRef.current });
          dispatch({ type: 'error', text: `Couldn't send to ${pending.to.join(', ')} — it is still saved as a draft.` });
          return;
        case 'retrying':
        case 'in_progress':
          // Still pending server-side (undo still works); the sweeper retries too. Re-check soon.
          if (outcome.status === 'retrying') dispatch({ type: 'notice', text: 'Gmail is slow — still trying to send. You can still undo.' });
          armTimer(() => void commitNow(), COMMIT_RECHECK_MS);
          return;
        case 'none':
          await resolveUnknownOutcome(armed);
          return;
        default:
          armTimer(() => void commitNow(), COMMIT_RECHECK_MS);
      }
    } catch (e) {
      dispatch({ type: 'error', text: `Send failed: ${e instanceof Error ? e.message : String(e)}. The draft is still in Gmail.` });
    }
  }, [armTimer, clearCommitTimer, dispatch, resolveUnknownOutcome]);

  // Arm the commit timer + beacon token whenever a send becomes pending.
  useEffect(() => {
    const pending = state.pendingSend;
    if (!pending) {
      clearCommitTimer();
      return;
    }
    if (commitTimerRef.current) return;
    armTimer(() => void commitNow(), pending.commitAt - Date.now());
    getIdToken().then((t) => { beaconTokenRef.current = t; }).catch(() => undefined);
  }, [state.pendingSend, armTimer, clearCommitTimer, commitNow]);

  /** User started talking: give a spoken "undo" ~3 s to land before the client commits. */
  const extendCommit = useCallback((ms: number) => {
    const armed = armedRef.current;
    if (!armed || !commitTimerRef.current) return;
    const remaining = armed.deadline - Date.now();
    const delay = Math.max(remaining, ms);
    armed.deadline = Date.now() + delay;
    armTimer(() => void commitNow(), delay);
  }, [armTimer, commitNow]);

  // Tab close: beacon the commit (the draft stays in Gmail if this fails).
  useEffect(() => {
    const onPageHide = (): void => {
      const armed = armedRef.current;
      if (!armed) return;
      clearCommitTimer();
      if (beaconTokenRef.current) commitSendBeacon(armed.sessionId, beaconTokenRef.current);
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [clearCommitTimer]);

  // Remember the last draft so a failed commit can put it back on screen.
  useEffect(() => {
    if (state.draft) lastDraftRef.current = state.draft;
  }, [state.draft]);

  const sendTurn = useCallback(async (text: string) => {
    const { sessionId, mode, modelId, getFocus, getDraft } = optsRef.current;
    if (!sessionId || !text.trim()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    dispatch({ type: 'status', text: 'Thinking…' });
    try {
      const events = streamTurn(
        { sessionId, mode, text: text.trim(), tz: userTz(), modelId, focus: getFocus(), draft: getDraft() },
        controller.signal,
      );
      for await (const event of events) dispatch(event);
    } catch (e) {
      if (controller.signal.aborted) return;
      dispatch({ type: 'error', text: e instanceof Error ? e.message : 'The agent could not answer.' });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (stateRef.current.busy || stateRef.current.status) dispatch({ type: 'turn_done' });
    }
  }, [dispatch]);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    dispatch({ type: 'turn_done' });
  }, [dispatch]);

  const performAction = useCallback(async (kind: AgentActionKind, extra: AgentActionExtra | undefined, apply: (response: AgentActionResponse) => void) => {
    const { mode, getFocus, getDraft } = optsRef.current;
    // Undo always targets the session that armed the send, whatever is on screen now.
    const sessionId = kind === 'undo_send' ? armedRef.current?.sessionId ?? optsRef.current.sessionId : optsRef.current.sessionId;
    if (!sessionId) return false;
    if (kind === 'undo_send') clearCommitTimer();
    const request = {
      sessionId,
      kind,
      mode,
      text: extra?.text,
      draft: extra && 'draft' in extra ? extra.draft : getDraft(),
      focus: getFocus(),
      batchId: extra?.batchId,
      threadIds: extra?.threadIds,
    };
    try {
      let res: AgentActionResponse;
      try {
        res = await agentAction(request);
      } catch (e) {
        // The server's undo is idempotent: one more try beats letting the send go out.
        if (kind !== 'undo_send') throw e;
        await new Promise((resolve) => setTimeout(resolve, UNDO_RETRY_MS));
        res = await agentAction(request);
      }
      apply(res);
      // Undo refused (already being sent / gone): find out what happened instead of leaving the banner up.
      if (kind === 'undo_send' && !res.ok && armedRef.current) void commitNow();
      return res.ok;
    } catch (e) {
      dispatch({ type: 'error', text: e instanceof Error ? e.message : 'Action failed' });
      if (kind === 'undo_send' && armedRef.current) armTimer(() => void commitNow(), 2_000);
      return false;
    }
  }, [armTimer, clearCommitTimer, commitNow, dispatch]);

  const runAction = useCallback(
    (kind: AgentActionKind, extra?: AgentActionExtra) => performAction(kind, extra, (res) => res.events.forEach(dispatch)),
    [dispatch, performAction],
  );

  const onDraftChanged = useCallback((draft: EmailDraft) => {
    lastDraftRef.current = draft;
    const sessionId = optsRef.current.sessionId;
    if (!sessionId || !optsRef.current.enabled) return;
    if (draftPatchTimerRef.current) clearTimeout(draftPatchTimerRef.current);
    draftPatchTimerRef.current = setTimeout(() => {
      draftPatchTimerRef.current = null;
      patchSession({ sessionId, draft }).catch(() => undefined);
    }, DRAFT_PATCH_DEBOUNCE_MS);
  }, []);

  const hasPendingSend = useCallback(() => !!stateRef.current.pendingSend, []);

  const update = useCallback((fn: (current: AgentViewState) => AgentViewState): AgentViewState => {
    const next = fn(stateRef.current);
    if (next !== stateRef.current) {
      stateRef.current = next;
      setState(next);
    }
    return next;
  }, []);

  const addItem = useCallback((item: NewTranscriptItem) => {
    update((current) => addTranscriptItem(current, item));
  }, [update]);

  const replaceState = useCallback((next: AgentViewState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => () => {
    abortRef.current?.abort();
    if (draftPatchTimerRef.current) clearTimeout(draftPatchTimerRef.current);
  }, []);

  return { state, sendTurn, cancel, runAction, performAction, onDraftChanged, commitNow, extendCommit, hasPendingSend, dispatch, update, addItem, replaceState };
}
