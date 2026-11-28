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
import type { FrameTheme } from '@/lib/mail/visual';

export interface EmailBodyProps {
  message: EmailMessage;
  loadAttachment?: (messageId: string, attachmentId: string) => Promise<string | null>;
  directImages?: boolean;
  theme?: FrameTheme;
  onVerticalScroll?: (deltaY: number) => void;
}

export function EmailBody({ message, loadAttachment, directImages, theme, onVerticalScroll }: EmailBodyProps) {
  const doc = useMemo(() => analyzeMessage(message), [message]);
  const event = useMemo(() => (message.calendar ? parseCalendar(message.calendar, message.calendarMethod) : null), [message.calendar, message.calendarMethod]);
  return (
    <div className="fm-body" data-style={doc.style}>
      {event && <CalendarCard event={event} />}
      {doc.html ? (
        <EmailFrame message={message} analysis={{ ...doc.html, style: doc.html.style, darkReady: doc.darkReady }} loadAttachment={loadAttachment} directImages={directImages} theme={theme} onVerticalScroll={onVerticalScroll} />
      ) : (
        <PlainBody doc={doc} />
      )}
    </div>
  );
}
