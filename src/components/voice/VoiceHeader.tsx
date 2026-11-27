'use client';

/**
 * Voice mode header: state chip + "Sender — Subject (N)" that expands to the
 * thread. While an email is being read aloud its message is highlighted and
 * scrolled into view (docs/VOICE-V3.md §3.9: say the gist, show the detail).
 */
import { useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ChevronDown, X } from 'lucide-react';
import { ProfessionalEmailRenderer } from '../ProfessionalEmailRenderer';
import type { EmailThread } from '@/types';
import type { VoiceState } from '@/lib/voice/turn-manager';
import { VoiceStateChip } from './VoiceStatus';

export interface VoiceHeaderProps {
  thread?: EmailThread;
  state: VoiceState;
  /** Running tool label ("Archiving…"). */
  activity?: string | null;
  onLevel: (fn: (level: number) => void) => () => void;
  expanded: boolean;
  onToggle: () => void;
  /** Message currently being read aloud. */
  readingMessageId?: string | null;
  onClose: () => void;
}

export function VoiceHeader({ thread, state, activity, onLevel, expanded, onToggle, readingMessageId, onClose }: VoiceHeaderProps) {
  const last = thread?.messages[thread.messages.length - 1];
  const sender = last?.from?.name || last?.from?.email?.split('@')[0] || '';
  const readingRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (expanded && readingMessageId) readingRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [expanded, readingMessageId]);

  return (
    <div className="flex-shrink-0" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
      <div className="flex items-center gap-2.5 px-4 py-2.5">
        <VoiceStateChip state={state} label={state === 'acting' ? activity : null} onLevel={onLevel} compact />
        {thread && thread.messages.length > 0 ? (
          <button onClick={onToggle} className="flex-1 flex items-center gap-1.5 min-w-0 text-left" aria-expanded={expanded}>
            <span className="text-xs font-medium flex-shrink-0" style={{ color: 'rgb(147, 197, 253)' }}>{sender}</span>
            <span className="text-xs mx-0.5 opacity-30" style={{ color: 'var(--text-muted)' }}>—</span>
            <span className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>{thread.subject || '(No Subject)'}</span>
            {thread.messages.length > 1 && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full flex-shrink-0" style={{ background: 'rgba(147,197,253,0.1)', color: 'rgba(147,197,253,0.7)' }}>
                {thread.messages.length}
              </span>
            )}
            <motion.div animate={{ rotate: expanded ? 180 : 0 }} transition={{ duration: 0.2 }} className="flex-shrink-0 ml-1">
              <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
            </motion.div>
          </button>
        ) : (
          <p className="flex-1 text-xs" style={{ color: 'var(--text-muted)' }}>Voice mode</p>
        )}
        <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/5 transition-colors flex-shrink-0" style={{ color: 'var(--text-muted)' }} aria-label="End voice mode">
          <X className="w-4 h-4" />
        </button>
      </div>

      <AnimatePresence>
        {expanded && thread && thread.messages.length > 0 && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
            <div className="px-4 pb-3 overflow-y-auto space-y-3" style={{ maxHeight: '60vh', borderTop: '1px solid var(--border-subtle)' }}>
              {thread.messages.map((msg, idx) => {
                const reading = !!readingMessageId && msg.id === readingMessageId;
                return (
                  <div
                    key={msg.id || idx}
                    ref={reading ? readingRef : undefined}
                    className="rounded-lg transition-colors"
                    style={reading ? { background: 'rgba(168,85,247,0.07)', boxShadow: 'inset 2px 0 0 rgb(168,85,247)', padding: '2px 8px' } : undefined}
                    data-reading={reading ? 'true' : undefined}
                  >
                    <div className="flex items-center gap-2 mb-1 mt-2">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>{msg.from?.name || msg.from?.email || 'Unknown'}</span>
                      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>{new Date(msg.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
                      {reading && <span className="text-[10px] text-purple-300">Reading</span>}
                    </div>
                    <ProfessionalEmailRenderer message={msg} />
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
