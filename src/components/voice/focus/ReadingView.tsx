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
import type { RevealStore } from '@/lib/voice/store';
import { placeKey, type Reader, type ReaderSnapshot } from '@/lib/voice/reader';
import { Icon } from './icons';
import type { CardModel } from './model';
import { OriginalButton, OriginalSheet, SkippedChips } from './Original';
import { ReaderBlocks, useAttachmentLoader } from '@/components/mail/ReaderBlocks';
import { MailErrorBoundary } from '@/components/mail/MailErrorBoundary';
import { EmailBody as DesignedEmail } from '@/components/mail/EmailBody';
import { frameDocuments, passageRect, setHighlight } from '@/lib/voice/passage';
import { MARK_HIGHLIGHT, MARK_RULE, MIN_FOUND, PARA_RULE, READ_HIGHLIGHT, READ_RULE, mapSentences, messageContainer, type SentenceMap } from './frameReading';
import s from './focus.module.css';

const FOLLOW_AT = 0.3;
const FOLLOW_LIMIT = 0.75;

export interface ReadingViewProps {
  model: CardModel;
  reader: Reader;
  snapshot: ReaderSnapshot;
  reveals: RevealStore;
  /** Sentence tint (alignment) or paragraph bar + progress (no timestamps). */
  exact: boolean;
  onCollapse: () => void;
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
  /**
   * Read over the email AS DESIGNED (Dec 2026): the thread view's rendering of each message read, the
   * sentence heard lit inside it (frameReading.ts); the reader layout when too little of the plan is
   * found in it (or for a web page).
   */
  designed?: boolean;
}

export function ReadingView({ model, reader, snapshot, reveals, exact, onCollapse, v2, laneCover = 0, bare, designed }: ReadingViewProps) {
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
  /** The message shown as designed ("Original" in the header, a "›" chip). */
  const [original, setOriginal] = useState<EmailMessage | null>(null);
  const snapRef = useRef(snapshot);
  snapRef.current = snapshot;
  const loadAttachment = useAttachmentLoader();
  // The email as designed: null until its sentences were looked for, false when too few were found (reader layout).
  const [frameOk, setFrameOk] = useState<boolean | null>(null);
  const planHash = snapshot.plan.hash;
  useEffect(() => setFrameOk(null), [planHash]);
  const designedOn = !!designed && !model.page && frameOk !== false;
  const designedRef = useRef(designedOn);
  designedRef.current = designedOn;
  const mapRef = useRef<SentenceMap | null>(null);
  /** The sentence lit (designed): its place key; the marked one when paused. */
  const litRef = useRef<string | null>(null);
  const markRef = useRef<string | null>(null);
  const docs = useCallback((): Document[] => [document, ...frameDocuments(bodyRef.current)], []);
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
  /** Where the sentence heard (or the marked one) is on screen: an element of the reader layout, or a range inside the email as designed. */
  const activeRect = (): DOMRect | null => {
    if (designedRef.current) {
      const key = litRef.current ?? markRef.current;
      const range = key ? mapRef.current?.ranges.get(key) ?? mapRef.current?.blocks.get(key) : null;
      return range ? passageRect(range) : null;
    }
    return activeEl()?.getBoundingClientRect() ?? null;
  };

  /** Pill only when the active sentence is off screen, pointing to it. */
  const checkPill = useCallback(() => {
    const el = scrollRef.current;
    const r = activeRect();
    if (!el || !r || following.current) {
      setPill(null);
      return;
    }
    const box = el.getBoundingClientRect();
    setPill(r.bottom < box.top + 8 ? 'up' : r.top > box.bottom - 8 ? 'down' : null);
  }, []);

  const follow = useCallback(() => {
    const el = scrollRef.current;
    const r = activeRect();
    if (!el || !r || !following.current) return;
    const box = el.getBoundingClientRect();
    const y = r.top - box.top;
    if (y < 8 || y > box.height * limits.current.followLimit) scrollTo(el.scrollTop + y - box.height * limits.current.followAt);
  }, [scrollTo]);

  // The highlight: attributes on DOM nodes, driven by the audio clock (reveal store), not React state.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let lastKey: string | null = null;
    let lastPara: string | null = null;
    let force = true;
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
      // The email as designed: the sentence heard lit inside it (a sentence not found there keeps the last one lit);
      // a voice without timestamps lights its paragraph instead (its sentence timing is a guess).
      const unit = exact ? place : para;
      if (designedRef.current && (unit !== litRef.current || force)) {
        const range = unit ? (exact ? mapRef.current?.ranges : mapRef.current?.blocks)?.get(unit) ?? null : null;
        if (range || !unit) {
          setHighlight(READ_HIGHLIGHT, range, docs(), exact ? READ_RULE : PARA_RULE);
          litRef.current = range ? unit : null;
        }
      }
      force = false;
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
  }, [reader, reveals, exact, follow, checkPill, designedOn, frameOk, docs]);

  // The email as designed: find the plan's sentences in it once its frames have loaded (and again when a frame
  // reloads: the theme switch, images allowed); too few found → the reader layout.
  useEffect(() => {
    if (!designed || model.page) return;
    const body = bodyRef.current;
    if (!body) return;
    let stopped = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const plan = snapRef.current.plan;
    const run = (): void => {
      timer = null;
      if (stopped) return;
      const map = mapSentences(plan, (mi) => messageContainer(body.querySelector(`[data-reading-message="${mi}"]`)));
      mapRef.current = map;
      if (map.complete) {
        setFrameOk(map.total > 0 && map.found / map.total >= MIN_FOUND);
        litRef.current = null;
        requestAnimationFrame(() => {
          follow();
          checkPill();
        });
        return;
      }
      if (++tries < 30) timer = setTimeout(run, 200);
      else setFrameOk(false);
    };
    const again = (): void => {
      if (timer) clearTimeout(timer);
      tries = 0;
      timer = setTimeout(run, 120);
    };
    run();
    body.addEventListener('load', again, true);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      body.removeEventListener('load', again, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [designed, model.page, planHash]);
  useEffect(
    () => () => {
      const all = docs();
      setHighlight(READ_HIGHLIGHT, null, all, READ_RULE);
      setHighlight(MARK_HIGHLIGHT, null, all, MARK_RULE);
    },
    [docs],
  );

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
    if (designedRef.current) {
      const all = docs();
      if (snapshot.state !== 'reading') {
        setHighlight(READ_HIGHLIGHT, null, all, READ_RULE);
        litRef.current = null;
      }
      const mk = marker && snapshot.state !== 'reading' ? mapRef.current?.ranges.get(placeKey(marker)) ?? null : null;
      setHighlight(MARK_HIGHLIGHT, mk, all, MARK_RULE);
      markRef.current = mk && marker ? placeKey(marker) : null;
    }
    if (progRef.current) progRef.current.style.width = `${Math.round(reader.progress() * 100)}%`;
  }, [snapshot, reader, docs, frameOk]);

  // v2: the lane opened over the bottom of the view — the marker (or the sentence) stays visible above it (§10.10).
  useEffect(() => {
    if (!v2 || laneCover <= 0) return;
    const el = scrollRef.current;
    const r = activeRect();
    if (!el || !r) return;
    const box = el.getBoundingClientRect();
    const y = r.top - box.top;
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
    const r = activeRect();
    if (el && r) scrollTo(el.scrollTop + r.top - el.getBoundingClientRect().top - el.clientHeight * FOLLOW_AT);
  };

  const plan = snapshot.plan;
  const multi = plan.messages.length > 1;
  const dim = !v2 && snapshot.state === 'paused' && snapshot.pauseReason === 'barge';
  const body: ReactNode[] = [];
  plan.messages.forEach((m, mi) => {
    if (multi) body.push(<div key={`sep-${mi}`} className={s.endline} style={{ margin: '8px 0 14px', textAlign: 'left' }}>Message {mi + 1} of {plan.messages.length} — from {m.from}</div>);
    // The plan's blocks as the reader shows them (docs/RENDERING.md §7.7): headings, lists, tables, pictures,
    // link chips — every spoken sentence a span the audio clock lights (data-block "m.b", data-s "m.b.s").
    const message = messagesById.get(m.messageId);
    if (designedOn && message && !message._metadataOnly) {
      // The message as designed (the thread view's rendering); its sentences are lit inside it.
      body.push(
        <div key={`d-${mi}`} className={s.rdesigned} data-reading-message={mi} data-designed="1">
          <DesignedEmail message={message} loadAttachment={loadAttachment} />
        </div>,
      );
      return;
    }
    const view = message ? messageView(message) : null;
    const reader = (
      <MailErrorBoundary key={`m-${mi}`} resetKey={plan} fallbackText={() => (multi ? '' : model.latest?.body) || m.blocks.map((b) => b.sentences.join(' ')).join('\n\n')}>
        <ReaderBlocks
          blocks={m.blocks}
          blockKey={(bi) => `${mi}.${bi}`}
          sentenceKey={(bi, si) => `${mi}.${bi}.${si}`}
          sentenceClass={s.s}
          progressClass={s.paraProg}
          message={message}
          pictures={view?.pictures}
        />
      </MailErrorBoundary>
    );
    // (designed, but this message is not on hand as designed: its plan text, found like any other)
    body.push(designedOn ? <div key={`m-${mi}`} data-reading-message={mi}>{reader}</div> : reader);
    // Quoted history / a signature left out of this message (§9.2): "›" chips that open it as designed.
    if (message && !designedOn) body.push(<SkippedChips key={`skip-${mi}`} skipped={view?.skipped} onOpen={() => setOriginal(message)} />);
  });

  return (
    <>
      {bare ? (
        <div className={s.rbare} data-testid="vf-reading-header">
          <span className={s.rbareT}>{model.page ? model.sender : 'Reading'}</span>
          {model.latest && !model.page && !designedOn && <OriginalButton onClick={() => setOriginal(model.latest ?? null)} testId="vf-reading-original" />}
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
      )}
      <div className={s.rscroll} ref={scrollRef} tabIndex={-1} data-testid="vf-reading" data-state={snapshot.state} data-designed={designedOn ? (frameOk ? 'on' : 'pending') : 'off'} data-voice-document={v2 ? (model.page ? 'page' : 'email') : undefined} style={v2 ? { paddingBottom: 72 } : undefined}>
        <div className={[s.body, 'fm-reader', dim ? s.bodyDim : ''].join(' ')} ref={bodyRef} data-doc-body="1">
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
