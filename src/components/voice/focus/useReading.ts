'use client';

/**
 * Reading on the focus screen (docs/VOICE-UX.md §7.5–7.6, §9): one Reader per
 * email (its place outlives the card: "Continue · 1:10 left"), started by the
 * server's `reading` event; the reading view, the transport, the local control
 * words, the place report for every turn, the question aside and the automatic
 * resume ("Back to the email —") after 1 s with no voice activity.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { AgentViewState, VoiceNote } from '@/lib/agent/view-model';
import type { VoiceSessionApi } from '@/lib/voice/session';
import { clock } from './model';
import { Reader, readerCommand, SPEED_PRESETS, type ReaderAudio, type ReaderSnapshot } from '@/lib/voice/reader';
import type { EventFeed } from './VoiceFocusScreen';
import type { ReadingAside } from './ReadingView';

/** After the answer, this long without any voice activity before the read goes on (§7.6.3). */
export const RESUME_QUIET_MS = 1000;
/** A false barge-in (nothing became a turn) resumes silently after this much quiet. */
const FALSE_BARGE_MS = 600;
const DETOUR_MAX_MS = 60_000;
const DETOUR_MAX_TURNS = 2;
/** The reading view closes this long after "End of message". */
const END_CLOSE_MS = 2000;

interface Detour {
  threadId: string;
  startedAt: number;
  requests: Array<{ text: string; at: number }>;
  /** Block the aside follows ("message.block" of the marker). */
  after: string;
  /** The read went on (the aside is a chip now) or the user took over. */
  done: boolean;
  /** Conditions for the automatic resume failed: "Paused · tap ▶ or say go on". */
  blocked: boolean;
}

export interface ReadingApi {
  /** The email whose reading view is open (null: none). */
  openFor: string | null;
  /**
   * v2: the email whose short-email intro is being read in place (`reading` reason 'intro',
   * VOICE-UX-V2 §11.2) — no reading view, no transport; the document is tinted where it is.
   */
  introFor: string | null;
  reader: (threadId: string | null) => Reader | null;
  snapshot: (threadId: string | null) => ReaderSnapshot | null;
  asides: (threadId: string, notes: VoiceNote[]) => ReadingAside[];
  /** Read row: "Continue · 1:10 left" when the email has a place. */
  continueLabel: (threadId: string) => string | null;
  /** Open the view and go on from the place. */
  continueReading: (threadId: string) => void;
  collapse: () => void;
  toggle: () => void;
  back: () => void;
  forward: () => void;
  cycleSpeed: () => void;
  speed: number;
  /** Dock status while the view is open. */
  status: { text: string; indicator: 'spk' | 'ring' } | null;
  /** The reader is playing (⏸) — the dock's right button stays the mic. */
  playing: boolean;
  /** The agent is answering a question mid-read (▶ skips the answer). */
  answering: boolean;
}

export function useReading(opts: {
  session: VoiceSessionApi;
  feed: EventFeed;
  view: AgentViewState;
  displayed: string | null;
  desktop: boolean;
  /** v2: the AI's words since `at` (the lane), to tell whether an answer mid-read asked something. Default: the card's notes (v1). */
  answerSince?: (threadId: string, at: number) => string | null;
}): ReadingApi {
  const { session, feed, view, displayed, desktop } = opts;
  const answerSinceRef = useRef(opts.answerSince);
  answerSinceRef.current = opts.answerSince;
  const [introFor, setIntroFor] = useState<string | null>(null);
  const engine = session.engine;
  const readers = useRef(new Map<string, Reader>());
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const seen = useRef(new Map<string, number>());
  const detour = useRef<Detour | null>(null);
  const folded = useRef(new Map<string, Array<{ text: string; at: number; after: string }>>());
  const displayedRef = useRef(displayed);
  displayedRef.current = displayed;
  const viewRef = useRef(view);
  viewRef.current = view;
  const [speed, setSpeedState] = useState(1);

  const audio = useMemo<ReaderAudio>(
    () => ({
      speak: (items, o) => engine?.readAloud(items, o) ?? false,
      stop: () => engine?.stopSpeech(),
      reveal: (key) => session.reveals.get(key),
    }),
    [engine, session.reveals],
  );

  const readerFor = useCallback((threadId: string | null) => (threadId ? readers.current.get(threadId) ?? null : null), []);

  // A `reading` event (read start / resume) starts that email's reader and opens its view.
  useEffect(() => {
    for (const card of Object.values(view.voice.cards)) {
      const r = card.reading;
      if (!r || seen.current.get(card.threadId) === r.seq) continue;
      seen.current.set(card.threadId, r.seq);
      let reader = readers.current.get(card.threadId);
      if (!reader || reader.plan.hash !== r.plan.hash) {
        reader = new Reader(r.plan, { audio, now: () => Date.now(), onChange: bump });
        readers.current.set(card.threadId, reader);
      }
      detour.current = null;
      if (r.reason === 'intro') {
        // A short email's intro: read in place, the view stays closed (§11.2).
        reader.start(r.startAt, r.plan, r.lead);
        setIntroFor(card.threadId);
        continue;
      }
      reader.start(r.startAt, r.plan);
      setIntroFor(null);
      setOpenFor(card.threadId);
    }
  }, [view.voice.cards, audio]);

  // Barge-in / a call / a turn that replaced the read: the reader keeps its place.
  useEffect(
    () =>
      engine?.onReadCut((why) => {
        for (const reader of readers.current.values()) reader.cut(why === 'pause' ? 'output' : 'barge');
      }),
    [engine],
  );

  // The view follows the card: another email on screen closes it (the place stays).
  useEffect(() => {
    if (openFor && openFor !== displayed) setOpenFor(null);
  }, [displayed, openFor]);

  const current = readerFor(openFor);
  const snap = current?.snapshot ?? null;

  // End of message: the view closes after 2 s.
  useEffect(() => {
    if (!snap?.finished || snap.state !== 'ended') return;
    const timer = setTimeout(() => setOpenFor(null), END_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [snap?.finished, snap?.state]);

  // Place reports and control words go to the engine through the feed.
  useEffect(() => {
    feed.readingReport = () => {
      const reader = readerFor(displayedRef.current);
      if (!reader) return null;
      const s = reader.snapshot;
      if (s.finished) return null;
      return reader.report();
    };
    feed.localCommand = (text) => {
      const reader = readerFor(displayedRef.current);
      const s = reader?.snapshot;
      // Only while this email has a reading place and the reader is reading or paused (§7.6.2, edge 13).
      if (!reader || !s || (s.state !== 'reading' && s.state !== 'paused') || !(s.place || s.marker)) return false;
      const cmd = readerCommand(text);
      if (!cmd) return false;
      if (detour.current) detour.current.done = true;
      setOpenFor(s.threadId);
      return reader.command(cmd, { current: engine?.speed ?? 1, set: (v) => applySpeed(v) });
    };
    return () => {
      feed.readingReport = null;
      feed.localCommand = null;
    };
  });

  const applySpeed = useCallback(
    (value: number) => {
      setSpeedState(value);
      const how = engine?.setSpeed(value);
      const reader = readerFor(openFor ?? displayedRef.current);
      if (!reader) return;
      if (how === 'context') reader.restartHere();
      else if (how === 'reconnect' && reader.snapshot.state === 'reading') {
        reader.pause('user');
        setTimeout(() => reader.resume(), 1500);
      }
    },
    [engine, openFor, readerFor],
  );

  // A question while the read is cut: the detour (aside after the marked paragraph).
  const lastUser = [...view.transcript].reverse().find((it) => it.kind === 'user' && !it.interim);
  const lastUserId = lastUser?.id;
  useEffect(() => {
    if (!lastUser || lastUser.kind !== 'user' || !openFor) return;
    const reader = readerFor(openFor);
    const s = reader?.snapshot;
    if (!s || s.state !== 'paused' || s.pauseReason !== 'barge' || !s.marker) return;
    const d = detour.current && detour.current.threadId === openFor && !detour.current.done ? detour.current : null;
    if (d) d.requests.push({ text: lastUser.text, at: Date.now() });
    else detour.current = { threadId: openFor, startedAt: Date.now(), requests: [{ text: lastUser.text, at: Date.now() }], after: `${s.marker.message}.${s.marker.block}`, done: false, blocked: false };
    bump();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastUserId]);

  // Automatic resume: after the answer and 1 s with no voice activity; a false barge-in resumes silently.
  const quiet = session.state === 'listening' && !view.busy;
  useEffect(() => {
    if (!quiet || !snap || snap.state !== 'paused' || snap.pauseReason !== 'barge' || !current) return;
    const d = detour.current && detour.current.threadId === snap.threadId && !detour.current.done ? detour.current : null;
    if (!d) {
      const timer = setTimeout(() => current.resume(), FALSE_BARGE_MS);
      return () => clearTimeout(timer);
    }
    if (d.blocked) return;
    const timer = setTimeout(() => {
      const v = viewRef.current;
      const card = v.voice.cards[d.threadId];
      const answerText = answerSinceRef.current ? answerSinceRef.current(d.threadId, d.startedAt - 50) : card?.notes.filter((n) => n.at >= d.startedAt - 50).at(-1)?.text;
      const asked = /\?\s*$/.test(answerText ?? '') || (!answerSinceRef.current && /\?\s*$/.test(v.voice.ephemeral?.at && v.voice.ephemeral.at >= d.startedAt ? v.voice.ephemeral.text : ''));
      const acted = !!v.voice.receipt && v.voice.receipt.at >= d.startedAt;
      const long = d.requests.length > DETOUR_MAX_TURNS || Date.now() - d.startedAt > DETOUR_MAX_MS;
      if (asked || acted || long || v.draft) {
        d.blocked = true;
        bump();
        return;
      }
      d.done = true;
      const list = folded.current.get(d.threadId) ?? [];
      for (const r of d.requests) list.push({ text: r.text, at: r.at, after: d.after });
      folded.current.set(d.threadId, list);
      current.resume({ lead: true });
    }, RESUME_QUIET_MS);
    return () => clearTimeout(timer);
  }, [quiet, snap, current]);

  const asides = useCallback((threadId: string, notes: VoiceNote[]): ReadingAside[] => {
    const out: ReadingAside[] = [];
    const noteFor = (text: string, at: number): VoiceNote | undefined => notes.find((n) => n.request === text && n.at >= at - 50);
    for (const f of folded.current.get(threadId) ?? []) out.push({ after: f.after, note: noteFor(f.text, f.at), folded: true, request: f.text });
    const d = detour.current;
    if (d && d.threadId === threadId && !d.done) for (const r of d.requests) out.push({ after: d.after, note: noteFor(r.text, r.at), folded: false, request: r.text });
    return out;
  }, []);

  const toggle = useCallback(() => {
    const reader = readerFor(openFor);
    if (!reader) return;
    const s = reader.snapshot;
    if (s.state === 'reading') reader.pause('user');
    else {
      // ▶ while the agent answers mid-read skips the answer and resumes now.
      if (detour.current && !detour.current.done) {
        detour.current.done = true;
        const st = session.state;
        if (st === 'speaking' || st === 'thinking' || st === 'acting') session.tap();
      }
      reader.resume();
    }
  }, [openFor, readerFor, session]);

  const answering = !!snap && snap.state === 'paused' && !!detour.current && !detour.current.done && (session.state === 'speaking' || session.state === 'thinking' || session.state === 'acting');
  let status: ReadingApi['status'] = null;
  if (snap) {
    if (snap.state === 'reading') status = { text: `Reading · ${clock(current?.remainingSeconds(engine?.speed ?? speed) ?? 0)} left${desktop ? ' · Space to pause' : ''}`, indicator: 'spk' };
    else if (answering) status = { text: 'Answering · paused — ▶ skips the answer', indicator: 'spk' };
    else if (snap.state === 'paused') status = { text: 'Paused · tap ▶ or say “go on”', indicator: 'ring' };
    else status = { text: snap.finished ? 'End of message' : 'Stopped · ▶ continues', indicator: 'ring' };
  }

  // An intro read that ended (or a read of anything else) is no longer "in place".
  const introSnap = readerFor(introFor)?.snapshot;
  useEffect(() => {
    if (introFor && (introSnap?.state !== 'reading' || openFor === introFor)) setIntroFor(null);
  }, [introFor, introSnap?.state, openFor]);

  return {
    openFor,
    introFor,
    reader: readerFor,
    snapshot: (id) => readerFor(id)?.snapshot ?? null,
    asides,
    continueLabel: (id) => {
      const reader = readerFor(id);
      const s = reader?.snapshot;
      if (!reader || !s || s.finished || !(s.marker || s.place)) return null;
      return `Continue · ${clock(reader.remainingSeconds(engine?.speed ?? speed))} left`;
    },
    continueReading: (id) => {
      const reader = readerFor(id);
      if (!reader) return;
      setOpenFor(id);
      reader.resume();
    },
    collapse: () => {
      readerFor(openFor)?.pause('collapse');
      setOpenFor(null);
    },
    toggle,
    back: () => readerFor(openFor)?.repeat(),
    forward: () => readerFor(openFor)?.skipBlock(),
    cycleSpeed: () => {
      const cur = engine?.speed ?? speed;
      const i = SPEED_PRESETS.findIndex((p) => Math.abs(p - cur) < 0.05);
      applySpeed(SPEED_PRESETS[(i + 1) % SPEED_PRESETS.length]);
    },
    speed: engine?.speed ?? speed,
    status,
    playing: snap?.state === 'reading',
    answering,
  };
}
