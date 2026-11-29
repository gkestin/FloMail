'use client';

/**
 * The inbox and batch documents (docs/VOICE-UX.md §4). The email itself is Stage.tsx's (the
 * identity card + one stage, VOICE-UX-V2 §12); the v1 email card (gist, notes, draft block) is gone.
 */
import { type ReactNode } from 'react';
import type { BatchPreviewItem, InboxBrief } from '@/lib/agent/types';
import { Icon } from './icons';
import { avatarColor, initialOf } from './model';
import s from './focus.module.css';

export interface InboxRow {
  threadId: string;
  name: string;
  why: string;
  email?: string;
}

export function InboxCardContent({ brief, rows, total, onOpen, notes }: { brief: InboxBrief | null; rows: InboxRow[]; total: number; onOpen: (threadId: string) => void; notes?: ReactNode }) {
  const counts = brief ? `${brief.counts.needs_you} need you · ${brief.counts.fyi} FYI · ${brief.counts.noise} noise` : total ? `${total} in the queue` : '';
  return (
    <>
      <div className={s.inboxH}>Inbox</div>
      {counts && <div className={s.counts}>{counts}</div>}
      {rows.length > 0 ? (
        <>
          <div className={s.lbl}>{brief ? 'Needs you' : 'Next up'}</div>
          {rows.map((r) => (
            <button key={r.threadId} className={s.row} onClick={() => onOpen(r.threadId)} data-testid="vf-inbox-row">
              <div className={s.av} style={{ background: avatarColor(r.email ?? r.name) }} aria-hidden="true">
                {initialOf(r.name)}
              </div>
              <div style={{ minWidth: 0 }}>
                <div className={s.rowN}>{r.name}</div>
                <div className={s.rowW}>{r.why}</div>
              </div>
            </button>
          ))}
        </>
      ) : (
        <div className={s.empty} data-testid="vf-caught-up">
          You&rsquo;re all caught up
        </div>
      )}
      {notes}
    </>
  );
}

/**
 * The batch card (§4): "Archive 14 emails?", one row per email (tap to leave one
 * out), primary "Archive N" and Cancel in the action bar. Shown while the
 * brain's `batch_preview` waits for an answer.
 */
export function BatchCardContent({ title, items, excluded, onToggle }: { title: string; items: BatchPreviewItem[]; excluded: ReadonlySet<string>; onToggle: (threadId: string) => void }) {
  return (
    <div data-testid="vf-batch">
      <h2 className={s.inboxH} tabIndex={-1} data-voice-heading="1" data-testid="vf-batch-title">
        {title}
      </h2>
      <div className={s.counts}>Tap one to leave it out.</div>
      <div className={s.lbl}>Emails</div>
      {items.map((it) => {
        const name = it.from.replace(/<.*>/, '').trim() || it.from;
        const out = excluded.has(it.threadId);
        return (
          <button key={it.threadId} className={[s.row, out ? s.rowOut : ''].join(' ')} onClick={() => onToggle(it.threadId)} aria-pressed={!out} data-testid="vf-batch-row" data-selected={out ? '0' : '1'}>
            <div className={s.av} style={{ background: avatarColor(it.from) }} aria-hidden="true">
              {out ? <Icon name="x" small /> : initialOf(name)}
            </div>
            <div style={{ minWidth: 0 }}>
              <div className={s.rowN}>{name}</div>
              <div className={s.rowW}>{it.subject}</div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
