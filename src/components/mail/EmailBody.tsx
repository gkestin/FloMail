'use client';

/**
 * The body of one email wherever an email is shown in full (thread view, draft preview, the voice
 * mode's "Original" sheet, the render lab): an invitation card when there is one, then the HTML in
 * an isolated frame (EmailFrame) or the plain text (PlainBody). docs/RENDERING.md §7.
 */
import { useMemo } from 'react';
import type { EmailMessage } from '@/types';
import { analyzeMessage } from '@/lib/mail/analyze';
import { parseCalendar } from '@/lib/mail/calendar';
import { EmailFrame } from './EmailFrame';
import { PlainBody } from './PlainBody';
import { CalendarCard } from './CalendarCard';
import { MailErrorBoundary } from './MailErrorBoundary';
import type { FrameTheme } from '@/lib/mail/visual';

export interface EmailBodyProps {
  message: EmailMessage;
  loadAttachment?: (messageId: string, attachmentId: string) => Promise<string | null>;
  directImages?: boolean;
  theme?: FrameTheme;
  onVerticalScroll?: (deltaY: number) => void;
}

/** A message the pipeline cannot handle shows its plain text instead of taking the app down. */
export function EmailBody(props: EmailBodyProps) {
  const { message } = props;
  return (
    <MailErrorBoundary resetKey={message} fallbackText={() => message.body || message.snippet}>
      <EmailBodyContent {...props} />
    </MailErrorBoundary>
  );
}

function EmailBodyContent({ message, loadAttachment, directImages, theme, onVerticalScroll }: EmailBodyProps) {
  const doc = useMemo(() => analyzeMessage(message), [message]);
  const event = useMemo(() => (message.calendar ? parseCalendar(message.calendar, message.calendarMethod) : null), [message.calendar, message.calendarMethod]);
  // One object per analysis: the frame's srcdoc (a full DOMPurify pass) is rebuilt only when it changes.
  const analysis = useMemo(() => (doc.html ? { ...doc.html, style: doc.html.style, darkReady: doc.darkReady } : null), [doc]);
  if (doc.reaction) {
    return (
      <div className="fm-body" data-style="reaction" data-testid="fm-reaction">
        <span className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-sm" style={{ color: 'var(--text-secondary)' }} aria-label={`Reacted with ${doc.reaction}`}>
          <span className="text-lg leading-none" aria-hidden>
            {doc.reaction}
          </span>
          <span aria-hidden>Reacted</span>
        </span>
      </div>
    );
  }
  return (
    <div className="fm-body" data-style={doc.style}>
      {event && <CalendarCard event={event} />}
      {analysis ? (
        // keyed by message: a frame's state (theme choice, image consent, height, cid: blobs) is one message's
        <EmailFrame key={message.id} message={message} analysis={analysis} loadAttachment={loadAttachment} directImages={directImages} theme={theme} onVerticalScroll={onVerticalScroll} />
      ) : (
        <PlainBody doc={doc} />
      )}
    </div>
  );
}
