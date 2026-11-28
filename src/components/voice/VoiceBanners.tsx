'use client';

/**
 * Sticky banners above the voice transcript: incognito, error (+ Reconnect) and
 * the undo-send countdown. Action undo lives on the receipt itself (VoiceTranscript).
 */
import { motion, AnimatePresence } from 'framer-motion';
import { AlertCircle, Ghost, RotateCcw, Send, X } from 'lucide-react';
import type { PendingSend } from '@/lib/agent/types';
import { useCountdown } from './useCountdown';

const SLIDE = { initial: { height: 0, opacity: 0 }, animate: { height: 'auto', opacity: 1 }, exit: { height: 0, opacity: 0 } } as const;
const UNDO_BUTTON = { color: 'rgb(251,191,36)', border: '1px solid rgba(251,191,36,0.4)' } as const;

export interface VoiceBannersProps {
  error: string | null;
  onReconnect: () => void;
  incognito: boolean;
  onToggleIncognito: () => void;
  pendingSend: PendingSend | null;
  onUndoSend: () => void;
}

export function VoiceBanners({ error, onReconnect, incognito, onToggleIncognito, pendingSend, onUndoSend }: VoiceBannersProps) {
  const sendSeconds = useCountdown(pendingSend?.commitAt);
  return (
    <>
      <AnimatePresence>
        {incognito && (
          <motion.div {...SLIDE} className="overflow-hidden flex-shrink-0">
            <div className="px-4 py-1.5 flex items-center justify-center gap-1.5" style={{ background: 'rgba(139,92,246,0.08)', borderBottom: '1px solid rgba(139,92,246,0.15)' }}>
              <Ghost className="w-3 h-3 text-purple-400" />
              <span className="text-[11px] text-purple-400 font-medium">Incognito — conversation won&apos;t be saved</span>
              <button onClick={onToggleIncognito} className="ml-1 text-purple-400 hover:text-purple-300" aria-label="Turn off incognito"><X className="w-3 h-3" /></button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {error && (
          <motion.div {...SLIDE} className="overflow-hidden flex-shrink-0">
            <div className="px-4 py-2 bg-red-500/10 border-b border-red-500/20 flex items-center gap-2" role="alert">
              <AlertCircle className="w-3.5 h-3.5 text-red-400 flex-shrink-0" />
              <span className="text-xs text-red-300 flex-1">{error}</span>
              <button onClick={onReconnect} className="flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium text-red-200" style={{ border: '1px solid rgba(248,113,113,0.5)' }}>
                <RotateCcw className="w-3 h-3" /> Reconnect
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {pendingSend && (
          <motion.div {...SLIDE} className="overflow-hidden flex-shrink-0">
            <div className="px-4 py-2 flex items-center gap-2" style={{ background: 'rgba(34,197,94,0.08)', borderBottom: '1px solid rgba(34,197,94,0.2)' }}>
              <Send className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'rgb(74,222,128)' }} />
              <span className="text-xs flex-1 truncate" style={{ color: 'rgb(74,222,128)' }}>Sending to {pendingSend.to.join(', ')}…</span>
              <button onClick={onUndoSend} className="flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium" style={UNDO_BUTTON}>
                <RotateCcw className="w-3 h-3" /> Undo {sendSeconds}s
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
