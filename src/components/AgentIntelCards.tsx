'use client';

/**
 * Compact in-transcript cards for the brain's inbox-level intelligence events
 * (docs/UX-INTENT.md "Open app, no thread", "Waiting-on", "Batch"). Shared by
 * voice mode (VoiceMode) and the v2 text path in ChatInterface.
 *
 *  - AgentBriefCard      ← `brief` event: counts + top needs-you rows
 *  - AgentWaitingOnCard  ← `waiting_on` event: who, subject, days, Nudge
 *  - AgentBatchPreview   ← `batch_preview` state: BatchPreview wired to the
 *                          session's confirm_batch / cancel_batch actions so
 *                          "undo" (lastAction) and the ledger work either way.
 */
import { Sparkles, Hourglass, Send } from 'lucide-react';
import type { BatchPreviewItem, InboxBrief, UndoableActionKind, WaitingOnItem } from '@/lib/agent/types';
import type { AgentActionExtra } from '@/hooks/useAgentTurn';
import type { AgentActionKind } from '@/lib/agent-client';
import { BatchPreview, type BatchPreviewAction } from './BatchPreview';

function senderName(from: string): string {
  const name = from.replace(/<[^>]*>/g, '').replace(/"/g, '').trim();
  return name || from;
}

function CountChip({ label, value, color }: { label: string; value: number; color: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-full" style={{ background: `${color}1f`, color, border: `1px solid ${color}55` }}>
      <span className="font-semibold">{value}</span> {label}
    </span>
  );
}

const CARD_STYLE = { background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)' } as const;

export function AgentBriefCard({ brief, onOpenThread, topCount = 3 }: { brief: InboxBrief; onOpenThread?: (threadId: string) => void; topCount?: number }) {
  const needs = brief.items.filter((i) => i.category === 'needs_you');
  return (
    <section className="w-full rounded-xl overflow-hidden" style={CARD_STYLE} aria-label="Inbox brief">
      <div className="flex items-center gap-2 px-3 py-2 flex-wrap">
        <Sparkles className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'rgb(168, 85, 247)' }} />
        <span className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Brief</span>
        <CountChip label="need you" value={brief.counts.needs_you} color="rgb(251, 191, 36)" />
        <CountChip label="FYI" value={brief.counts.fyi} color="rgb(96, 165, 250)" />
        <CountChip label="noise" value={brief.counts.noise} color="rgb(154, 154, 154)" />
      </div>
      {needs.length > 0 ? (
        <ul className="px-1 pb-1">
          {needs.slice(0, topCount).map((item) => (
            <li key={item.threadId}>
              <button
                type="button"
                onClick={() => onOpenThread?.(item.threadId)}
                disabled={!onOpenThread}
                className="w-full text-left flex items-start gap-2.5 px-2 py-1.5 rounded-lg hover:bg-white/5 transition-colors disabled:cursor-default"
              >
                <span className="mt-1.5 w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: 'rgb(251, 191, 36)' }} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm truncate" style={{ color: 'var(--text-primary)' }}>
                    {senderName(item.from)} <span className="text-xs" style={{ color: 'var(--text-muted)' }}>· {item.subject || '(no subject)'}</span>
                  </span>
                  <span className="block text-xs truncate" style={{ color: 'var(--text-muted)' }}>{item.reason}</span>
                </span>
              </button>
            </li>
          ))}
          {needs.length > topCount && (
            <li className="px-2 py-1 text-xs" style={{ color: 'var(--text-muted)' }}>and {needs.length - topCount} more that need you</li>
          )}
        </ul>
      ) : (
        <div className="px-3 pb-2 text-xs" style={{ color: 'var(--text-muted)' }}>
          {brief.items.length === 0 ? 'Your inbox is clear.' : 'Nothing needs you right now.'}
        </div>
      )}
    </section>
  );
}

export function AgentWaitingOnCard({ items, onOpenThread, onNudge }: { items: WaitingOnItem[]; onOpenThread?: (threadId: string) => void; onNudge?: (item: WaitingOnItem) => void }) {
  return (
    <section className="w-full rounded-xl overflow-hidden" style={CARD_STYLE} aria-label="Waiting on">
      <div className="flex items-center gap-2 px-3 py-2">
        <Hourglass className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'rgb(96, 165, 250)' }} />
        <span className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>
          Waiting on {items.length}
        </span>
      </div>
      {items.length === 0 ? (
        <div className="px-3 pb-2 text-xs" style={{ color: 'var(--text-muted)' }}>No one is overdue.</div>
      ) : (
        <ul className="px-1 pb-1">
          {items.slice(0, 6).map((w) => (
            <li key={w.threadId} className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-white/5">
              <button type="button" onClick={() => onOpenThread?.(w.threadId)} disabled={!onOpenThread} className="min-w-0 flex-1 text-left disabled:cursor-default">
                <span className="block text-sm truncate" style={{ color: 'var(--text-primary)' }}>
                  {w.to} <span className="text-xs" style={{ color: 'var(--text-muted)' }}>· {w.daysWaiting}d</span>
                </span>
                <span className="block text-xs truncate" style={{ color: 'var(--text-muted)' }}>{w.subject}</span>
              </button>
              {onNudge && (
                <button
                  type="button"
                  onClick={() => onNudge(w)}
                  className="flex items-center gap-1 text-xs px-2 py-1 rounded-lg flex-shrink-0 transition-colors"
                  style={{ background: 'rgba(59, 130, 246, 0.15)', color: 'rgb(147, 197, 253)', border: '1px solid rgba(59, 130, 246, 0.35)' }}
                  title="Draft a follow-up"
                >
                  <Send className="w-3 h-3" /> Nudge
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface AgentBatchPreviewProps {
  preview: { batchId: string; action: UndoableActionKind | 'unsubscribe'; items: BatchPreviewItem[] };
  /** useAgentTurn().runAction — confirm/cancel go through the session so lastAction (undo) and the ledger are set. */
  runAction: (kind: AgentActionKind, extra?: AgentActionExtra) => Promise<boolean>;
}

/** The brain's pending batch preview. Confirm → confirm_batch (events: batch_done + action with undo); Cancel → cancel_batch. */
const PREVIEW_ACTIONS: readonly BatchPreviewAction[] = ['archive', 'star', 'unstar', 'snooze', 'unsubscribe', 'batch'];

export function AgentBatchPreview({ preview, runAction }: AgentBatchPreviewProps) {
  const action: BatchPreviewAction = (PREVIEW_ACTIONS as readonly string[]).includes(preview.action) ? (preview.action as BatchPreviewAction) : 'batch';
  return (
    <BatchPreview
      inline
      key={preview.batchId}
      batchId={preview.batchId}
      action={action}
      items={preview.items}
      onConfirm={async (selectedThreadIds) => {
        const ok = await runAction('confirm_batch', { batchId: preview.batchId, threadIds: selectedThreadIds });
        if (!ok) throw new Error('The batch failed — nothing else was changed.');
        // The batch_done event has already removed this card; the action marker + undo banner carry the receipt.
        return { count: selectedThreadIds.length, label: 'Done' };
      }}
      onCancel={() => {
        void runAction('cancel_batch', { batchId: preview.batchId });
      }}
    />
  );
}
