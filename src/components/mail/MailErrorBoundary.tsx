'use client';

/**
 * A failure inside one email's rendering (the analyzer, the sanitizer, a read plan) stays inside that
 * email: instead of taking the app down, the email shows a short notice and its plain text, as React
 * text (never markup). Used around EmailBody's content and the voice card / reading view's ReaderBlocks.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface MailErrorBoundaryProps {
  children: ReactNode;
  /** The email's plain text (message.body), asked for only after a failure. */
  fallbackText?: () => string | null | undefined;
  /** A different value (another message) clears the failure and tries again. */
  resetKey?: unknown;
}

interface State {
  failed: boolean;
  key: unknown;
}

/** Enough to read; a pathological body is not laid out in full. */
const MAX_FALLBACK_CHARS = 100_000;

export class MailErrorBoundary extends Component<MailErrorBoundaryProps, State> {
  state: State = { failed: false, key: this.props.resetKey };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: MailErrorBoundaryProps, state: State): Partial<State> | null {
    return Object.is(props.resetKey, state.key) ? null : { failed: false, key: props.resetKey };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // The error only (no email content): a message the pipeline could not handle.
    console.error('[mail] could not display an email:', error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    let text = '';
    try {
      text = (this.props.fallbackText?.() || '').slice(0, MAX_FALLBACK_CHARS);
    } catch {
      text = '';
    }
    return (
      <div className="fm-render-error" role="note" data-testid="fm-render-error">
        <div style={{ fontSize: 12, opacity: 0.6, marginBottom: text ? 8 : 0 }}>This email couldn&rsquo;t be displayed.</div>
        {text && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 14, lineHeight: 1.55 }}>{text}</div>}
      </div>
    );
  }
}
