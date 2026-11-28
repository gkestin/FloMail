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
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useReducedMotion } from 'framer-motion';
import type { ReadPlace } from '@/lib/agent/read-plan';
import type { VoiceNote } from '@/lib/agent/view-model';
import type { RevealStore } from '@/lib/voice/store';
import { placeKey, type Reader, type ReaderSnapshot } from '@/lib/voice/reader';
import { Icon } from './icons';
import type { CardModel } from './model';
import { NoteExtras } from './Tools';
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
  /**
   * v2 (VOICE-UX-V2 §5, §10.10): no asides (answers are in the lane), no notes count, the body
   * dims by the live signal (not here); `laneCover` = the fraction of the view the lane overlays
   * from the bottom — the sentence being read and the place marker are kept above it.
   */
  v2?: boolean;
  laneCover?: number;
  /**
   * v2 flow (VOICE-UX-V2 §12.3 D): the identity card stays above the stage, so the view has no
   * header of its own — a progress line along its top and one quiet "Close" (keeps the place).
   */
  bare?: boolean;
}

export function ReadingView({ model, reader, snapshot, reveals, exact, asides, notesCount, onCollapse, working, v2, laneCover = 0, bare }: ReadingViewProps) {
  const followLimit = Math.max(0.35, Math.min(FOLLOW_LIMIT, 1 - laneCover - 0.12));
  const followAt = Math.min(FOLLOW_AT, followLimit - 0.12);
  const limits = useRef({ followAt, followLimit });
  limits.current = { followAt, followLimit };
  const reduced = !!useReducedMotion();
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const progRef = useRef<HTMLElement>(null);
  const following = useRef(true);
  const scrollAnim = useRef(0);
  const [pill, setPill] = useState<null | 'up' | 'down'>(null);
  const [subjectOpen, setSubjectOpen] = useState(false);
  const snapRef = useRef(snapshot);
  snapRef.current = snapshot;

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
    if (y < 8 || y > box.height * limits.current.followLimit) scrollTo(el.scrollTop + y - box.height * limits.current.followAt);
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

  // v2: the lane opened over the bottom of the view — the marker (or the sentence) stays visible above it (§10.10).
  useEffect(() => {
    if (!v2 || laneCover <= 0) return;
    const el = scrollRef.current;
    const target = activeEl();
    if (!el || !target) return;
    const box = el.getBoundingClientRect();
    const y = target.getBoundingClientRect().top - box.top;
    if (y > box.height * followLimit || y < 8) scrollTo(el.scrollTop + y - box.height * followAt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v2, laneCover, snapshot.marker]);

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
  const dim = !v2 && snapshot.state === 'paused' && snapshot.pauseReason === 'barge';
  const body: ReactNode[] = [];
  plan.messages.forEach((m, mi) => {
    if (multi) body.push(<div key={`sep-${mi}`} className={s.endline} style={{ margin: '8px 0 14px', textAlign: 'left' }}>Message {mi + 1} of {plan.messages.length} — from {m.from}</div>);
    m.blocks.forEach((b, bi) => {
      const block = `${mi}.${bi}`;
      body.push(
        <p key={block} data-block={block} data-kind={b.kind} style={b.kind === 'attachment' ? { color: 'var(--t3)', fontSize: 14 } : undefined}>
          <i className={s.paraProg} data-prog="1" aria-hidden="true" />
          {b.sentences.map((sentence, si) => (
            <span key={si}>
              <span className={s.s} data-s={`${mi}.${bi}.${si}`}>
                {sentence}
              </span>
              {si < b.sentences.length - 1 ? ' ' : ''}
            </span>
          ))}
        </p>,
      );
      for (const aside of v2 ? [] : asides.filter((a) => a.after === block)) {
        body.push(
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
      }
    });
  });

  return (
    <>
      {bare ? (
        <div className={s.rbare} data-testid="vf-reading-header">
          <span className={s.rbareT}>{model.page ? model.sender : 'Reading'}</span>
          <button className={s.rbareX} onClick={onCollapse} aria-label="Close the reading view (keeps your place)" data-testid="vf-collapse">
            Close
            <Icon name="chevD" small />
          </button>
          <i className={s.prog} ref={progRef} />
        </div>
      ) : (
      <div className={s.rhdr} data-testid="vf-reading-header">
        <div className={s.av} style={{ background: model.color }} aria-hidden="true">
          {model.initial}
        </div>
        <button className={s.rs} onClick={() => setSubjectOpen((o) => !o)} style={{ padding: 0 }}>
          <div className={s.rsL1} data-testid="vf-sender">
            {model.sender} · {model.page ? 'web page' : `${model.count} ${model.count === 1 ? 'msg' : 'msgs'}`}
            {!v2 && notesCount > 0 ? ` · ${notesCount} ${notesCount === 1 ? 'note' : 'notes'}` : ''}
          </div>
          <div className={s.rsL2} style={subjectOpen ? { whiteSpace: 'normal' } : undefined}>
            {model.subject}
          </div>
        </button>
        <button className={s.iconBtn} onClick={onCollapse} aria-label="Close the reading view (keeps your place)" data-testid="vf-collapse">
          <Icon name="chevD" />
        </button>
        <i className={s.prog} ref={progRef} />
      </div>
      )}
      <div className={s.rscroll} ref={scrollRef} tabIndex={-1} data-testid="vf-reading" data-state={snapshot.state} data-voice-document={v2 ? (model.page ? 'page' : 'email') : undefined} style={v2 ? { paddingBottom: 72 } : undefined}>
        <div className={[s.body, dim ? s.bodyDim : ''].join(' ')} ref={bodyRef} data-doc-body="1">
          {body}
          <div className={s.endline}>{snapshot.finished ? 'End of message' : `— ${model.sender.split(' ')[0]} · signature hidden`}</div>
        </div>
      </div>
      {pill && (
        <button className={[s.pillBack, pill === 'down' ? s.pillBackBottom : ''].join(' ')} onClick={backToReading} data-testid="vf-back-to-reading">
          <Icon name={pill === 'up' ? 'up' : 'down'} small />
          Back to reading
        </button>
      )}
    </>
  );
}
