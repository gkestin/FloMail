'use client';

/**
 * The flow model (docs/VOICE-UX-V2.md §12): an identity card and ONE stage under it.
 *
 *  - IdentityCard: who, when, how many, to whom, the subject — always on screen while an email is
 *    in focus (the strongest scent, §12.1). "From Maya —" tints the sender's name while heard.
 *  - SummaryBlock: the AI summary, labelled ("AI summary · needs you"), tinted sentence by
 *    sentence as it is heard (P4); "Show email" and "Read it · 2 min" are plain affordances.
 *  - ConversationStage: the summary as the only body text, then what was said about the email.
 *  - EmailStage: the email as a document (the sender's words only, P1) — the summary as a chip on
 *    a phone, the Read control in its header, earlier messages one tap away, passages marked.
 */
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { EmailMessage, EmailThread } from '@/types';
import type { VoiceCard } from '@/lib/agent/view-model';
import { FLASH_MS } from '@/lib/agent/view-model';
import type { LaneItem } from '@/lib/agent/lane';
import type { RevealStore } from '@/lib/voice/store';
import { activeRange, type Sentence } from '@/lib/voice/active-range';
import { categoryLabel, chipLine, type SummaryShape, type SummaryView } from '@/lib/voice/stage';
import { clearPassage, findPassage, markPassage, passageRect } from '@/lib/voice/passage';
import { Icon } from './icons';
import { EmailBody, latestMessage } from './EmailBody';
import { avatarColor, timeLabel, type CardModel } from './model';
import { LaneLines, type LaneApi } from './Lane';
import s from './v2.module.css';

/** "to you" / "to you + 23 others" for the latest message's recipients. */
export function recipientsLine(thread: EmailThread | undefined): string {
  const m = latestMessage(thread);
  const n = (m?.to?.length ?? 1) + (m?.cc?.length ?? 0);
  return n <= 1 ? 'to you' : `to you + ${n - 1} ${n - 1 === 1 ? 'other' : 'others'}`;
}

/** What tints the sender's name: the intro's "From Maya —" (chars before `until`), or a read's lead line. */
export type NameTint = { key: string; until: number } | { key: string; lead: true } | null;

function useNameTint(ref: React.RefObject<HTMLElement | null>, reveals: RevealStore, tint: NameTint): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !tint) return;
    const apply = (): void => {
      const r = reveals.get(tint.key);
      const on = r?.status === 'speaking' && ('lead' in tint ? true : r.chars > 0 && r.chars <= tint.until);
      if (on) el.setAttribute('data-on', '1');
      else el.removeAttribute('data-on');
    };
    apply();
    const off = reveals.subscribe(apply);
    return () => {
      off();
      el.removeAttribute('data-on');
    };
  }, [ref, reveals, tint]);
}

// ── the identity card ─────────────────────────────────────────────────────────

export interface IdentityCardProps {
  model: CardModel;
  thread: EmailThread | undefined;
  card: VoiceCard | null;
  reveals: RevealStore;
  tint: NameTint;
  /** The document under it was scrolled: one line (sticky, §12.3 D). */
  compact?: boolean;
}

/** Who · when · how many · to whom · the subject. No AI text (the category lives in the summary's label, §12.7.4). */
export const IdentityCard = memo(function IdentityCard({ model, thread, card, reveals, tint, compact }: IdentityCardProps) {
  const nameRef = useRef<HTMLSpanElement>(null);
  useNameTint(nameRef, reveals, tint);
  const [subjectOpen, setSubjectOpen] = useState(false);
  const flash = card?.flash;
  const [now, setNow] = useState(() => Date.now());
  const flashing = !!flash && now - flash.at < FLASH_MS;
  useEffect(() => {
    if (!flash) return;
    const left = FLASH_MS - (Date.now() - flash.at);
    if (left <= 0) return;
    const t = setTimeout(() => setNow(Date.now()), left + 20);
    return () => clearTimeout(t);
  }, [flash]);
  const meta = [model.time, `${model.count} ${model.count === 1 ? 'msg' : 'msgs'}`, card?.replied ? 'Replied' : ''].filter(Boolean).join(' · ');
  return (
    <header className={[s.idCard, compact ? s.idCompact : ''].join(' ')} data-testid="vf-identity" data-compact={compact ? '1' : '0'} data-doc-identity="1">
      <div className={s.idRow}>
        <div className={s.av} style={{ background: model.color }} aria-hidden="true">
          {model.initial}
        </div>
        <div className={s.idText}>
          <div className={s.idName} data-testid="vf-sender">
            {model.unread && <i className={s.unread} aria-label="Unread" />}
            <span ref={nameRef} className={s.ls} data-id-name="1">
              {model.sender}
            </span>
          </div>
          <div className={s.idMeta}>{recipientsLine(thread)}</div>
        </div>
        <div className={s.idWhen} data-testid="vf-meta">
          {meta}
        </div>
      </div>
      <h2 className={[s.subj, subjectOpen ? s.subjOpen : ''].join(' ')} tabIndex={-1} data-voice-heading="1" onClick={() => setSubjectOpen((o) => !o)} data-testid="vf-subject">
        {model.subject}
        {(model.starred && !flashing) || model.attachments ? (
          <span className={s.badges}>
            {model.starred && !flashing && <span aria-label="Starred">★</span>}
            {model.attachments > 0 && <span aria-label={`${model.attachments} attachments`}>📎 {model.attachments}</span>}
          </span>
        ) : null}
      </h2>
      {flashing && (
        <div className={s.inline} data-testid="vf-inline">
          {flash?.text}
        </div>
      )}
      {/* Where it is, plainly: "Move to inbox" is the action bar's primary (one emphasized control, §12.7.4). */}
      {!model.inInbox && (
        <div className={s.inline} data-testid="vf-inline">
          {card?.handled?.action === 'snooze' ? 'Snoozed' : card?.handled?.action === 'unsubscribe' ? 'Unsubscribed' : 'Archived'} · not in your inbox
        </div>
      )}
    </header>
  );
});

/** The draft's folded email (§12.3 F, §10.16): "Replying to Maya · subject · N msgs · Show email" in the identity card's place. */
export function ReplyingCard({ model, forward, open, onToggle }: { model: CardModel; forward: boolean; open: boolean; onToggle: () => void }) {
  return (
    <button className={s.replying} onClick={onToggle} data-testid="vf-replying" aria-expanded={open}>
      <span className={s.ravatar} style={{ background: model.color }} aria-hidden="true">
        {model.initial}
      </span>
      <span className={s.rtext}>
        <span className={s.ra}>
          {forward ? 'Forwarding' : 'Replying to'} {model.sender}
        </span>
        <span className={s.rb}>
          {model.subject} · {model.count} {model.count === 1 ? 'msg' : 'msgs'}
        </span>
      </span>
      <span className={s.rshow}>{open ? 'Hide email' : 'Show email'}</span>
    </button>
  );
}

// ── the summary ───────────────────────────────────────────────────────────────

export interface Affordances {
  /** "Read it · 2 min" / "Continue · 1:10 left"; null: nothing to read (images only). */
  readLabel: string | null;
  /** "3 images" when there is nothing to read. */
  quiet?: string;
  onShowEmail: () => void;
  onRead: () => void;
}

function AffordanceRow({ a }: { a: Affordances }) {
  return (
    <div className={s.affs} data-testid="vf-affordances">
      <button className={s.aff} onClick={a.onShowEmail} data-testid="vf-show-email">
        Show email
      </button>
      {a.readLabel ? (
        <button className={s.aff} onClick={a.onRead} data-testid="vf-read-it">
          <Icon name="play" small />
          {a.readLabel}
        </button>
      ) : a.quiet ? (
        <span className={s.affQuiet}>{a.quiet}</span>
      ) : null}
    </div>
  );
}

export interface SummaryBlockProps {
  summary: SummaryView;
  shape: Exclude<SummaryShape, 'chip' | 'side' | 'none'> | 'column';
  reveals: RevealStore;
  exact: boolean;
  affordances?: Affordances;
  /** A sentence tapped (verification, §12.7.1). */
  onSentence?: (index: number) => void;
  /** Desktop: a sentence hovered (its passage is marked); null when the pointer leaves. */
  onHover?: (index: number | null) => void;
  /** The sentence being heard changed (voice.summarySentence). */
  onHeard?: (index: number) => void;
  /** One line / two lines: a tap shows the whole summary again. */
  onExpand?: () => void;
}

/**
 * The AI summary as the only body text (§12.3 A): labelled, every sentence tinted while it is
 * heard and never ahead (activeRange on the intro's own ranges), untinted once heard (it stays
 * as the user's external memory). `two` keeps its ask (§12.7.5); `line` is one line (G).
 */
export function SummaryBlock({ summary, shape, reveals, exact, affordances, onSentence, onHover, onHeard, onExpand }: SummaryBlockProps) {
  const ref = useRef<HTMLDivElement>(null);
  const onHeardRef = useRef(onHeard);
  useLayoutEffect(() => {
    onHeardRef.current = onHeard;
  });
  const full = shape === 'full' || shape === 'column';
  useLayoutEffect(() => {
    const root = ref.current;
    const key = summary.key;
    const text = summary.spokenText;
    if (!root || !key || !text || !full) return;
    const spans = [...root.querySelectorAll<HTMLElement>('[data-ss]')];
    const sentences: Sentence[] = summary.sentences.map((x) => ({ start: x.span?.[0] ?? 0, end: x.span?.[1] ?? 0, text: x.text }));
    let last = -2;
    const apply = (): void => {
      const r = reveals.get(key);
      let lit: number[] = [];
      if (r?.status === 'speaking' && r.chars > summary.prefixEnd) {
        const range = activeRange(text, r, exact, sentences);
        if (range.active) lit = sentences.flatMap((x, i) => (x.start < (range.active as { end: number }).end && x.end > (range.active as { start: number }).start ? [i] : []));
      }
      spans.forEach((el, i) => (lit.includes(i) ? el.setAttribute('data-on', '1') : el.removeAttribute('data-on')));
      root.toggleAttribute('data-speaking', r?.status === 'speaking');
      // Heard: it stays as the user's external memory, muted (§12.1), never re-tinted.
      root.toggleAttribute('data-heard', r?.status === 'done' || r?.status === 'interrupted');
      const heard = lit.length ? lit[lit.length - 1] : -1;
      if (heard !== last) {
        last = heard;
        if (heard >= 0) onHeardRef.current?.(heard);
      }
    };
    apply();
    return reveals.subscribe(apply);
  }, [summary, reveals, exact, full]);
  const label = categoryLabel(summary.category);
  const scope = summary.scope === 'new' && summary.newCount ? `${summary.newCount} new` : null;
  const head = (
    <div className={s.sumLab}>
      <span className={s.mark} aria-hidden="true">
        <Icon name="wave" small />
      </span>
      AI summary
      {label && <span className={s.sumCat}> · {label}</span>}
      {scope && <span className={s.sumCat}> · {scope}</span>}
      <span className={s.sr}>:</span>
    </div>
  );
  if (!full) {
    const text = shape === 'two' ? summary.ask?.trim() || summary.sentences.map((x) => x.text).join(' ') : chipLine(summary);
    return (
      <div className={[s.sum, s.sumSmall].join(' ')} ref={ref} data-testid="vf-summary" data-shape={shape}>
        <button className={s.sumShort} onClick={onExpand} data-testid="vf-summary-expand" aria-label="Show the whole summary">
          {head}
          <span className={shape === 'two' ? s.sumTwo : s.sumOne}>{text}</span>
        </button>
        {affordances && <AffordanceRow a={affordances} />}
      </div>
    );
  }
  return (
    <div className={[s.sum, shape === 'column' ? s.sumColumn : ''].join(' ')} ref={ref} data-testid="vf-summary" data-shape={shape} onPointerLeave={onHover ? () => onHover(null) : undefined}>
      {head}
      <p className={s.sumText}>
        {summary.sentences.map((x, i) => (
          <span key={i}>
            {i > 0 ? ' ' : ''}
            <span
              className={[s.ls, s.ss, x.quote ? s.ssQuote : ''].join(' ')}
              data-ss={i}
              data-testid="vf-summary-sentence"
              data-quote={x.quote ? '1' : undefined}
              role={onSentence ? 'button' : undefined}
              tabIndex={onSentence ? 0 : undefined}
              title={x.quote ? 'Show where the email says this' : undefined}
              onClick={onSentence ? () => onSentence(i) : undefined}
              onKeyDown={onSentence ? (e) => (e.key === 'Enter' || e.key === ' ' ? (e.preventDefault(), onSentence(i)) : undefined) : undefined}
              onPointerEnter={onHover && x.quote ? () => onHover(i) : undefined}
            >
              {x.text}
            </span>
          </span>
        ))}
      </p>
      {affordances && <AffordanceRow a={affordances} />}
    </div>
  );
}

/** The summary contracted to one line at the top of the email document (phone, §12.3 C): it shows the ask. */
export function SummaryChip({ summary, onOpen }: { summary: SummaryView; onOpen: () => void }) {
  return (
    <button className={s.chipSum} onClick={onOpen} data-testid="vf-summary-chip">
      <span className={s.mark} aria-hidden="true">
        <Icon name="wave" small />
      </span>
      <span className={s.chipLab}>AI summary</span>
      <span className={s.chipTx}>{chipLine(summary)}</span>
      <Icon name="chevR" small />
    </button>
  );
}

// ── the conversation stage ────────────────────────────────────────────────────

export interface ConversationStageProps {
  summary: SummaryView | null;
  shape: SummaryShape;
  /** The lines said about the email in this visit (its summary line left out). */
  lines: LaneItem[];
  /** Talk about it from an earlier visit (§12.3 G): folded behind "Earlier ›". */
  earlier: LaneItem[];
  api: LaneApi;
  liveUserId: string | null;
  affordances: Affordances;
  /** A turn has been working > 1 s: the sweep where the next line will appear. */
  sweep: boolean;
  busy: boolean;
  onSentence: (index: number) => void;
  onHeard: (index: number) => void;
  onExpandSummary: () => void;
  children?: ReactNode;
}

/** The conversation as the stage (§12.2, A/E/G/H): content-sized under the identity card; newest at the bottom. */
export function ConversationStage({ summary, shape, lines, earlier, api, liveUserId, affordances, sweep, busy, onSentence, onHeard, onExpandSummary }: ConversationStageProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const follow = (el: HTMLElement): void => {
    const c = scrollRef.current;
    if (!c) return;
    const r = el.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    if (r.bottom > cr.bottom - 64) c.scrollTop += r.bottom - cr.bottom + 72;
  };
  const lineApi = { ...api, follow };
  // Newest nearest the mic once the conversation outgrows the stage (the summary scrolls away; it is one tap back).
  useLayoutEffect(() => {
    const c = scrollRef.current;
    if (!c) return;
    if (lines.length && (stick.current || c.scrollHeight - c.scrollTop - c.clientHeight < 80)) c.scrollTop = c.scrollHeight;
  }, [lines]);
  const onScroll = (): void => {
    const c = scrollRef.current;
    if (c) stick.current = c.scrollHeight - c.scrollTop - c.clientHeight < 24;
  };
  const visible = lines.filter((x) => x.kind !== 'receipt');
  const lastAi = [...visible].reverse().find((x) => x.kind === 'assistant')?.id;
  return (
    <div className={s.convScroll} ref={scrollRef} onScroll={onScroll} data-scroll="1" tabIndex={-1}>
      <div className={s.conv}>
        {summary && shape !== 'none' && shape !== 'chip' && shape !== 'side' ? (
          <SummaryBlock summary={summary} shape={shape} reveals={api.reveals} exact={api.exact} affordances={affordances} onSentence={onSentence} onHeard={onHeard} onExpand={onExpandSummary} />
        ) : (
          <AffordanceRow a={affordances} />
        )}
        {earlier.length > 0 && !showEarlier && (
          <button className={s.earlier} onClick={() => setShowEarlier(true)} data-testid="vf-conv-earlier">
            Earlier · {earlier.filter((x) => x.kind === 'user').length || earlier.length} {earlier.filter((x) => x.kind === 'user').length === 1 ? 'question' : 'lines'} ›
          </button>
        )}
        {(visible.length > 0 || (showEarlier && earlier.length > 0) || sweep) && (
          <div className={s.convLog} role="log" aria-live="polite" aria-busy={busy} data-testid="vf-lane-log" aria-label="Conversation" tabIndex={-1}>
            {showEarlier && (
              <div className={s.groupOld}>
                <LaneLines items={earlier} api={lineApi} liveUserId={null} lastAiId={null} />
              </div>
            )}
            <LaneLines items={visible} api={lineApi} liveUserId={liveUserId} lastAiId={lastAi ?? null} />
            {sweep && <div className={s.sweep} data-testid="vf-lane-sweep" aria-hidden="true" />}
          </div>
        )}
      </div>
    </div>
  );
}

// ── the email as a document ───────────────────────────────────────────────────

export interface EmailStageProps {
  model: CardModel;
  thread: EmailThread | undefined;
  /** The body: the sender's text (EmailBody), or the plan's sentences while its intro is read in place. */
  body: ReactNode;
  /** Phone: the summary as a chip at the top (it shows the ask); tap → back to the summary. */
  chip: SummaryView | null;
  onChip: () => void;
  /** "▶ Read · 2 min" in the document's header (§12.5); null: none. */
  readLabel: string | null;
  onRead: () => void;
  /** The passage to show and mark (§12.7.1), or null; `seq` re-runs it. */
  passage: { quote: string; messageId?: string; seq: number } | null;
  /** The passage hovered on desktop (marked, not scrolled). */
  hover: { quote: string; messageId?: string } | null;
  onScrolled: (scrolled: boolean) => void;
  /** Phone: the room the overlay lane takes at the bottom (the passage stays above it). */
  coverPx: number;
}

/** The email document (§12.3 B/C): chip · header (Read) · the thread as Gmail shows it — earlier messages as rows, the latest open. */
export function EmailStage({ model, thread, body, chip, onChip, readLabel, onRead, passage, hover, onScrolled, coverPx }: EmailStageProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<HTMLElement>(null);
  const earlier = model.earlier;
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [allRows, setAllRows] = useState(false);
  const passageSeq = passage?.seq ?? 0;
  const inEarlier = !!passage?.messageId && earlier.some((m) => m.id === passage.messageId);
  useEffect(() => {
    if (!inEarlier || !passage?.messageId) return;
    const id = passage.messageId;
    setAllRows(true);
    setOpen((o) => (o.has(id) ? o : new Set([...o, id])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inEarlier, passageSeq]);
  // Show the passage: scroll it to ~30 % of the view (above the lane) and mark it. The email as designed is
  // a frame that loads (and sizes itself) after this renders: look again until it is found, ~2.5 s at most.
  useLayoutEffect(() => {
    const root = docRef.current;
    const c = scrollRef.current;
    if (!root || !c || !passage) return;
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const show = (last: boolean): boolean => {
      if (cancelled) return true;
      const range = findPassage(root, passage.quote);
      if (!range) {
        if (last) markPassage(root, null);
        return false;
      }
      markPassage(root, range);
      const r = passageRect(range);
      const cr = c.getBoundingClientRect();
      const room = cr.height - coverPx;
      c.scrollTop += r.top - cr.top - Math.max(24, room * 0.3);
      return true;
    };
    if (!show(false)) [150, 400, 800, 1400, 2500].forEach((ms, i, all) => timers.push(setTimeout(() => {
      if (!cancelled && show(i === all.length - 1)) cancelled = true;
    }, ms)));
    return () => {
      cancelled = true;
      timers.forEach(clearTimeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [passageSeq, open]);
  // Desktop hover marks a sentence's passage (no scroll); leaving it brings back the passage asked for, if any.
  useEffect(() => {
    const root = docRef.current;
    if (!root) return;
    const quote = hover?.quote ?? passage?.quote;
    if (quote) markPassage(root, findPassage(root, quote));
    else clearPassage(root);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hover, passageSeq]);
  useEffect(() => () => clearPassage(docRef.current), []);
  const n = earlier.length;
  const toggle = (id: string): void =>
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // Gmail's order: oldest first, the latest last and open. Many earlier messages fold to first · "N more" · last.
  const folded = n > 3 && !allRows;
  const rows: Array<EmailMessage | 'more'> = folded ? [earlier[0], 'more', earlier[n - 1]] : earlier;
  return (
    <div className={s.docScroll} ref={scrollRef} data-scroll="1" tabIndex={-1} role="region" aria-label="The email" onScroll={(e) => onScrolled((e.currentTarget as HTMLDivElement).scrollTop > 24)}>
      {chip && <SummaryChip summary={chip} onOpen={onChip} />}
      {readLabel && (
        <div className={s.docHead}>
          <span />
          <button className={s.readBtn} onClick={onRead} data-testid="vf-read">
            <Icon name="play" small />
            {readLabel}
          </button>
        </div>
      )}
      <article className={s.doc} data-voice-document="email" data-testid="vf-document" data-thread-id={model.threadId} ref={docRef}>
        {n > 0 && (
          <div className={s.thread} data-testid="vf-thread">
            {rows.map((m) =>
              m === 'more' ? (
                <button key="more" className={s.moreRow} onClick={() => setAllRows(true)} data-testid="vf-earlier" aria-expanded={false}>
                  <span className={s.moreCount}>{n - 2}</span> more {n - 2 === 1 ? 'message' : 'messages'}
                </button>
              ) : (
                <MessageRow key={m.id} message={m} thread={thread} open={open.has(m.id)} onToggle={() => toggle(m.id)} />
              ),
            )}
            <div className={s.msgHead} data-testid="vf-latest-head">
              <div className={s.msgAv} style={{ background: model.color }} aria-hidden="true">
                {model.initial}
              </div>
              <span className={s.msgName}>{latestMessage(thread)?.from?.name || latestMessage(thread)?.from?.email || model.sender}</span>
              <span className={s.msgDate}>{timeLabel(Date.parse(latestMessage(thread)?.date ?? ''))}</span>
            </div>
          </div>
        )}
        <div className={s.dbody} data-doc-body="1">
          {body}
        </div>
      </article>
    </div>
  );
}

/** One earlier message as Gmail shows it: a row (who · when · its first words); tapped, the message as designed. */
function MessageRow({ message: m, thread, open, onToggle }: { message: EmailMessage; thread: EmailThread | undefined; open: boolean; onToggle: () => void }) {
  const name = m.from?.name || m.from?.email || 'Unknown';
  return (
    <div className={[s.msgRow, open ? s.msgRowOpen : ''].join(' ')} data-message-id={m.id} data-testid="vf-earlier-row" data-open={open ? '1' : '0'}>
      <button className={s.msgRowBtn} onClick={onToggle} aria-expanded={open} data-testid="vf-earlier-toggle">
        <div className={s.msgAv} style={{ background: avatarColor(m.from?.email || name) }} aria-hidden="true">
          {name.trim().charAt(0).toUpperCase()}
        </div>
        <span className={s.msgName}>{name}</span>
        <span className={s.msgDate}>{timeLabel(Date.parse(m.date))}</span>
        {!open && <span className={s.msgSnip}>{m.snippet}</span>}
      </button>
      {open && (
        <div className={s.msgBody}>
          <EmailBody thread={thread} message={m} mode="full" />
        </div>
      )}
    </div>
  );
}
