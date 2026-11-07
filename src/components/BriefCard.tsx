'use client';

/**
 * The "Open app, no thread" moment (docs/UX-INTENT.md): needs you / FYI /
 * noise counts, the top 3 needs-you items, Start triage, Clean up noise, and a
 * collapsible Waiting-on list with Nudge. Pure presentation — data and actions
 * come in as props (see InboxBriefSlot for the wiring).
 */
import { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Sparkles, RefreshCw, ChevronDown, Play, BrushCleaning, Send, Loader2, AlertCircle } from 'lucide-react';
import type { BriefItem, InboxBrief, WaitingOnItem } from '@/lib/agent/types';

export interface BriefCardProps {
  brief: InboxBrief | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onOpenThread: (threadId: string) => void;
  /** Ordered queue (needs-you first, then FYI) the caller should walk. */
  onStartTriage: (threadIds: string[]) => void;
  onCleanUpNoise: () => void;
  onNudge: (item: WaitingOnItem) => void;
  /** Top needs-you rows to show (default 3). */
  topCount?: number;
}

function senderName(from: string): string {
  const name = from.replace(/<[^>]*>/g, '').replace(/"/g, '').trim();
  return name || from;
}

function ago(ms: number): string {
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function CountChip({ label, value, color }: { label: string; value: number; color: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full" style={{ background: `${color}1f`, color, border: `1px solid ${color}55` }}>
      <span className="font-semibold">{value}</span> {label}
    </span>
  );
}

function NeedsYouRow({ item, onOpen }: { item: BriefItem; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-full text-left flex items-start gap-3 px-3 py-2 rounded-lg hover:bg-white/5 transition-colors"
    >
      <span className="mt-1.5 w-2 h-2 rounded-full flex-shrink-0" style={{ background: 'rgb(251, 191, 36)' }} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="text-sm font-medium truncate" style={{ color: 'var(--text-primary)' }}>{senderName(item.from)}</span>
          <span className="text-xs flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{ago(item.receivedAt)}</span>
        </span>
        <span className="block text-xs truncate" style={{ color: 'var(--text-secondary)' }}>{item.subject || '(no subject)'}</span>
        <span className="block text-xs truncate" style={{ color: 'var(--text-muted)' }}>{item.reason}</span>
      </span>
    </button>
  );
}

export function BriefCard({ brief, loading, error, onRefresh, onOpenThread, onStartTriage, onCleanUpNoise, onNudge, topCount = 3 }: BriefCardProps) {
  const [showWaiting, setShowWaiting] = useState(false);

  const needs = brief ? brief.items.filter((i) => i.category === 'needs_you') : [];
  const queue = brief ? brief.items.filter((i) => i.category !== 'noise').map((i) => i.threadId) : [];
  const waiting = brief?.waitingOn ?? [];
  const noise = brief?.counts.noise ?? 0;

  return (
    <section
      className="mx-2 mt-2 mb-1 rounded-xl overflow-hidden"
      style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)' }}
      aria-label="Inbox brief"
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2.5">
        <Sparkles className="w-4 h-4 flex-shrink-0" style={{ color: 'rgb(168, 85, 247)' }} />
        <span className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Brief</span>
        {brief && (
          <div className="flex items-center gap-1.5 ml-1 flex-wrap">
            <CountChip label="need you" value={brief.counts.needs_you} color="rgb(251, 191, 36)" />
            <CountChip label="FYI" value={brief.counts.fyi} color="rgb(96, 165, 250)" />
            <CountChip label="noise" value={brief.counts.noise} color="rgb(154, 154, 154)" />
          </div>
        )}
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="ml-auto p-1.5 rounded-lg hover:bg-white/10 transition-colors"
          style={{ color: 'var(--text-muted)' }}
          title={brief ? `Generated ${ago(brief.generatedAt)} ago · refresh` : 'Refresh'}
          aria-label="Refresh brief"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Body */}
      {!brief && loading && (
        <div className="px-3 pb-3 space-y-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-10 rounded-lg animate-pulse" style={{ background: 'var(--bg-interactive)' }} />
          ))}
          <div className="flex items-center gap-2 text-xs pt-1" style={{ color: 'var(--text-muted)' }}>
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Reading your inbox…
          </div>
        </div>
      )}

      {!brief && !loading && error && (
        <div className="px-3 pb-3 flex items-center gap-2 text-xs" style={{ color: 'rgb(252, 165, 165)' }}>
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={onRefresh} className="underline" style={{ color: 'var(--text-secondary)' }}>Retry</button>
        </div>
      )}

      {brief && (
        <>
          {needs.length > 0 ? (
            <div className="px-1 pb-1">
              {needs.slice(0, topCount).map((item) => (
                <NeedsYouRow key={item.threadId} item={item} onOpen={() => onOpenThread(item.threadId)} />
              ))}
              {needs.length > topCount && (
                <div className="px-3 py-1 text-xs" style={{ color: 'var(--text-muted)' }}>and {needs.length - topCount} more that need you</div>
              )}
            </div>
          ) : (
            <div className="px-3 pb-2 text-xs" style={{ color: 'var(--text-muted)' }}>
              {brief.items.length === 0 ? 'Your inbox is clear.' : 'Nothing needs you right now.'}
            </div>
          )}

          {error && (
            <div className="px-3 pb-1 text-xs" style={{ color: 'rgb(252, 165, 165)' }}>{error}</div>
          )}

          {/* Actions */}
          <div className="flex items-center gap-2 px-3 pb-2.5 flex-wrap">
            <button
              type="button"
              onClick={() => onStartTriage(queue)}
              disabled={queue.length === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40"
              style={{ background: 'rgba(168, 85, 247, 0.2)', color: 'rgb(216, 180, 254)', border: '1px solid rgba(168, 85, 247, 0.45)' }}
            >
              <Play className="w-3.5 h-3.5" /> Start triage{queue.length ? ` (${queue.length})` : ''}
            </button>
            <button
              type="button"
              onClick={onCleanUpNoise}
              disabled={noise === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40"
              style={{ background: 'var(--bg-interactive)', color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }}
            >
              <BrushCleaning className="w-3.5 h-3.5" /> Clean up noise{noise ? ` (${noise})` : ''}
            </button>
            {waiting.length > 0 && (
              <button
                type="button"
                onClick={() => setShowWaiting((v) => !v)}
                className="ml-auto flex items-center gap-1 text-xs px-2 py-1 rounded-lg hover:bg-white/5 transition-colors"
                style={{ color: 'var(--text-muted)' }}
                aria-expanded={showWaiting}
              >
                Waiting on {waiting.length}
                <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showWaiting ? 'rotate-180' : ''}`} />
              </button>
            )}
          </div>

          {/* Waiting on */}
          <AnimatePresence initial={false}>
            {showWaiting && waiting.length > 0 && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="overflow-hidden"
                style={{ borderTop: '1px solid var(--border-subtle)' }}
              >
                <ul className="px-1 py-1">
                  {waiting.slice(0, 6).map((w) => (
                    <li key={w.threadId} className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-white/5">
                      <button type="button" onClick={() => onOpenThread(w.threadId)} className="min-w-0 flex-1 text-left">
                        <span className="block text-sm truncate" style={{ color: 'var(--text-primary)' }}>
                          {w.to} <span className="text-xs" style={{ color: 'var(--text-muted)' }}>· {w.daysWaiting}d</span>
                        </span>
                        <span className="block text-xs truncate" style={{ color: 'var(--text-muted)' }}>{w.subject}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onNudge(w)}
                        className="flex items-center gap-1 text-xs px-2 py-1 rounded-lg flex-shrink-0 transition-colors"
                        style={{ background: 'rgba(59, 130, 246, 0.15)', color: 'rgb(147, 197, 253)', border: '1px solid rgba(59, 130, 246, 0.35)' }}
                        title="Draft a follow-up"
                      >
                        <Send className="w-3 h-3" /> Nudge
                      </button>
                    </li>
                  ))}
                </ul>
              </motion.div>
            )}
          </AnimatePresence>
        </>
      )}
    </section>
  );
}
