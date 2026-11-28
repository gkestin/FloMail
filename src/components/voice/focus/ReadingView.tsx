'use client';

/**
 * The reading view (docs/VOICE-UX.md §7.5–7.6, §9): the email's text from the
 * server's ReadPlan, every sentence a span with its place id. The highlight
 * follows the AUDIO: a subscription to the reveal store toggles attributes on
 * DOM nodes (never React state per tick) —
 *   - exact voices (ElevenLabs): a quiet tint on the sentence being heard + the
 *     paragraph's side bar;
 *   - estimated voices (Aura): the paragraph's side bar with a progress line.
 * Following keeps the sentence at ~30 % of the view, scrolling only when it
 * passes 75 % or hides under the header (rAF, cancellable). Touch / wheel / keys
 * detach it; "Back to reading" appears only while the sentence is off screen.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useReducedMotion } from 'framer-motion';
import type { EmailMessage } from '@/types';
import { messageView, type ReadPlace } from '@/lib/agent/read-plan';
import type { VoiceNote } from '@/lib/agent/view-model';
import type { RevealStore } from '@/lib/voice/store';
import { placeKey, type Reader, type ReaderSnapshot } from '@/lib/voice/reader';
import { Icon } from './icons';
import type { CardModel } from './model';
import { NoteExtras } from './Tools';
import { OriginalButton, OriginalSheet, SkippedChips } from './Card';
import { ReaderBlocks } from '@/components/mail/ReaderBlocks';
import { MailErrorBoundary } from '@/components/mail/MailErrorBoundary';
import s from './focus.module.css';

const FOLLOW_AT = 0.3;
const FOLLOW_LIMIT = 0.75;

export interface ReadingAside {
  /** Block (paragraph) it follows: "message.block". */
  after: string;
  note: VoiceNote | undefined;
  /** The answer is over and the read went on: a one-line chip. */
  folded: boolean;
  request: string;
}

export interface ReadingViewProps {
  model: CardModel;
  reader: Reader;
  snapshot: ReaderSnapshot;
  reveals: RevealStore;
  /** Sentence tint (alignment) or paragraph bar + progress (no timestamps). */
  exact: boolean;
  asides: ReadingAside[];
  notesCount: number;
  onCollapse: () => void;
  /** A tool is working on the question asked mid-read: its label shows inside the open aside (§13.8). */
  working?: string | null;
  onJump?: (place: ReadPlace) => void;
}

export function ReadingView({ model, reader, snapshot, reveals, exact, asides, notesCount, onCollapse, working }: ReadingViewProps) {
  const reduced = !!useReducedMotion();
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const progRef = useRef<HTMLElement>(null);
  const following = useRef(true);
  const scrollAnim = useRef(0);
  const [pill, setPill] = useState<null | 'up' | 'down'>(null);
  const [subjectOpen, setSubjectOpen] = useState(false);
  /** The message shown as designed ("Original" in the header, a "›" chip). */
  const [original, setOriginal] = useState<EmailMessage | null>(null);
  const snapRef = useRef(snapshot);
  snapRef.current = snapshot;
  // The thread's messages the app holds, by id: a plan message's pictures and "›" chips come from it.
  const messagesById = useMemo(() => new Map([...model.earlier, ...(model.latest ? [model.latest] : [])].map((m) => [m.id, m])), [model.earlier, model.latest]);

  /** Smooth scroll by rAF (cancellable); reduced motion jumps. */
  const scrollTo = useCallback(
    (top: number) => {
      const el = scrollRef.current;
      if (!el) return;
      cancelAnimationFrame(scrollAnim.current);
      if (reduced) {
        el.scrollTop = top;
        return;
      }
      const from = el.scrollTop;
      const start = performance.now();
      const dur = 300;
      const stepFn = (now: number): void => {
        const k = Math.min(1, (now - start) / dur);
        const e = 1 - Math.pow(1 - k, 3);
        el.scrollTop = from + (top - from) * e;
        if (k < 1 && following.current) scrollAnim.current = requestAnimationFrame(stepFn);
      };
      scrollAnim.current = requestAnimationFrame(stepFn);
    },
    [reduced],
  );

  const activeEl = (): HTMLElement | null => {
    const body = bodyRef.current;
    if (!body) return null;
    return body.querySelector<HTMLElement>('[data-on="1"]') ?? body.querySelector<HTMLElement>('p[data-state="active"]') ?? body.querySelector<HTMLElement>('[data-mk="1"]');
  };

  /** Pill only when the active sentence is off screen, pointing to it. */
  const checkPill = useCallback(() => {
    const el = scrollRef.current;
    const target = activeEl();
    if (!el || !target || following.current) {
      setPill(null);
      return;
    }
    const box = el.getBoundingClientRect();
    const r = target.getBoundingClientRect();
    setPill(r.bottom < box.top + 8 ? 'up' : r.top > box.bottom - 8 ? 'down' : null);
  }, []);

  const follow = useCallback(() => {
    const el = scrollRef.current;
    const target = activeEl();
    if (!el || !target || !following.current) return;
    const box = el.getBoundingClientRect();
    const r = target.getBoundingClientRect();
    const y = r.top - box.top;
    if (y < 8 || y > box.height * FOLLOW_LIMIT) scrollTo(el.scrollTop + y - box.height * FOLLOW_AT);
  }, [scrollTo]);

  // The highlight: attributes on DOM nodes, driven by the audio clock (reveal store), not React state.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let lastKey: string | null = null;
    let lastPara: string | null = null;
    const apply = (): void => {
      reader.tick();
      const snap = snapRef.current;
      // Between two sentences (the pause after a full stop) the last one stays lit: no flicker, never ahead.
      const key = snap.state === 'reading' ? reader.speakingKey() : null;
      const found = key ? Object.entries(snap.keys).find(([, k]) => k === key)?.[0] ?? null : null;
      const place = found ?? (snap.state === 'reading' && lastKey && Object.prototype.hasOwnProperty.call(snap.keys, lastKey) ? lastKey : null);
      const para = place ? place.split('.').slice(0, 2).join('.') : null;
      if (exact && place !== lastKey) {
        if (lastKey) body.querySelector(`[data-s="${lastKey}"]`)?.removeAttribute('data-on');
        if (place) body.querySelector(`[data-s="${place}"]`)?.setAttribute('data-on', '1');
      }
      if (para !== lastPara) {
        if (lastPara) {
          const p = body.querySelector(`p[data-block="${lastPara}"]`);
          if (p?.getAttribute('data-state') === 'active') p.removeAttribute('data-state');
        }
        if (para) body.querySelector(`p[data-block="${para}"]`)?.setAttribute('data-state', 'active');
      }
      // Estimated voices: a progress line in the paragraph's side bar.
      if (!exact && para && snap.state === 'reading') {
        const p = body.querySelector<HTMLElement>(`p[data-block="${para}"]`);
        const bar = p?.querySelector<HTMLElement>('[data-prog]');
        if (p && bar) {
          const spans = [...p.querySelectorAll<HTMLElement>('[data-s]')];
          let total = 0;
          let done = 0;
          for (const span of spans) {
            const k = snap.keys[span.dataset.s ?? ''];
            const len = span.textContent?.length ?? 0;
            total += len;
            const r = k ? reveals.get(k) : undefined;
            done += r ? (r.status === 'done' ? len : Math.min(len, r.chars)) : 0;
          }
          bar.style.height = `${total ? Math.round((done / total) * Math.max(0, p.clientHeight - 8)) : 0}px`;
        }
      }
      if (progRef.current) progRef.current.style.width = `${Math.round(reader.progress() * 100)}%`;
      if (place !== lastKey || para !== lastPara) {
        lastKey = place;
        lastPara = para;
        requestAnimationFrame(() => {
          follow();
          checkPill();
        });
      }
    };
    apply();
    return reveals.subscribe(apply);
  }, [reader, reveals, exact, follow, checkPill]);

  // The place marker (paused / stopped): a still grey tint on the sentence + grey bar, the rest dimmed.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    body.querySelectorAll('[data-mk]').forEach((n) => n.removeAttribute('data-mk'));
    body.querySelectorAll('p[data-state="marked"]').forEach((n) => n.removeAttribute('data-state'));
    if (snapshot.state !== 'reading') {
      body.querySelectorAll('[data-on]').forEach((n) => n.removeAttribute('data-on'));
      body.querySelectorAll('p[data-state="active"]').forEach((n) => n.removeAttribute('data-state'));
    }
    const marker = snapshot.marker;
    if (marker && snapshot.state !== 'reading') {
      body.querySelector(`[data-s="${placeKey(marker)}"]`)?.setAttribute('data-mk', '1');
      body.querySelector(`p[data-block="${marker.message}.${marker.block}"]`)?.setAttribute('data-state', 'marked');
    }
    if (progRef.current) progRef.current.style.width = `${Math.round(reader.progress() * 100)}%`;
  }, [snapshot, reader]);

  // Detach on the user's own scrolling (touch / wheel / keys — not the `scroll` event, which we cause too).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const detach = (): void => {
      if (!following.current) return;
      following.current = false;
      cancelAnimationFrame(scrollAnim.current);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) detach();
    };
    el.addEventListener('touchstart', detach, { passive: true });
    el.addEventListener('wheel', detach, { passive: true });
    el.addEventListener('keydown', onKey);
    el.addEventListener('scroll', checkPill, { passive: true });
    return () => {
      el.removeEventListener('touchstart', detach);
      el.removeEventListener('wheel', detach);
      el.removeEventListener('keydown', onKey);
      el.removeEventListener('scroll', checkPill);
      cancelAnimationFrame(scrollAnim.current);
    };
  }, [checkPill]);

  // A new stretch (start / resume) follows again.
  useEffect(() => {
    if (snapshot.state === 'reading') {
      following.current = true;
      requestAnimationFrame(follow);
    }
  }, [snapshot.state, snapshot.keys, follow]);

  const backToReading = (): void => {
    following.current = true;
    setPill(null);
    const el = scrollRef.current;
    const target = activeEl();
    if (el && target) scrollTo(el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight * FOLLOW_AT);
  };

  const plan = snapshot.plan;
  const multi = plan.messages.length > 1;
  const dim = snapshot.state === 'paused' && snapshot.pauseReason === 'barge';
  const body: ReactNode[] = [];
  plan.messages.forEach((m, mi) => {
    if (multi) body.push(<div key={`sep-${mi}`} className={s.endline} style={{ margin: '8px 0 14px', textAlign: 'left' }}>Message {mi + 1} of {plan.messages.length} — from {m.from}</div>);
    const asideFor = (bi: number): ReactNode => {
      const block = `${mi}.${bi}`;
      return asides
        .filter((a) => a.after === block)
        .map((aside) =>
          aside.folded ? (
            <button key={`aside-${aside.request}`} className={s.achip} data-testid="vf-aside-chip">
              <Icon name="note" small />
              You asked: {aside.request}
            </button>
          ) : (
            <div key={`aside-${aside.request}`} className={s.aside} data-testid="vf-aside">
              <div className={s.noteQ}>You · {aside.request}</div>
              {aside.note ? (
                <div className={[s.noteA, s.t1].join(' ')}>{aside.note.text}</div>
              ) : working ? (
                <div className={s.workingLine} data-testid="vf-aside-working">
                  {working}
                </div>
              ) : (
                <div className={[s.noteA, s.t1].join(' ')} />
              )}
              {aside.note && <NoteExtras note={aside.note} />}
              <div className={s.asideF}>Back to the {model.page ? 'page' : 'email'} when you&rsquo;re quiet</div>
            </div>
          ),
        );
    };
    const message = messagesById.get(m.messageId);
    const view = message ? messageView(message) : null;
    body.push(
      <MailErrorBoundary key={`m-${mi}`} resetKey={plan} fallbackText={() => (multi ? '' : model.latest?.body) || m.blocks.map((b) => b.sentences.join(' ')).join('\n\n')}>
        <ReaderBlocks
          blocks={m.blocks}
          blockKey={(bi) => `${mi}.${bi}`}
          sentenceKey={(bi, si) => `${mi}.${bi}.${si}`}
          sentenceClass={s.s}
          progressClass={s.paraProg}
          after={asideFor}
          message={message}
          pictures={view?.pictures}
        />
      </MailErrorBoundary>,
    );
    // Quoted history / a signature left out of this message (§9.2): "›" chips that open it as designed.
    if (message) body.push(<SkippedChips key={`skip-${mi}`} skipped={view?.skipped} onOpen={() => setOriginal(message)} />);
  });

  return (
    <>
      <div className={s.rhdr} data-testid="vf-reading-header">
        <div className={s.av} style={{ background: model.color }} aria-hidden="true">
          {model.initial}
        </div>
        <button className={s.rs} onClick={() => setSubjectOpen((o) => !o)} style={{ padding: 0 }}>
          <div className={s.rsL1} data-testid="vf-sender">
            {model.sender} · {model.page ? 'web page' : `${model.count} ${model.count === 1 ? 'msg' : 'msgs'}`}
            {notesCount > 0 ? ` · ${notesCount} ${notesCount === 1 ? 'note' : 'notes'}` : ''}
          </div>
          <div className={s.rsL2} style={subjectOpen ? { whiteSpace: 'normal' } : undefined}>
            {model.subject}
          </div>
        </button>
        {model.latest && !model.page && <OriginalButton onClick={() => setOriginal(model.latest ?? null)} testId="vf-reading-original" />}
        <button className={s.iconBtn} onClick={onCollapse} aria-label="Close the reading view (keeps your place)" data-testid="vf-collapse">
          <Icon name="chevD" />
        </button>
        <i className={s.prog} ref={progRef} />
      </div>
      <div className={s.rscroll} ref={scrollRef} tabIndex={-1} data-testid="vf-reading" data-state={snapshot.state}>
        <div className={[s.body, 'fm-reader', dim ? s.bodyDim : ''].join(' ')} ref={bodyRef}>
          {body}
          {/* A left-out signature is said by its "Signature ›" chip (only when the plan skipped one). */}
          {snapshot.finished && <div className={s.endline}>End of message</div>}
        </div>
      </div>
      {original && <OriginalSheet message={original} subject={model.subject} onClose={() => setOriginal(null)} />}
      {pill && (
        <button className={[s.pillBack, pill === 'down' ? s.pillBackBottom : ''].join(' ')} onClick={backToReading} data-testid="vf-back-to-reading">
          <Icon name={pill === 'up' ? 'up' : 'down'} small />
          Back to reading
        </button>
      )}
    </>
  );
}
