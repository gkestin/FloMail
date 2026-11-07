'use client';

/**
 * Non-blocking "New from X — subject" toasts (docs/UX-INTENT.md "New mail
 * arrives"). Fed by useNewMailEvents (Firestore users/{uid}/events written by
 * the Gmail push handler). Each toast auto-dismisses after 8 s.
 */
import { useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Mail, X } from 'lucide-react';
import { useNewMailEvents, type NewMailEvent } from '@/hooks/useNewMailEvents';

export interface NewMailToastProps {
  uid: string | undefined;
  onOpen: (threadId: string) => void;
  /** Called whenever a new event arrives (e.g. to refresh the brief / list). */
  onNewMail?: (event: NewMailEvent) => void;
  autoDismissMs?: number;
}

function Toast({ event, onOpen, onDismiss, autoDismissMs }: { event: NewMailEvent; onOpen: () => void; onDismiss: () => void; autoDismissMs: number }) {
  useEffect(() => {
    const id = setTimeout(onDismiss, autoDismissMs);
    return () => clearTimeout(id);
  }, [onDismiss, autoDismissMs]);
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -16, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -8, scale: 0.98 }}
      transition={{ duration: 0.18 }}
      className="pointer-events-auto flex items-center gap-3 px-3.5 py-2.5 rounded-xl shadow-lg max-w-sm w-full"
      style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-default)' }}
      role="status"
    >
      <Mail className="w-4 h-4 flex-shrink-0" style={{ color: 'rgb(96, 165, 250)' }} />
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="block text-sm truncate" style={{ color: 'var(--text-primary)' }}>New from {event.from}</span>
        <span className="block text-xs truncate" style={{ color: 'var(--text-muted)' }}>{event.subject}</span>
      </button>
      <button
        type="button"
        onClick={onOpen}
        className="text-xs px-2.5 py-1 rounded-lg flex-shrink-0"
        style={{ background: 'rgba(59, 130, 246, 0.2)', color: 'rgb(147, 197, 253)', border: '1px solid rgba(59, 130, 246, 0.4)' }}
      >
        Open
      </button>
      <button type="button" onClick={onDismiss} className="p-1 rounded-lg hover:bg-white/10" aria-label="Dismiss" style={{ color: 'var(--text-muted)' }}>
        <X className="w-3.5 h-3.5" />
      </button>
    </motion.div>
  );
}

export function NewMailToast({ uid, onOpen, onNewMail, autoDismissMs = 8000 }: NewMailToastProps) {
  const { events, dismiss } = useNewMailEvents(uid);

  useEffect(() => {
    if (!onNewMail || events.length === 0) return;
    onNewMail(events[events.length - 1]);
    // Only fire when a new event is appended.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events.length]);

  return (
    <div className="pointer-events-none fixed top-14 left-0 right-0 z-40 flex flex-col items-center gap-2 px-3">
      <AnimatePresence>
        {events.map((ev) => (
          <Toast
            key={ev.id}
            event={ev}
            autoDismissMs={autoDismissMs}
            onOpen={() => {
              dismiss(ev.id);
              onOpen(ev.threadId);
            }}
            onDismiss={() => dismiss(ev.id)}
          />
        ))}
      </AnimatePresence>
    </div>
  );
}
