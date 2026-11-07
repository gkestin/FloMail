'use client';

/**
 * v2 text-mode hook: sends a turn to POST /api/agent/turn, runs every UIEvent
 * through the shared reducer (lib/agent-client applyUIEvent) and hands each
 * event + the resulting view state to the consumer so existing UI state
 * (ChatInterface messages, DraftCard, undo-send, post-send chips) keeps working.
 *
 * Also owns the undo-send clock for v2: on `send_pending` it arms a timer that
 * commits via /api/agent/commit-send, prefetches an ID token for the
 * `pagehide` sendBeacon path, and exposes undo/commit-now for the UI.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EmailDraft } from '@/types';
import type { AgentMode, SessionFocus, UIEvent } from '@/lib/agent/types';
import {
  addTranscriptItem,
  agentAction,
  applyUIEvent,
  commitSend,
  commitSendBeacon,
  consumeNavigate,
  getIdToken,
  initialAgentView,
  patchSession,
  streamTurn,
  userTz,
  type AgentActionKind,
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
  /** Debounced PATCH of the DraftCard's edits to the session. */
  onDraftChanged: (draft: EmailDraft) => void;
  /** Commit a pending send right now (thread change / unmount). */
  commitNow: () => Promise<void>;
  /** Whether a send is inside its undo window. */
  hasPendingSend: () => boolean;
  /** Feed an event from another transport (Firestore events in voice mode, action responses). */
  dispatch: (event: UIEvent) => AgentViewState;
  /** Add a client-side transcript item (user speech, "Now viewing" divider). */
  addItem: (item: NewTranscriptItem) => void;
  /** Replace the whole view state (e.g. restoring history on mount). */
  replaceState: (state: AgentViewState) => void;
}

const DRAFT_PATCH_DEBOUNCE_MS = 500;

export function useAgentTurn(opts: UseAgentTurnOptions): AgentTurnApi {
  const [state, setState] = useState<AgentViewState>(initialAgentView);
  const stateRef = useRef(state);
  stateRef.current = state;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const abortRef = useRef<AbortController | null>(null);
  const commitTimerRef = useRef<NodeJS.Timeout | null>(null);
  const beaconTokenRef = useRef<string | null>(null);
  const draftPatchTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastDraftRef = useRef<EmailDraft | null>(null);

  const dispatch = useCallback((event: UIEvent): AgentViewState => {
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

  const commitNow = useCallback(async () => {
    const pending = stateRef.current.pendingSend;
    const sessionId = optsRef.current.sessionId;
    clearCommitTimer();
    if (!pending || !sessionId) return;
    try {
      const outcome = await commitSend(sessionId);
      // 'none' = already committed elsewhere (cron sweeper / another tab) — the mail went out.
      if (outcome.status === 'sent' || outcome.status === 'already_gone' || outcome.status === 'none') {
        dispatch({ type: 'send_committed', draftId: pending.draftId, to: pending.to });
      } else if (outcome.status === 'failed') {
        dispatch({ type: 'send_cancelled', draftId: pending.draftId });
        if (lastDraftRef.current) dispatch({ type: 'draft', draft: lastDraftRef.current });
        dispatch({ type: 'error', text: `Couldn't send to ${pending.to.join(', ')} — it is still saved as a draft.` });
      } else {
        dispatch({ type: 'send_cancelled', draftId: pending.draftId });
      }
    } catch (e) {
      dispatch({ type: 'error', text: `Send failed: ${e instanceof Error ? e.message : String(e)}. The draft is still in Gmail.` });
    }
  }, [clearCommitTimer, dispatch]);

  // Arm the commit timer + beacon token whenever a send becomes pending.
  useEffect(() => {
    const pending = state.pendingSend;
    if (!pending) {
      clearCommitTimer();
      return;
    }
    if (commitTimerRef.current) return;
    const delay = Math.max(0, pending.commitAt - Date.now());
    commitTimerRef.current = setTimeout(() => void commitNow(), delay);
    getIdToken().then((t) => { beaconTokenRef.current = t; }).catch(() => undefined);
  }, [state.pendingSend, clearCommitTimer, commitNow]);

  // Tab close: beacon the commit (the draft stays in Gmail if this fails).
  useEffect(() => {
    const onPageHide = (): void => {
      const pending = stateRef.current.pendingSend;
      const sessionId = optsRef.current.sessionId;
      if (!pending || !sessionId) return;
      clearCommitTimer();
      if (beaconTokenRef.current) commitSendBeacon(sessionId, beaconTokenRef.current);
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

  const runAction = useCallback(async (kind: AgentActionKind, extra?: AgentActionExtra) => {
    const { sessionId, mode, getFocus, getDraft } = optsRef.current;
    if (!sessionId) return false;
    if (kind === 'undo_send') clearCommitTimer();
    try {
      const res = await agentAction({
        sessionId,
        kind,
        mode,
        text: extra?.text,
        draft: extra && 'draft' in extra ? extra.draft : getDraft(),
        focus: getFocus(),
        batchId: extra?.batchId,
        threadIds: extra?.threadIds,
      });
      res.events.forEach(dispatch);
      return res.ok;
    } catch (e) {
      dispatch({ type: 'error', text: e instanceof Error ? e.message : 'Action failed' });
      return false;
    }
  }, [clearCommitTimer, dispatch]);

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

  const addItem = useCallback((item: NewTranscriptItem) => {
    const next = addTranscriptItem(stateRef.current, item);
    stateRef.current = next;
    setState(next);
  }, []);

  const replaceState = useCallback((next: AgentViewState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => () => {
    abortRef.current?.abort();
    if (draftPatchTimerRef.current) clearTimeout(draftPatchTimerRef.current);
  }, []);

  return { state, sendTurn, cancel, runAction, onDraftChanged, commitNow, hasPendingSend, dispatch, addItem, replaceState };
}
