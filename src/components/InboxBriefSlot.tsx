'use client';

/**
 * Wires BriefCard + BatchPreview to the intelligence API so FloMailApp only
 * has to slot one element at the top of the inbox list.
 */
import { useCallback, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import type { BatchPreviewItem, WaitingOnItem } from '@/lib/agent/types';
import { authedJson } from '@/lib/api-client';
import { useInboxBrief } from '@/hooks/useInboxBrief';
import { BriefCard } from './BriefCard';
import { BatchPreview, type BatchPreviewAction, type BatchReceipt } from './BatchPreview';

export interface InboxBriefSlotProps {
  uid: string | undefined;
  /** False while a search is active or another folder is shown. */
  enabled: boolean;
  onOpenThread: (threadId: string) => void;
  onStartTriage: (threadIds: string[]) => void;
  onNudge: (item: WaitingOnItem) => void;
  /** Called after a batch changed the inbox so the list can refresh. */
  onInboxChanged?: () => void;
}

interface PreviewState {
  batchId: string;
  action: BatchPreviewAction;
  filterLabel: string;
  items: BatchPreviewItem[];
  skipped: { threadId: string; from: string; reason: string }[];
}

interface PreviewResponse {
  batchId: string;
  action: BatchPreviewAction;
  filterLabel: string;
  items: BatchPreviewItem[];
  skipped: { threadId: string; from: string; reason: string }[];
  expiresAt: number;
}

interface ConfirmResponse {
  count: number;
  label: string;
  undoUntil?: number;
  undoData?: Record<string, unknown>;
  skipped: { threadId: string; reason: string }[];
  failed: { threadId: string; reason: string }[];
}

export function InboxBriefSlot({ uid, enabled, onOpenThread, onStartTriage, onNudge, onInboxChanged }: InboxBriefSlotProps) {
  const { brief, loading, error, refresh } = useInboxBrief(uid, enabled);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);

  const cleanUpNoise = useCallback(async () => {
    if (planning) return;
    setPlanning(true);
    setPlanError(null);
    try {
      const p = await authedJson<PreviewResponse>('/api/intelligence/batch/preview', {
        method: 'POST',
        body: JSON.stringify({ action: 'archive', filter: { category: 'noise' } }),
      });
      setPreview({ batchId: p.batchId, action: 'archive', filterLabel: p.filterLabel, items: p.items, skipped: p.skipped });
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : 'Could not prepare the clean-up');
    } finally {
      setPlanning(false);
    }
  }, [planning]);

  const confirm = useCallback(
    async (selectedThreadIds: string[]): Promise<BatchReceipt> => {
      if (!preview) throw new Error('No preview');
      const r = await authedJson<ConfirmResponse>('/api/intelligence/batch/confirm', {
        method: 'POST',
        body: JSON.stringify({ batchId: preview.batchId, selectedThreadIds }),
      });
      onInboxChanged?.();
      void refresh(false);
      return { count: r.count, label: r.label, undoUntil: r.undoUntil, undoData: r.undoData, skipped: r.skipped, failed: r.failed };
    },
    [preview, onInboxChanged, refresh]
  );

  const undo = useCallback(
    async (receipt: BatchReceipt) => {
      if (!receipt.undoData) return;
      await authedJson('/api/intelligence/batch/undo', { method: 'POST', body: JSON.stringify({ undoData: receipt.undoData }) });
      onInboxChanged?.();
      void refresh(false);
    },
    [onInboxChanged, refresh]
  );

  if (!enabled) return null;

  return (
    <>
      <BriefCard
        brief={brief}
        loading={loading || planning}
        error={error || planError}
        onRefresh={() => void refresh(true)}
        onOpenThread={onOpenThread}
        onStartTriage={onStartTriage}
        onCleanUpNoise={() => void cleanUpNoise()}
        onNudge={onNudge}
      />
      <AnimatePresence>
        {preview && (
          <BatchPreview
            key={preview.batchId}
            batchId={preview.batchId}
            action={preview.action}
            filterLabel={preview.filterLabel}
            items={preview.items}
            skipped={preview.skipped}
            onConfirm={confirm}
            onUndo={undo}
            onCancel={() => setPreview(null)}
            onClose={() => setPreview(null)}
          />
        )}
      </AnimatePresence>
    </>
  );
}
