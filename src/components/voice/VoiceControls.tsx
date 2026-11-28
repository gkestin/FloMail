'use client';

/**
 * Voice controls: the big mic state button (tap = send now while hearing,
 * interrupt while the agent is busy, start / resume otherwise), Pause/Resume,
 * Keyboard (typed turns go through the same brain stream; typing stops speech),
 * End, and the optional per-turn latency line.
 */
import { useState } from 'react';
import { ArrowUp, Keyboard, Loader2, Mic, Pause, Play, RotateCcw, Send, Square, X } from 'lucide-react';
import type { VoiceState } from '@/lib/voice/turn-manager';
import { STATE_COLOR, STATE_LABEL, VoiceStateChip } from './VoiceStatus';

export interface VoiceControlsProps {
  state: VoiceState;
  /** What the agent is doing right now ("Archiving…"), shown instead of "Working…". */
  activity?: string | null;
  needsGesture?: boolean;
  timings?: string | null;
  showTimings?: boolean;
  onLevel: (fn: (level: number) => void) => () => void;
  onTap: () => void;
  onPause: () => void;
  onResume: () => void;
  onEnd: () => void;
  onSendText: (text: string) => void;
  onTyping: () => void;
  /** No header chip on this screen: the chip under the mic is the status region. */
  announceState?: boolean;
}

const ROUND_BUTTON = 'p-2.5 rounded-full transition-colors';

function micHint(state: VoiceState, needsGesture: boolean): string {
  if (needsGesture) return 'Tap to start';
  switch (state) {
    case 'hearing':
      return 'Tap to send now';
    case 'speaking':
    case 'thinking':
    case 'acting':
      return 'Tap to interrupt';
    case 'paused':
      return 'Tap to resume';
    case 'idle':
      return 'Tap to start';
    case 'error':
      return 'Tap to reconnect';
    case 'connecting':
      return 'Connecting…';
    default:
      return 'Just start speaking';
  }
}

function MicIcon({ state }: { state: VoiceState }) {
  const cls = 'w-6 h-6';
  if (state === 'connecting') return <Loader2 className={`${cls} animate-spin`} />;
  if (state === 'hearing') return <ArrowUp className={cls} />;
  if (state === 'speaking' || state === 'thinking' || state === 'acting') return <Square className="w-5 h-5" />;
  if (state === 'paused') return <Play className={cls} />;
  if (state === 'error') return <RotateCcw className={cls} />;
  return <Mic className={cls} />;
}

export function VoiceControls({ state, activity, needsGesture = false, timings, showTimings, onLevel, onTap, onPause, onResume, onEnd, onSendText, onTyping, announceState = false }: VoiceControlsProps) {
  const [showInput, setShowInput] = useState(false);
  const [typed, setTyped] = useState('');
  const color = STATE_COLOR[state];
  const live = state !== 'idle' && state !== 'paused' && state !== 'error' && state !== 'connecting';
  const hint = micHint(state, needsGesture);
  const label = state === 'acting' && activity ? activity : needsGesture ? 'Tap the mic to start' : STATE_LABEL[state];

  const submit = (): void => {
    const text = typed.trim();
    if (!text) return;
    setTyped('');
    setShowInput(false);
    onSendText(text);
  };

  return (
    <div className="flex-shrink-0 px-4 pt-2 pb-3" style={{ borderTop: '1px solid var(--border-subtle)' }} data-testid="voice-controls">
      {showInput && (
        <div className="flex items-center gap-2 mb-2">
          <input
            autoFocus
            value={typed}
            onChange={(e) => {
              if (!typed && e.target.value) onTyping();
              setTyped(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
              if (e.key === 'Escape') setShowInput(false);
            }}
            placeholder="Type a message…"
            aria-label="Type a message"
            className="flex-1 min-w-0 px-3 py-2 rounded-full text-sm border focus:outline-none focus:ring-1"
            style={{ background: 'rgba(255,255,255,0.05)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
            data-testid="voice-input"
          />
          <button onClick={submit} disabled={!typed.trim()} className="p-2 rounded-full text-white disabled:opacity-30" style={{ background: 'linear-gradient(135deg, rgb(168,85,247), rgb(6,182,212))' }} aria-label="Send">
            <Send className="w-4 h-4" />
          </button>
          <button onClick={() => { setShowInput(false); setTyped(''); }} className="p-2 rounded-full hover:bg-white/5" style={{ color: 'var(--text-muted)' }} aria-label="Close keyboard">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className="flex items-center">
        <div className="flex-1 flex items-center gap-2">
          <button
            onClick={state === 'paused' ? onResume : onPause}
            disabled={!live && state !== 'paused'}
            className={`${ROUND_BUTTON} disabled:opacity-30`}
            style={{ background: state === 'paused' ? 'rgba(6,182,212,0.15)' : 'rgba(255,255,255,0.05)', color: state === 'paused' ? 'rgb(6,182,212)' : 'var(--text-secondary)' }}
            title={state === 'paused' ? 'Resume' : 'Pause (closes the mic)'}
            aria-label={state === 'paused' ? 'Resume' : 'Pause'}
            data-testid="voice-pause"
          >
            {state === 'paused' ? <Play className="w-5 h-5" /> : <Pause className="w-5 h-5" />}
          </button>
          <button onClick={() => setShowInput((v) => !v)} className={ROUND_BUTTON} style={{ background: showInput ? 'rgba(168,85,247,0.15)' : 'rgba(255,255,255,0.05)', color: showInput ? 'rgb(192,132,252)' : 'var(--text-secondary)' }} title="Type a message" aria-label="Type a message" data-testid="voice-keyboard">
            <Keyboard className="w-5 h-5" />
          </button>
        </div>

        <div className="flex flex-col items-center gap-1.5">
          <button
            onClick={onTap}
            disabled={state === 'connecting'}
            className="w-14 h-14 rounded-full flex items-center justify-center text-white transition-transform active:scale-95"
            style={{ background: live || state === 'connecting' ? color : 'linear-gradient(135deg, rgb(168,85,247), rgb(6,182,212))', boxShadow: live ? `0 0 0 4px ${color}33, 0 0 18px ${color}55` : 'none', transition: 'background 0.4s ease, box-shadow 0.4s ease' }}
            title={hint}
            aria-label={hint}
            data-testid="voice-mic"
          >
            <MicIcon state={needsGesture ? 'idle' : state} />
          </button>
          <VoiceStateChip state={state} label={label} onLevel={onLevel} compact announce={announceState} />
        </div>

        <div className="flex-1 flex justify-end">
          <button onClick={onEnd} className="px-4 py-2 rounded-full text-xs font-medium" style={{ background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }} data-testid="voice-end">
            End
          </button>
        </div>
      </div>

      {showTimings && timings && (
        <p className="mt-1.5 text-center text-[10px] font-mono truncate" style={{ color: 'var(--text-muted)' }} data-testid="voice-timings">
          {timings}
        </p>
      )}
    </div>
  );
}
