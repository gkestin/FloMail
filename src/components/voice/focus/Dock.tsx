'use client';

/**
 * The dock (docs/VOICE-UX.md §6): fixed height; ⌨ on the left, the right button
 * (one glyph = one meaning), and a text column with the status line (always,
 * the one role="status") and under it a caption of ≤ 2 lines: the tail of the
 * user's live words, or an ephemeral agent line (§8.4) that fades 2 s after it
 * was spoken. Reading mode swaps ⌨ for the transport (ReadingDock).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { VoiceState } from '@/lib/voice/turn-manager';
import type { RevealStore } from '@/lib/voice/store';
import { useReveal } from '@/lib/voice/session';
import { Icon } from './icons';
import s from './focus.module.css';

/** No spinner under 1 s (L5). */
export const SLOW_MS = 1000;
const CONNECTING_LABEL_MS = 600;
const CAPTION_FADE_MS = 2000;

export type RightButton = 'mic' | 'muted' | 'stop' | 'resume' | 'blocked' | 'connecting';

export interface DockView {
  state: VoiceState;
  muted: boolean;
  needsGesture: boolean;
  error: string | null;
  /** Tool label while a tool runs ("Searching your mail…"). */
  activity: string | null;
  /** The user's words while they speak (interim). */
  live: string | null;
  /** The user's final words, while the agent thinks / works. */
  final: string | null;
  /** The agent's ephemeral line (ack / canned / words of a turn that acted). */
  ephemeral: { key: string; text: string; at: number } | null;
  /** An error that is not an action's (the turn failed …): the caption while it lasts (DOCK_ALERT_MS). */
  alert?: { id: string; text: string } | null;
  /** One-time hint or notice for the status line when idle (§13). */
  hint: string | null;
  /** A tool is still running (its label is `activity`): while its spoken status plays, the status line keeps the label (T9). */
  toolRunning?: boolean;
}

export function rightButtonFor(v: Pick<DockView, 'state' | 'muted' | 'error' | 'needsGesture'>, readingPlays = false): RightButton {
  if (v.error && /microphone|mic/i.test(v.error)) return 'blocked';
  if (v.state === 'paused' || v.state === 'idle' || v.state === 'error' || v.needsGesture) return 'resume';
  if (v.state === 'connecting') return 'connecting';
  // ■ = the agent is saying anything other than the email being read (§6); the read itself keeps the mic.
  if (!readingPlays && (v.state === 'thinking' || v.state === 'acting' || v.state === 'speaking')) return 'stop';
  return v.muted ? 'muted' : 'mic';
}

/** Re-renders once `ms` after `since` changes (thresholds like "Thinking…" after 1 s). */
function useElapsed(since: unknown, ms: number): boolean {
  const [passed, setPassed] = useState(false);
  useEffect(() => {
    setPassed(false);
    const timer = setTimeout(() => setPassed(true), ms);
    return () => clearTimeout(timer);
  }, [since, ms]);
  return passed;
}

function Bars({ onLevel }: { onLevel: (fn: (level: number) => void) => () => void }) {
  const refs = useRef<Array<HTMLElement | null>>([]);
  useEffect(
    () =>
      onLevel((level) => {
        const shape = [0.45, 0.8, 1, 0.7, 0.4];
        const v = Math.min(1, Math.sqrt(Math.max(0, level)) * 3.2);
        refs.current.forEach((el, i) => {
          if (el) el.style.height = `${Math.round(4 + 13 * v * shape[i])}px`;
        });
      }),
    [onLevel],
  );
  return (
    <div className={s.ind} aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => (
        <i key={i} ref={(el) => void (refs.current[i] = el)} className={s.bar} />
      ))}
    </div>
  );
}

function AgentCaption({ reveals, line, onFaded }: { reveals: RevealStore; line: { key: string; text: string; at: number }; onFaded: (key: string) => void }) {
  const reveal = useReveal(reveals, line.key);
  const [faded, setFaded] = useState(false);
  const status = reveal?.status;
  useEffect(() => {
    setFaded(false);
    if (status === 'speaking' || status === 'pending') return;
    const timer = setTimeout(() => {
      setFaded(true);
      onFaded(line.key);
    }, CAPTION_FADE_MS);
    return () => clearTimeout(timer);
  }, [status, line.key, onFaded]);
  const text = reveal && reveal.status !== 'done' ? line.text.slice(0, reveal.chars) : line.text;
  if (!text.trim()) return null;
  return (
    <div className={[s.cap, s.capAgent, faded ? s.capFaded : ''].join(' ')} data-testid="vf-caption" data-kind="agent">
      {text}
    </div>
  );
}

export interface DockProps {
  view: DockView;
  reveals: RevealStore;
  onLevel: (fn: (level: number) => void) => () => void;
  onRight: (button: RightButton) => void;
  onSendText: (text: string) => void;
  onTyping: () => void;
  inputOpen: boolean;
  onInputOpen: (open: boolean) => void;
  /** Reading mode: the transport row replaces ⌨ and the status line is one line (ReadingDock). */
  transport?: ReactNode;
  /** Reading status ("Reading · 1:10 left") replaces the conversational status. */
  readingStatus?: { text: string; indicator: 'spk' | 'ring' } | null;
  /** The read is playing: the right button stays the mic. */
  readingPlays?: boolean;
  /**
   * v2 (VOICE-UX-V2 §4.3): the dock shows no captions — your words and the AI's are in the lane;
   * its status line still names the state, on one line (§10.15).
   */
  captions?: boolean;
  className?: string;
}

export function Dock({ view, reveals, onLevel, onRight, onSendText, onTyping, inputOpen, onInputOpen, transport, readingStatus, readingPlays, captions = true, className }: DockProps) {
  const slowThinking = useElapsed(view.state, SLOW_MS);
  const slowConnect = useElapsed(view.state, CONNECTING_LABEL_MS);
  const [typed, setTyped] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // An agent line is shown once: faded, or talked over, it never comes back.
  const spent = useRef(new Set<string>());
  const [, rerender] = useState(0);
  const markSpent = useMemo(
    () => (key: string) => {
      if (spent.current.has(key)) return;
      spent.current.add(key);
      rerender((n) => n + 1);
    },
    [],
  );
  useEffect(() => {
    if (view.state === 'hearing' && view.ephemeral) spent.current.add(view.ephemeral.key);
  }, [view.state, view.ephemeral]);
  useEffect(() => {
    if (inputOpen) inputRef.current?.focus();
  }, [inputOpen]);

  const right = rightButtonFor(view, readingPlays);
  let indicator: ReactNode = <div className={s.ind}><i className={s.dot} /></div>;
  let status = 'Listening';
  let sweep = false;
  let caption: ReactNode = null;
  const ring = <div className={s.ind}><i className={s.ring} /></div>;
  const speaker = <div className={[s.ind, s.spkr].join(' ')}><Icon name="spk" small /></div>;

  if (right === 'blocked') {
    indicator = <div className={[s.ind, s.errIco].join(' ')}><Icon name="micoff" small /></div>;
    status = 'Microphone blocked · Fix';
  } else if (view.state === 'connecting') {
    indicator = ring;
    status = slowConnect ? 'Connecting…' : '';
  } else if (view.state === 'paused' || view.state === 'idle' || view.state === 'error') {
    indicator = ring;
    status = view.needsGesture ? 'Tap ▶ to start' : view.state === 'error' ? view.error ?? 'Voice stopped — tap to reconnect' : 'Paused — tap to resume';
  } else if (view.state === 'hearing') {
    indicator = <Bars onLevel={onLevel} />;
    status = 'Listening';
    if (view.live) {
      const words = view.live.trim().split(/\s+/);
      const tail = words.pop() ?? '';
      caption = (
        <div className={s.cap} data-testid="vf-caption" data-kind="user">
          {words.length ? `${words.join(' ')} ` : ''}
          <span className={s.capInterim}>{tail}</span>
        </div>
      );
    }
  } else if (view.state === 'thinking' || view.state === 'acting') {
    if (slowThinking) {
      sweep = true;
      status = view.state === 'acting' && view.activity ? view.activity : 'Thinking…';
    } else status = 'Listening';
    if (view.final) caption = <div className={s.cap} data-testid="vf-caption" data-kind="user">{view.final}</div>;
  } else if (view.state === 'speaking') {
    indicator = speaker;
    status = 'Speaking';
    // The spoken status of a slow tool (T6/T9): the caption says it in words, the status line keeps the tool's label —
    // never the same words twice.
    const said = view.ephemeral?.text.trim().toLowerCase();
    if (view.toolRunning && view.activity && view.activity.trim().toLowerCase() !== said) {
      status = view.activity;
      sweep = true;
    }
  } else if (view.muted) {
    indicator = <div className={[s.ind, s.spkr].join(' ')}><Icon name="micoff" small /></div>;
    status = 'Muted — tap to talk';
  } else if (view.hint) {
    status = view.hint;
  }
  if (readingStatus && view.state !== 'hearing' && view.state !== 'thinking' && view.state !== 'acting' && right !== 'blocked') {
    status = readingStatus.text;
    indicator = readingStatus.indicator === 'ring' ? ring : speaker;
  }
  if (!caption && view.alert && view.state !== 'hearing') {
    caption = (
      <div className={[s.cap, s.capErr].join(' ')} data-testid="vf-caption" data-kind="error" role="alert" key={view.alert.id}>
        {view.alert.text}
      </div>
    );
  }
  if (!caption && view.ephemeral && !spent.current.has(view.ephemeral.key) && (view.state === 'speaking' || view.state === 'listening' || view.state === 'thinking')) {
    caption = <AgentCaption key={view.ephemeral.key} reveals={reveals} line={view.ephemeral} onFaded={markSpent} />;
  }
  if (transport) caption = caption && view.state === 'hearing' ? caption : null;
  if (!captions) caption = null;

  const submit = (): void => {
    const text = typed.trim();
    if (!text) return;
    setTyped('');
    onInputOpen(false);
    onSendText(text);
  };

  const rightBtn = (
    <button
      className={[s.mic, right === 'muted' ? s.micOff : '', right === 'blocked' ? s.micBlocked : ''].join(' ')}
      onClick={() => onRight(right)}
      disabled={right === 'connecting'}
      aria-label={{ mic: 'Mute the microphone', muted: 'Unmute the microphone', stop: 'Stop', resume: 'Resume voice', blocked: 'Microphone blocked — fix', connecting: 'Connecting' }[right]}
      data-testid="vf-mic"
      data-button={right}
    >
      {right === 'stop' ? <i className={s.sq} /> : right === 'resume' ? <Icon name="play" /> : right === 'muted' || right === 'blocked' ? <Icon name="micoff" /> : <Icon name="mic" />}
    </button>
  );

  const statusLine = (
    <div className={s.sline}>
      {indicator}
      <span className={s.slineText} role="status" data-testid="vf-status" data-state={view.state} style={captions ? undefined : { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
        {status}
      </span>
      {sweep && <i className={s.sweep} aria-hidden="true" />}
    </div>
  );

  if (transport) {
    return (
      <div className={[s.dock, s.dockRd, className ?? ''].join(' ')} data-testid="vf-dock" data-mode="reading">
        {caption ?? statusLine}
        <div className={s.trow}>
          {transport}
          {rightBtn}
        </div>
      </div>
    );
  }

  return (
    <div className={[s.dock, className ?? ''].join(' ')} data-testid="vf-dock">
      {inputOpen ? (
        <div className={s.typeRow}>
          <button className={s.kb} onClick={() => onInputOpen(false)} aria-label="Close the keyboard">
            <Icon name="x" />
          </button>
          <input
            ref={inputRef}
            className={s.typeInput}
            value={typed}
            placeholder="Type to FloMail…"
            onChange={(e) => {
              setTyped(e.target.value);
              onTyping();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
              if (e.key === 'Escape') onInputOpen(false);
              e.stopPropagation();
            }}
            data-testid="vf-input"
          />
        </div>
      ) : (
        <>
          <button className={s.kb} onClick={() => onInputOpen(true)} aria-label="Type" data-testid="vf-keyboard">
            <Icon name="kb" />
          </button>
          <div className={s.tcol}>
            {statusLine}
            {caption}
          </div>
        </>
      )}
      {rightBtn}
    </div>
  );
}

/** Reading transport (§6): [1.0×] [⟲ sentence] [⏸/▶] [⟳ paragraph]; ⏸ is the one emphasized control while reading. */
export function Transport({ speed, playing, onSpeed, onBack, onToggle, onForward }: { speed: number; playing: boolean; onSpeed: () => void; onBack: () => void; onToggle: () => void; onForward: () => void }) {
  return (
    <>
      <button className={[s.tb, s.tbSpd].join(' ')} onClick={onSpeed} aria-label={`Speed ${speed.toFixed(1)}×`} data-testid="vf-speed">
        {speed.toFixed(1)}×
      </button>
      <button className={s.tb} onClick={onBack} aria-label="Repeat the sentence" data-testid="vf-repeat">
        <Icon name="back" />
      </button>
      <button className={[s.tb, s.tbMain].join(' ')} onClick={onToggle} aria-label={playing ? 'Pause' : 'Continue'} data-testid="vf-playpause" data-primary="1">
        <Icon name={playing ? 'pause' : 'play'} />
      </button>
      <button className={s.tb} onClick={onForward} aria-label="Next paragraph" data-testid="vf-next-para">
        <Icon name="fwd" />
      </button>
    </>
  );
}
