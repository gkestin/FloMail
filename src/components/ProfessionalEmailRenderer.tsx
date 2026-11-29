'use client';

/**
 * ProfessionalEmailRenderer — one message's body in the thread view and the draft preview
 * (docs/RENDERING.md §7). The body itself is <EmailBody>: the mail pipeline's isolated frame for HTML
 * (sanitized in the browser, no scripts, images through FloMail's proxy, quotes behind "•••",
 * designed mail on paper and fitted to the width, conversational mail in the dark theme) or the
 * plain-text view. This wrapper keeps the card chrome, the metadata-only placeholder and the
 * Copy / Listen bar.
 */
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Copy, Check } from 'lucide-react';
import { EmailMessage } from '@/types';
import { TTSController } from './TTSController';
import { EmailBody, type EmailBodyProps } from './mail/EmailBody';
import { readerText } from '@/lib/mail/text';
import { getAttachment } from '@/lib/gmail';

interface ProfessionalEmailRendererProps {
  message: EmailMessage;
  isReply?: boolean;
  depth?: number;
  className?: string;
  onNextEmail?: () => void;
  onPreviousEmail?: () => void;
  /** Gmail access token, to load cid: images Gmail did not inline. */
  getAccessToken?: () => Promise<string | null>;
  /** The render lab: its own attachment bytes, a forced theme, images straight from senders. */
  bodyProps?: Pick<EmailBodyProps, 'loadAttachment' | 'theme' | 'directImages'>;
}

const COLORS = {
  card: '#131316',
  elevated: '#1a1a1f',
  text: { secondary: 'rgba(255, 255, 255, 0.70)', tertiary: 'rgba(255, 255, 255, 0.50)', quaternary: 'rgba(255, 255, 255, 0.30)' },
  border: { default: 'rgba(255, 255, 255, 0.08)', strong: 'rgba(255, 255, 255, 0.12)', subtle: 'rgba(255, 255, 255, 0.04)' },
};

export function ProfessionalEmailRenderer({ message, isReply = false, depth = 0, className = '', getAccessToken, bodyProps }: ProfessionalEmailRendererProps) {
  const [copied, setCopied] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const isMetadataOnly = !!message._metadataOnly;

  // What Copy and Listen use: the sender's own text (no quoted history, no footers).
  // A message the pipeline cannot handle falls back to its plain text here too (the body shows a notice).
  const ttsContent = useMemo(() => {
    if (isMetadataOnly) return message.body || message.snippet;
    try {
      return readerText(message);
    } catch {
      return message.body || message.snippet;
    }
  }, [message, isMetadataOnly]);

  const loadAttachment = useCallback(
    async (messageId: string, attachmentId: string): Promise<string | null> => {
      const token = getAccessToken ? await getAccessToken() : null;
      if (!token) return null;
      return getAttachment(token, messageId, attachmentId);
    },
    [getAccessToken],
  );

  // Vertical gestures inside the frame go on to the thread view (scroll-to-expand), as before.
  const onVerticalScroll = useCallback((deltaY: number) => {
    rootRef.current?.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaX: 0, bubbles: true, cancelable: true }));
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(ttsContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  }, [ttsContent]);

  return (
    <div
      ref={rootRef}
      className={`professional-email-renderer ${className}`}
      style={{
        ...(depth > 0 ? { borderLeft: `2px solid ${COLORS.border.default}`, paddingLeft: 12, marginLeft: Math.min(depth * 16, 48) } : {}),
        background: isReply ? COLORS.card : 'transparent',
        borderRadius: isReply ? 8 : 0,
        padding: isReply ? 12 : 0,
        marginBottom: isReply ? 8 : 0,
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      }}
    >
      {/* The bleed host (EmailFrame): designed mail on a phone takes the whole card full-bleed and the card's
          chrome goes (globals.css). On a phone the card's padding is 12 px (globals.css, .fm-msg-card). */}
      <div
        className={depth === 0 ? 'message-card fm-msg-card' : 'message-card'}
        data-fm-bleed-host={depth === 0 ? '' : undefined}
        style={{
          background: depth === 0 ? COLORS.card : 'transparent',
          borderRadius: 8,
          padding: depth === 0 ? 16 : '8px 0',
          border: depth === 0 ? `1px solid ${COLORS.border.subtle}` : 'none',
        }}
      >
        <div className="email-content">
          {isMetadataOnly ? (
            <div>
              <div className="whitespace-pre-wrap" style={{ color: COLORS.text.secondary, fontSize: 15, lineHeight: 1.6, fontStyle: 'italic' }}>
                {message.body || message.snippet}
              </div>
              <div className="flex items-center gap-2 mt-2" style={{ color: COLORS.text.quaternary, fontSize: 13 }}>
                <div className="w-3 h-3 rounded-full animate-pulse" style={{ background: COLORS.border.strong }} />
                Loading full message...
              </div>
            </div>
          ) : (
            <EmailBody message={message} loadAttachment={getAccessToken ? loadAttachment : undefined} onVerticalScroll={onVerticalScroll} {...bodyProps} />
          )}
        </div>

        <div className="action-bar mt-4 pt-3 flex items-center gap-2" style={{ borderTop: `1px solid ${COLORS.border.subtle}` }}>
          <button
            onClick={handleCopy}
            className="action-btn flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs transition-all hover:bg-white/5"
            style={{ background: 'transparent', color: COLORS.text.tertiary, border: `1px solid ${COLORS.border.subtle}` }}
          >
            {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <TTSController content={ttsContent} id={`email-${message.id}`} compact={true} />
        </div>
      </div>
    </div>
  );
}
