'use client';

/**
 * EmailBody — THE SEAM between voice mode and the email renderer (docs/VOICE-UX-V2.md §3).
 *
 * The rendering workstream owns how an email body is rendered (ProfessionalEmailRenderer /
 * EmailHtmlViewer, agent/text.ts, read-plan.ts); voice mode only places it. Until that work
 * lands here, this renders the sender's fresh message as reader paragraphs (quotes and
 * signature stripped), exactly what the v1 card did.
 *
 * Contract (keep it when replacing the inside):
 *  - props: `thread`, `message` (the one to show; the latest by default), `mode` ('preview':
 *    the document card, may be clipped; 'full': the whole message), `bodyRef` (the element
 *    the voice screen dims and measures);
 *  - render ONLY the sender's content: no AI text, no chrome (P1). It sits inside the
 *    `[data-voice-document]` element; voice mode dims `[data-doc-body]` around it while
 *    someone talks (opacity, never colour), so dark-adapt light HTML (§11.7);
 *  - while a message is READ aloud the voice screen swaps this for the ReadPlan's sentence
 *    spans (data-block / data-s), so the text must stay the same words as read-plan.ts's.
 */
import { memo, useMemo } from 'react';
import type { EmailMessage, EmailThread } from '@/types';
import { messageBodyText, stripQuotedAndSignature } from '@/lib/agent/text';
import s from './v2.module.css';

export interface EmailBodyProps {
  thread: EmailThread | undefined;
  /** The message to show (default: the latest that is not a draft). */
  message?: EmailMessage;
  mode: 'preview' | 'full';
  bodyRef?: (el: HTMLDivElement | null) => void;
  /** Paragraphs to show when only a snippet is on hand (a card opened from the list). */
  fallback?: string[];
}

export function latestMessage(thread: EmailThread | undefined): EmailMessage | undefined {
  const sent = thread?.messages.filter((m) => !m.labels?.includes('DRAFT')) ?? [];
  return sent[sent.length - 1];
}

export const EmailBody = memo(function EmailBody({ thread, message, mode, bodyRef, fallback }: EmailBodyProps) {
  const msg = message ?? latestMessage(thread);
  const paragraphs = useMemo(() => {
    if (msg && !msg._metadataOnly && !thread?._metadataOnly) {
      const text = stripQuotedAndSignature(messageBodyText(msg)).trim();
      const out = text
        .split(/\n\s*\n/)
        .map((p) => p.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim())
        .filter(Boolean);
      if (out.length) return out;
    }
    return fallback ?? [];
  }, [msg, thread?._metadataOnly, fallback]);
  return (
    <div ref={bodyRef} className={[s.ebody, mode === 'preview' ? s.ebodyPreview : ''].join(' ')} data-email-body={mode} data-testid="vf-body">
      {paragraphs.map((p, i) => (
        <p key={i} data-para={i}>
          {p}
        </p>
      ))}
    </div>
  );
});
