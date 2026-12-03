'use client';

/**
 * EmailBody — THE SEAM between voice mode and the email renderer (docs/VOICE-UX-V2.md §3).
 *
 * The rendering workstream owns how an email body is rendered; voice mode only places it. Inside: the
 * message's read plan as the reader shows it (docs/RENDERING.md §6–§7.7) — one parse with the thread
 * view, so no stylesheet text, tracking URLs, quoted history, signatures or footers; headings, lists,
 * tables, pictures and link chips as such; dark by construction (no light HTML slab to dim, §11.7).
 * 'full' (Dec 2026): the email AS DESIGNED — the thread view's own renderer (mail/EmailBody: the
 * sandboxed frame, quotes behind "•••", designed mail on paper), so voice mode shows the same email
 * Gmail and the thread view show; a passage is found and marked inside the frame (passage.ts).
 * 'preview' (the email a draft replies to, folded): the reader blocks of the read plan, as before —
 * folded to a preview.
 *
 * Contract (keep it when replacing the inside):
 *  - props: `thread`, `message` (the one to show; the latest by default), `mode` ('preview':
 *    the document card, may be clipped; 'full': the whole message), `bodyRef` (the element
 *    the voice screen dims and measures);
 *  - render ONLY the sender's content inside `bodyRef`: no AI text, no chrome (P1). It sits inside
 *    the `[data-voice-document]` element; voice mode dims `[data-doc-body]` around it while
 *    someone talks (opacity, never colour);
 *  - while a message is READ aloud the voice screen swaps this for the ReadPlan's sentence
 *    spans (data-block / data-s), so the text stays the same words as read-plan.ts's (it is the plan).
 */
import { memo, useMemo } from 'react';
import type { EmailMessage, EmailThread } from '@/types';
import { buildReadPlan, messageView } from '@/lib/agent/read-plan';
import { ReaderBlocks, useAttachmentLoader } from '@/components/mail/ReaderBlocks';
import { MailErrorBoundary } from '@/components/mail/MailErrorBoundary';
import { EmailBody as DesignedEmail } from '@/components/mail/EmailBody';
import { listenerTz } from './model';
import s from './v2.module.css';

export interface EmailBodyProps {
  thread: EmailThread | undefined;
  /** The message to show (default: the latest that is not a draft). */
  message?: EmailMessage;
  mode: 'preview' | 'full';
  bodyRef?: (el: HTMLDivElement | null) => void;
  /** Paragraphs to show when only a snippet is on hand (a card opened from the list). */
  fallback?: string[];
  /** The render lab only: images from its local cache, not the proxy. */
  directImages?: boolean;
}

export function latestMessage(thread: EmailThread | undefined): EmailMessage | undefined {
  const sent = thread?.messages.filter((m) => !m.labels?.includes('DRAFT')) ?? [];
  return sent[sent.length - 1];
}

export const EmailBody = memo(function EmailBody({ thread, message, mode, bodyRef, fallback, directImages }: EmailBodyProps) {
  const msg = message ?? latestMessage(thread);
  const loaded = !!msg && !msg._metadataOnly && !thread?._metadataOnly;
  const loadAttachment = useAttachmentLoader();
  const designed = mode === 'full';
  // The message's plan (memoized analysis: cheap) and what the reader views show besides it.
  const plan = useMemo(() => {
    if (!loaded || !msg) return null;
    try {
      return buildReadPlan({ id: thread?.id ?? msg.threadId ?? '', messages: [msg] }, { which: 'message', messageId: msg.id, tz: listenerTz() }).messages[0] ?? null;
    } catch {
      return null;
    }
  }, [loaded, msg, thread?.id]);
  const view = useMemo(() => {
    if (designed || !loaded || !msg) return null;
    try {
      return messageView(msg);
    } catch {
      return null;
    }
  }, [designed, loaded, msg]);
  if (designed) {
    // A link that says one place and goes to another (the pipeline's "Careful: …" note): said above the email
    // as designed too, in amber — in the frame such a link is only underlined (and re-checked when tapped).
    const warnings = (plan?.blocks ?? []).filter((b) => b.kind === 'note' && /^Careful: /.test(b.sentences[0] || '')).map((b) => b.sentences[0]);
    return (
      <div ref={bodyRef} className={[s.ebody, s.ebodyDesigned].join(' ')} data-email-body="full" data-designed="1" data-testid="vf-body" data-message-id={msg?.id}>
        {warnings.map((w, i) => (
          <p key={i} className={s.linkWarn} data-warn="1" data-testid="vf-link-warning">
            {w}
          </p>
        ))}
        {loaded && msg ? (
          <DesignedEmail message={msg} loadAttachment={loadAttachment} directImages={directImages} />
        ) : (
          (fallback ?? (msg?.snippet ? [msg.snippet] : [])).map((p, i) => (
            <p key={i} data-para={i}>
              {p}
            </p>
          ))
        )}
      </div>
    );
  }
  const blocks = plan?.blocks ?? [];
  // Images only: no words of the sender, only attachment lines and the "N images." line.
  const imagesOnly = !!plan && plan.images > 0 && blocks.every((b) => b.kind === 'attachment');
  return (
    <>
      <div ref={bodyRef} className={[s.ebody, mode === 'preview' ? s.ebodyPreview : '', 'fm-reader'].join(' ')} data-email-body={mode} data-testid="vf-body">
        {blocks.length ? (
          <>
            {imagesOnly && view?.preheader && <p data-testid="vf-preheader">{view.preheader}</p>}
            <MailErrorBoundary resetKey={`${msg?.id ?? ''}:${mode}`} fallbackText={() => msg?.body || blocks.map((b) => b.sentences.join(' ')).join('\n\n')}>
              <ReaderBlocks blocks={blocks} directImages={directImages} attr="data-para" blockKey={(bi) => String(bi)} sentenceKey={(bi, si) => `e.${bi}.${si}`} message={msg} pictures={view?.pictures} compact={mode === 'preview'} />
            </MailErrorBoundary>
          </>
        ) : (
          (fallback ?? []).map((p, i) => (
            <p key={i} data-para={i}>
              {p}
            </p>
          ))
        )}
      </div>
    </>
  );
});
