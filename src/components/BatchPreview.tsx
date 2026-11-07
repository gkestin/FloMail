'use client';

/**
 * Batch preview → confirm → receipt + 5 s undo (docs/UX-INTENT.md "Batch").
 * Props-driven: the Brief card and the brain's `batch_preview` UI event both
 * render it; the parent supplies confirm / undo implementations.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Archive, Star, StarOff, Clock, MailX, Loader2, Check, X, Undo2 } from 'lucide-react';
import { ACTION_UNDO_WINDOW_MS, type BatchPreviewItem } from '@/lib/agent/types';

export type BatchPreviewAction = 'archive' | 'star' | 'unstar' | 'snooze' | 'unsubscribe' | 'batch';

export interface BatchReceipt {
  count: number;
  label: string;
  /** Epoch ms until which Undo is offered; omitted = not undoable. */
  undoUntil?: number;
  undoData?: Record<string, unknown>;
  skipped?: { threadId: string; reason: string }[];
  failed?: { threadId: string; reason: string }[];
}

export interface BatchPreviewProps {
  batchId: string;
  action: BatchPreviewAction;
  /** e.g. "newsletters and other noise" */
  filterLabel?: string;
  items: BatchPreviewItem[];
  skipped?: { threadId: string; from: string; reason: string }[];
  onConfirm: (selectedThreadIds: string[]) => Promise<BatchReceipt>;
  onCancel: () => void;
  onUndo?: (receipt: BatchReceipt) => Promise<void>;
  /** Called when the receipt is dismissed (after undo window or explicit close). */
  onClose?: () => void;
  /** Render inline (no overlay) — used inside transcripts. */
  inline?: boolean;
}

const ACTION_META: Record<BatchPreviewAction, { verb: string; past: string; Icon: typeof Archive }> = {
  archive: { verb: 'Archive', past: 'Archived', Icon: Archive },
  star: { verb: 'Star', past: 'Starred', Icon: Star },
  unstar: { verb: 'Unstar', past: 'Unstarred', Icon: StarOff },
  snooze: { verb: 'Snooze', past: 'Snoozed', Icon: Clock },
  unsubscribe: { verb: 'Unsubscribe from', past: 'Unsubscribed from', Icon: MailX },
  batch: { verb: 'Apply to', past: 'Done for', Icon: Check },
};

function senderName(from: string): string {
  const name = from.replace(/<[^>]*>/g, '').replace(/"/g, '').trim();
  return name || from;
}

export function BatchPreview({ batchId, action, filterLabel, items, skipped = [], onConfirm, onCancel, onUndo, onClose, inline }: BatchPreviewProps) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(items.filter((i) => i.selected).map((i) => i.threadId)));
  const [phase, setPhase] = useState<'preview' | 'working' | 'done' | 'undoing' | 'undone' | 'error'>('preview');
  const [receipt, setReceipt] = useState<BatchReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msLeft, setMsLeft] = useState(0);
  const secondsLeft = Math.ceil(msLeft / 1000);

  // State is per batch: callers render with `key={batchId}` so a new preview remounts.
  void batchId;

  const meta = ACTION_META[action];
  const count = selected.size;
  const allSelected = count === items.length && items.length > 0;

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelected(allSelected ? new Set() : new Set(items.map((i) => i.threadId)));
  }, [allSelected, items]);

  const confirm = useCallback(async () => {
    if (count === 0 || phase !== 'preview') return;
    setPhase('working');
    setError(null);
    try {
      const r = await onConfirm(Array.from(selected));
      setReceipt(r);
      setPhase('done');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong — nothing was changed.');
      setPhase('error');
    }
  }, [count, phase, onConfirm, selected]);

  // Undo countdown
  useEffect(() => {
    if (phase !== 'done' || !receipt?.undoUntil) return;
    const until = receipt.undoUntil;
    const tick = () => setMsLeft(Math.max(0, until - Date.now()));
    const id = setInterval(tick, 100);
    tick();
    return () => clearInterval(id);
  }, [phase, receipt]);

  const canUndo = phase === 'done' && !!receipt?.undoUntil && !!onUndo && secondsLeft > 0;

  const undo = useCallback(async () => {
    if (!canUndo || !receipt || !onUndo) return;
    setPhase('undoing');
    try {
      await onUndo(receipt);
      setPhase('undone');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Undo failed.');
      setPhase('error');
    }
  }, [canUndo, receipt, onUndo]);

  const title = useMemo(() => {
    if (phase === 'done' && receipt) return receipt.label;
    if (phase === 'undone') return 'Undone — everything is back where it was';
    return `${meta.verb} ${items.length} ${filterLabel || (items.length === 1 ? 'thread' : 'threads')}?`;
  }, [phase, receipt, meta.verb, items.length, filterLabel]);

  const card = (
    <motion.div
      initial={{ opacity: 0, y: 12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 12, scale: 0.98 }}
      transition={{ duration: 0.18 }}
      className={`flex flex-col rounded-2xl shadow-2xl overflow-hidden ${inline ? 'w-full' : 'w-full max-w-lg max-h-[80vh]'}`}
      style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-default)' }}
      role="dialog"
      aria-label="Batch preview"
    >
      {/* Header */}
      <div className="flex items-center gap-2.5 px-4 py-3" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
        <meta.Icon className="w-4 h-4 flex-shrink-0" style={{ color: 'rgb(168, 85, 247)' }} />
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium truncate" style={{ color: 'var(--text-primary)' }}>{title}</div>
          {phase === 'preview' && (
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {count} of {items.length} selected · nothing changes until you confirm
            </div>
          )}
        </div>
        {(phase === 'preview' || phase === 'error') && (
          <button type="button" onClick={onCancel} className="p-1 rounded-lg hover:bg-white/10" aria-label="Cancel" style={{ color: 'var(--text-muted)' }}>
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Body */}
      {(phase === 'preview' || phase === 'working' || phase === 'error') && (
        <div className="flex-1 overflow-y-auto">
          {items.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm" style={{ color: 'var(--text-muted)' }}>Nothing matched.</div>
          ) : (
            <>
              <label className="flex items-center gap-3 px-4 py-2 text-xs cursor-pointer select-none" style={{ color: 'var(--text-secondary)', borderBottom: '1px solid var(--border-subtle)' }}>
                <input type="checkbox" checked={allSelected} onChange={toggleAll} className="accent-purple-500" disabled={phase !== 'preview'} />
                {allSelected ? 'Deselect all' : 'Select all'}
              </label>
              <ul>
                {items.map((item) => {
                  const on = selected.has(item.threadId);
                  return (
                    <li key={item.threadId}>
                      <label
                        className="flex items-start gap-3 px-4 py-2.5 cursor-pointer hover:bg-white/5 transition-colors"
                        style={{ borderBottom: '1px solid var(--border-subtle)', opacity: on ? 1 : 0.55 }}
                      >
                        <input type="checkbox" checked={on} onChange={() => toggle(item.threadId)} className="mt-1 accent-purple-500" disabled={phase !== 'preview'} />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm truncate" style={{ color: 'var(--text-primary)' }}>{senderName(item.from)}</span>
                          <span className="block text-xs truncate" style={{ color: 'var(--text-muted)' }}>{item.subject || '(no subject)'}</span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
              {skipped.length > 0 && (
                <div className="px-4 py-2.5 text-xs" style={{ color: 'var(--text-muted)', background: 'rgba(251, 191, 36, 0.06)' }}>
                  Skipped {skipped.length}: {skipped.slice(0, 3).map((s) => `${senderName(s.from)} (${s.reason})`).join('; ')}
                  {skipped.length > 3 ? ` and ${skipped.length - 3} more` : ''}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {(phase === 'done' || phase === 'undoing' || phase === 'undone') && receipt && (
        <div className="px-4 py-3 text-xs space-y-1" style={{ color: 'var(--text-secondary)' }}>
          {receipt.skipped && receipt.skipped.length > 0 && <div>Skipped {receipt.skipped.length} (no one-click unsubscribe).</div>}
          {receipt.failed && receipt.failed.length > 0 && <div style={{ color: 'rgb(252, 165, 165)' }}>{receipt.failed.length} failed — those are still in your inbox.</div>}
          {phase === 'done' && !receipt.undoUntil && <div>This one can&apos;t be undone.</div>}
        </div>
      )}

      {error && (
        <div className="px-4 py-2 text-xs" style={{ color: 'rgb(252, 165, 165)', background: 'rgba(239, 68, 68, 0.1)' }}>{error}</div>
      )}

      {/* Footer */}
      <div className="flex items-center justify-end gap-2 px-4 py-3" style={{ borderTop: '1px solid var(--border-subtle)' }}>
        {(phase === 'preview' || phase === 'working' || phase === 'error') && (
          <>
            <button type="button" onClick={onCancel} disabled={phase === 'working'} className="px-3 py-1.5 rounded-lg text-sm hover:bg-white/10 transition-colors" style={{ color: 'var(--text-secondary)' }}>
              Cancel
            </button>
            <button
              type="button"
              onClick={confirm}
              disabled={count === 0 || phase === 'working'}
              className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
              style={{ background: 'rgba(168, 85, 247, 0.25)', color: 'rgb(216, 180, 254)', border: '1px solid rgba(168, 85, 247, 0.5)' }}
            >
              {phase === 'working' ? <Loader2 className="w-4 h-4 animate-spin" /> : <meta.Icon className="w-4 h-4" />}
              {phase === 'working' ? 'Working…' : `${meta.verb} ${count}`}
            </button>
          </>
        )}
        {phase === 'done' && (
          <>
            <AnimatePresence>
              {canUndo && (
                <motion.button
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  type="button"
                  onClick={undo}
                  className="relative flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-sm font-medium overflow-hidden"
                  style={{ background: 'rgba(59, 130, 246, 0.2)', color: 'rgb(147, 197, 253)', border: '1px solid rgba(59, 130, 246, 0.4)' }}
                >
                  <Undo2 className="w-4 h-4" /> Undo ({secondsLeft}s)
                  <span
                    className="absolute left-0 bottom-0 h-0.5"
                    style={{ background: 'rgb(147, 197, 253)', width: `${Math.min(100, (msLeft / ACTION_UNDO_WINDOW_MS) * 100)}%`, transition: 'width 100ms linear' }}
                  />
                </motion.button>
              )}
            </AnimatePresence>
            <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-sm hover:bg-white/10 transition-colors" style={{ color: 'var(--text-secondary)' }}>
              Done
            </button>
          </>
        )}
        {phase === 'undoing' && (
          <span className="flex items-center gap-2 text-sm" style={{ color: 'var(--text-muted)' }}>
            <Loader2 className="w-4 h-4 animate-spin" /> Undoing…
          </span>
        )}
        {phase === 'undone' && (
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-sm hover:bg-white/10 transition-colors" style={{ color: 'var(--text-secondary)' }}>
            Close
          </button>
        )}
      </div>
    </motion.div>
  );

  if (inline) return card;
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3" style={{ background: 'rgba(0,0,0,0.55)' }} onClick={phase === 'preview' ? onCancel : undefined}>
      <div onClick={(e) => e.stopPropagation()} className="w-full flex justify-center">
        {card}
      </div>
    </div>
  );
}
