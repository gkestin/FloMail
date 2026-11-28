'use client';

/**
 * The voice screen's email card and reading view, standalone for the render lab
 * (/dev/render-lab, docs/RENDERING.md §9): the real EmailCardContent with an idle reveal store, and the
 * reading view's DOM (header, body, ReaderBlocks, "›" chips, Original) without the reader engine. Dev only.
 */
import { useMemo, useState } from 'react';
import type { EmailMessage, EmailThread } from '@/types';
import { RevealStore } from '@/lib/voice/store';
import { buildReadPlan, messageView } from '@/lib/agent/read-plan';
import { ReaderBlocks } from '@/components/mail/ReaderBlocks';
import { EmailCardContent, OriginalButton, OriginalSheet, SkippedChips } from './Card';
import { cardModel } from './model';
import s from './focus.module.css';

export function CardPreview({ thread, height = 720, directImages }: { thread: EmailThread; height?: number; directImages?: boolean }) {
  const reveals = useMemo(() => new RevealStore(), []);
  const model = useMemo(() => cardModel(thread.id, null, thread, undefined), [thread]);
  void directImages;
  return (
    <div className={s.root} style={{ height, borderRadius: 20 }}>
      <div className={s.card} data-testid="lab-card" style={{ margin: 0 }}>
        <div className={s.stage}>
          <div className={s.scroll} data-scroll="1">
            <EmailCardContent model={model} card={null} draft={null} sending={false} reveals={reveals} speed={1} onRead={() => undefined} onMoveToInbox={() => undefined} nameFor={(a) => a.split('@')[0]} />
          </div>
        </div>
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
