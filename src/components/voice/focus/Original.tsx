'use client';

/**
 * The way back to the email as designed, from the voice screen's reader views (docs/RENDERING.md §7.7):
 * "Original" (a quiet button), the full-screen sheet it opens (the same EmailBody as the thread view),
 * and the "›" chips after a message that say what the read left out (quoted history, signature).
 */
import { useRef, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { EmailMessage } from '@/types';
import type { MessageView } from '@/lib/agent/read-plan';
import { useAttachmentLoader } from '@/components/mail/ReaderBlocks';
import { EmailBody } from '@/components/mail/EmailBody';
import { useModalSheet } from '@/components/mail/EmailFrame';
import { Icon } from './icons';
import s from './focus.module.css';

/**
 * "Original": a message as designed, full screen (the card's read row, the reading view's header, the
 * "›" chips). Portalled to <body> — inside the card, the stage's `will-change: transform` would make it
 * the containing block of a fixed sheet. Carries the focus tokens (.root) with it; cid: images Gmail did
 * not inline load with the user's Gmail token. Modal: focus starts on Close and stays in the sheet, Escape
 * closes it, the page behind neither scrolls nor takes keys; focus goes back to what opened it.
 */
export function OriginalSheet({ message, subject, onClose }: { message: EmailMessage; subject: string; onClose: () => void }) {
  const loadAttachment = useAttachmentLoader();
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useModalSheet(sheetRef, onClose, { initial: closeRef });
  return createPortal(
    <div ref={sheetRef} role="dialog" aria-modal="true" aria-label="Original email" tabIndex={-1} data-testid="vf-original-sheet" className={s.root} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'var(--bg-base, #0d0d0d)', display: 'flex', flexDirection: 'column', outline: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderBottom: '1px solid var(--border, #242424)' }}>
        <button ref={closeRef} className={s.tbtn} onClick={onClose} aria-label="Close the original" data-testid="vf-original-close">
          <Icon name="x" small />
        </button>
        <div style={{ minWidth: 0, flex: 1, fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{subject}</div>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', padding: 12 }}>
        <EmailBody message={message} loadAttachment={loadAttachment} />
      </div>
    </div>,
    document.body,
  );
}

/**
 * "Original ›" as a quiet text control (T3, like "1 earlier ›") — never the emphasized control, and no eye
 * icon (the eye is the Brief / Full toggle's).
 */
export function OriginalButton({ label = 'Original', onClick, disabled, testId = 'vf-original' }: { label?: string; onClick: () => void; disabled?: boolean; testId?: string }) {
  return (
    <button
      className={s.origBtn}
      onClick={(e) => {
        e.stopPropagation(); // the card's body tap opens the reading view
        onClick();
      }}
      disabled={disabled}
      data-testid={testId}
      title="The email as sent"
    >
      {label}
      <Icon name="chevR" small />
    </button>
  );
}

/**
 * What the plan left out of a message (VOICE-UX §4.3, §9.2): a quiet chip row after its last block —
 * "Earlier messages ›" (quoted history) and "Signature ›" — each opening the original. Not read.
 */
export function SkippedChips({ skipped, onOpen }: { skipped: MessageView['skipped'] | null | undefined; onOpen: () => void }) {
  if (!skipped || (!skipped.quote && !skipped.signature)) return null;
  const open = (e: MouseEvent<HTMLButtonElement>): void => {
    e.stopPropagation(); // the card's body tap opens the reading view
    onOpen();
  };
  return (
    <div className={s.skipRow} data-testid="vf-skipped">
      {skipped.quote && (
        <button className={s.skipChip} onClick={open} title="Show in the original" data-testid="vf-skipped-quote">
          Earlier messages ›
        </button>
      )}
      {skipped.signature && (
        <button className={s.skipChip} onClick={open} title="Show in the original" data-testid="vf-skipped-signature">
          Signature ›
        </button>
      )}
    </div>
  );
}
