'use client';

/**
 * Top row of voice mode: the state chip (the screen's ONE status region), what
 * the session is about — "Sender — Subject (N)", or "Inbox" when no thread is
 * open — and End. No mail rendering here, so the dev harness can use it as is.
 */
import { motion } from 'framer-motion';
import { ChevronDown, X } from 'lucide-react';
import type { VoiceState } from '@/lib/voice/turn-manager';
import { VoiceStateChip } from './VoiceStatus';

export interface VoiceHeaderTitle {
  sender: string;
  subject: string;
  /** Messages in the thread. */
  count: number;
}

export interface VoiceHeaderBarProps {
  /** null = no thread open: the session is about the inbox. */
  title: VoiceHeaderTitle | null;
  state: VoiceState;
  /** Running tool label ("Archiving…"). */
  activity?: string | null;
  onLevel: (fn: (level: number) => void) => () => void;
  expanded?: boolean;
  /** Absent = the title is not expandable. */
  onToggle?: () => void;
  onClose: () => void;
}

export function VoiceHeaderBar({ title, state, activity, onLevel, expanded = false, onToggle, onClose }: VoiceHeaderBarProps) {
  return (
    <div className="flex items-center gap-2.5 px-4 py-2.5">
      <VoiceStateChip state={state} label={state === 'acting' ? activity : null} onLevel={onLevel} compact announce />
      {title ? (
        <button onClick={onToggle} disabled={!onToggle} className="flex-1 flex items-center gap-1.5 min-w-0 text-left" aria-expanded={expanded} data-testid="voice-title" data-title="thread">
          <span className="text-xs font-medium flex-shrink-0" style={{ color: 'rgb(147, 197, 253)' }}>{title.sender}</span>
          <span className="text-xs mx-0.5 opacity-30" style={{ color: 'var(--text-muted)' }}>—</span>
          <span className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>{title.subject || '(No Subject)'}</span>
          {title.count > 1 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full flex-shrink-0" style={{ background: 'rgba(147,197,253,0.1)', color: 'rgba(147,197,253,0.7)' }}>
              {title.count}
            </span>
          )}
          {onToggle && (
            <motion.div animate={{ rotate: expanded ? 180 : 0 }} transition={{ duration: 0.2 }} className="flex-shrink-0 ml-1">
              <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
            </motion.div>
          )}
        </button>
      ) : (
        <p className="flex-1 text-xs font-medium" style={{ color: 'var(--text-secondary)' }} data-testid="voice-title" data-title="inbox">
          Inbox
        </p>
      )}
      <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/5 transition-colors flex-shrink-0" style={{ color: 'var(--text-muted)' }} aria-label="End voice mode">
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
