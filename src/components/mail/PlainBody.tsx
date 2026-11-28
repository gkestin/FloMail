'use client';

/**
 * A plain-text email in the thread view (docs/RENDERING.md §7.6): reflowed paragraphs (hard wraps at
 * ~72 columns joined; short lines, addresses and poems kept), lists, headings, preformatted runs in
 * monospace, links tappable, quoted history behind "•••", signature muted.
 */
import { useState } from 'react';
import Linkify from 'linkify-react';
import type { MailBlock, MailDoc } from '@/lib/mail/types';
import { openExternal } from '@/lib/native';

/** Hard-wrapped lines (most 55–80 chars) are one flowing paragraph; otherwise keep the line breaks. */
export function reflow(text: string): string {
  const lines = text.split('\n');
  if (lines.length < 2) return text;
  const long = lines.slice(0, -1).filter((l) => l.length >= 55 && l.length <= 80).length;
  if (long >= Math.max(1, (lines.length - 1) * 0.6)) return lines.map((l) => l.trim()).join(' ');
  return text;
}

const linkOptions = {
  target: '_blank',
  rel: 'noopener noreferrer',
  attributes: {
    onClick: (e: React.MouseEvent<HTMLAnchorElement>) => {
      e.preventDefault();
      const href = e.currentTarget.getAttribute('href');
      if (href) void openExternal(href);
    },
  },
};

function Block({ b }: { b: MailBlock }) {
  switch (b.kind) {
    case 'heading':
      return <div className="fm-p-heading" style={{ fontWeight: 600, fontSize: b.level === 1 ? 17 : 16, margin: '14px 0 6px' }}>{b.text}</div>;
    case 'list_item':
      return (
        <div style={{ display: 'flex', gap: 8, margin: '3px 0', paddingLeft: ((b.level ?? 1) - 1) * 16 }}>
          <span style={{ opacity: 0.6, minWidth: 14, textAlign: 'right' }}>{b.ordered ? `${b.index ?? ''}.` : '•'}</span>
          <span style={{ flex: 1 }}>
            <Linkify options={linkOptions}>{b.text}</Linkify>
          </span>
        </div>
      );
    case 'separator':
      return <hr style={{ border: 0, borderTop: '1px solid rgba(255,255,255,.12)', margin: '12px 0' }} />;
    case 'code':
      return <pre style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12.5, lineHeight: 1.45, whiteSpace: 'pre', overflowX: 'auto', margin: '8px 0', padding: '8px 10px', borderRadius: 6, background: 'rgba(255,255,255,.05)' }}>{b.text}</pre>;
    case 'forward_header':
      return (
        <div style={{ margin: '12px 0 8px', padding: '8px 10px', borderLeft: '2px solid rgba(255,255,255,.2)', fontSize: 13, color: 'rgba(255,255,255,.65)' }}>
          <div style={{ fontWeight: 600, marginBottom: 2 }}>Forwarded message</div>
          {b.meta?.from && <div>From: {b.meta.from}</div>}
          {b.meta?.date && <div>Date: {b.meta.date}</div>}
          {b.meta?.subject && <div>Subject: {b.meta.subject}</div>}
        </div>
      );
    default:
      return (
        <p style={{ margin: '0 0 12px', whiteSpace: 'pre-line' }} dir={b.rtl ? 'rtl' : undefined}>
          <Linkify options={linkOptions}>{reflow(b.text)}</Linkify>
        </p>
      );
  }
}

export function PlainBody({ doc }: { doc: MailDoc }) {
  const [showQuote, setShowQuote] = useState(false);
  const firstQuote = doc.blocks.findIndex((b) => b.zone === 'quote');
  return (
    <div className="fm-plain" style={{ color: 'rgba(255,255,255,.9)', fontSize: 15, lineHeight: 1.55, overflowWrap: 'anywhere' }} data-testid="fm-plain">
      {doc.blocks.map((b, i) => {
        if (b.zone === 'quote') {
          if (i !== firstQuote) return showQuote ? <div key={i} style={{ opacity: 0.7, borderLeft: '2px solid rgba(255,255,255,.18)', paddingLeft: 10 }}><Block b={b} /></div> : null;
          return (
            <div key={i}>
              <button type="button" onClick={() => setShowQuote((s) => !s)} aria-expanded={showQuote} title="Show trimmed content" style={{ background: 'rgba(255,255,255,.1)', color: 'rgba(255,255,255,.75)', border: 0, borderRadius: 10, padding: '0 10px', height: 20, fontWeight: 600, letterSpacing: 1, margin: '6px 0' }}>
                •••
              </button>
              {showQuote && (
                <div style={{ opacity: 0.7, borderLeft: '2px solid rgba(255,255,255,.18)', paddingLeft: 10 }}>
                  <Block b={b} />
                </div>
              )}
            </div>
          );
        }
        const muted = b.zone === 'signature' || b.zone === 'mua' || b.zone === 'footer' || b.zone === 'disclaimer' || b.zone === 'banner';
        return (
          <div key={i} style={muted ? { opacity: 0.6, fontSize: 13 } : undefined} data-zone={b.zone}>
            <Block b={b} />
          </div>
        );
      })}
    </div>
  );
}
