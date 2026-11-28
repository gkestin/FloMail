'use client';

/**
 * Voice mode header: state chip + "Sender — Subject (N)" that expands to the
 * thread ("Inbox" when the session has no thread open). While an email is being read aloud its message is highlighted and
 * scrolled into view (docs/VOICE-V3.md §3.9: say the gist, show the detail).
 */
import { useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ProfessionalEmailRenderer } from '../ProfessionalEmailRenderer';
import type { EmailThread } from '@/types';
import type { VoiceState } from '@/lib/voice/turn-manager';
import { VoiceHeaderBar } from './VoiceHeaderBar';

export interface VoiceHeaderProps {
  /** Absent = voice mode on the inbox (no thread open). */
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
  const title = thread && thread.messages.length > 0 ? { sender, subject: thread.subject || '', count: thread.messages.length } : null;

  useEffect(() => {
    if (expanded && readingMessageId) readingRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [expanded, readingMessageId]);

  return (
    <div className="flex-shrink-0" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
      <VoiceHeaderBar title={title} state={state} activity={activity} onLevel={onLevel} expanded={expanded} onToggle={onToggle} onClose={onClose} />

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
