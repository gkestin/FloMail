'use client';

/**
 * The voice screen's email document and reading view, standalone for the render lab
 * (/dev/render-lab, docs/RENDERING.md §9): the v2 document ("Show email": the real EmailBody seam in
 * the document's markup), and the reading view's DOM (header, body, ReaderBlocks, "›" chips, Original)
 * without the reader engine. Dev only.
 */
import { useMemo, useState } from 'react';
import type { EmailMessage, EmailThread } from '@/types';
import { buildReadPlan, messageView } from '@/lib/agent/read-plan';
import { ReaderBlocks } from '@/components/mail/ReaderBlocks';
import { OriginalButton, OriginalSheet, SkippedChips } from './Original';
import { EmailBody } from './EmailBody';
import { cardModel } from './model';
import s from './focus.module.css';
import s2 from './v2.module.css';

export function CardPreview({ thread, height = 720, directImages }: { thread: EmailThread; height?: number; directImages?: boolean }) {
  const model = useMemo(() => cardModel(thread.id, null, thread, undefined), [thread]);
  return (
    <div className={[s.root, s2.v2].join(' ')} style={{ height, borderRadius: 20, overflow: 'hidden' }}>
      <div className={s2.docScroll} data-testid="lab-card" style={{ height: '100%', overflowY: 'auto', padding: '14px 16px' }}>
        <div style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 4 }}>
          {model.sender} · {model.count} {model.count === 1 ? 'msg' : 'msgs'}
        </div>
        <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>{model.subject}</div>
        <article className={s2.doc} data-voice-document="email">
          <div className={s2.dbody} data-doc-body="1">
            <EmailBody thread={thread} mode="full" fallback={model.paragraphs} directImages={directImages} />
          </div>
        </article>
      </div>
    </div>
  );
}

export function ReadingPreview({ thread, which = 'latest', height = 720, directImages }: { thread: EmailThread; which?: 'latest' | 'all'; height?: number; directImages?: boolean }) {
  const plan = useMemo(() => buildReadPlan(thread, { which, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }), [thread, which]);
  const model = useMemo(() => cardModel(thread.id, null, thread, undefined), [thread]);
  const [original, setOriginal] = useState<EmailMessage | null>(null);
  const byId = new Map(thread.messages.map((m) => [m.id, m]));
  return (
    <div className={s.root} style={{ height, borderRadius: 20 }}>
      <div className={s.card} data-testid="lab-reading" style={{ margin: 0 }}>
        <div className={s.stage}>
          <div className={s.rhdr}>
            <div className={s.av} style={{ background: model.color }} aria-hidden="true">
              {model.initial}
            </div>
            <div className={s.rs}>
              <div className={s.rsL1}>
                {model.sender} · {model.count} {model.count === 1 ? 'msg' : 'msgs'}
              </div>
              <div className={s.rsL2}>{model.subject}</div>
            </div>
            {model.latest && <OriginalButton onClick={() => setOriginal(model.latest ?? null)} testId="vf-reading-original" />}
          </div>
          <div className={s.rscroll}>
            <div className={[s.body, 'fm-reader'].join(' ')}>
              {plan.messages.map((m, mi) => {
                const message = byId.get(m.messageId);
                const view = message ? messageView(message) : null;
                return (
                  <div key={m.messageId}>
                    {plan.messages.length > 1 && (
                      <div className={s.endline} style={{ margin: '8px 0 14px', textAlign: 'left' }}>
                        Message {mi + 1} of {plan.messages.length} — from {m.from}
                      </div>
                    )}
                    <ReaderBlocks blocks={m.blocks} blockKey={(bi) => `${mi}.${bi}`} sentenceKey={(bi, si) => `${mi}.${bi}.${si}`} sentenceClass={s.s} progressClass={s.paraProg} directImages={directImages} message={message} pictures={view?.pictures} />
                    {message && <SkippedChips skipped={view?.skipped} onOpen={() => setOriginal(message)} />}
                  </div>
                );
              })}
              <div className={s.endline}>End of message · {plan.words} words</div>
            </div>
          </div>
        </div>
      </div>
      {original && <OriginalSheet message={original} subject={model.subject} onClose={() => setOriginal(null)} />}
    </div>
  );
}
