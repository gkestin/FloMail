'use client';

/**
 * The conversation lane (docs/VOICE-UX-V2.md §4, §10, §11): your words, the AI's lines and
 * one-line notes in time order, newest nearest the mic; the outcome row fixed at its bottom
 * edge. Every line has one visible author ("You" / "AI …"). Whatever is being spoken carries
 * the one tint (P4): a subscription to the reveal store toggles attributes on sentence spans
 * (activeRange) — never React state per tick.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import type { AgentViewState, TranscriptItem, VoiceOffer } from '@/lib/agent/view-model';
import { collapsedLine, laneGroups, type LaneItem, type LaneItemOf, type LaneRef, type MailChip, type PinnedRow } from '@/lib/agent/lane';
import type { RevealStore } from '@/lib/voice/store';
import { activeRange, splitSentences } from '@/lib/voice/active-range';
import { Icon, type IconName } from './icons';
import { SourcesRow } from './Tools';
import { avatarColor, initialOf } from './model';
import { reminderShort } from './Chrome';
import s from './v2.module.css';

// ── one spoken text ───────────────────────────────────────────────────────────

/**
 * A line's words, revealed and tinted from the audio clock (activeRange): sentences not
 * heard yet are hidden; the one being heard is tinted (the whole turn on estimated voices);
 * a line cut by a barge-in ends with "—"; a line never heard is shown whole, muted. Marks
 * its line (`[data-lane-item]`) with data-pending / data-speaking / data-unspoken.
 */
export function SpokenText({ text, speechKey, reveals, exact, onActive, showPending }: { text: string; speechKey?: string; reveals: RevealStore; exact: boolean; onActive?: (el: HTMLElement) => void; /** Not heard yet: shown whole, untinted (the collapsed line keeps something to show). */ showPending?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const sentences = useMemo(() => splitSentences(text), [text]);
  const onActiveRef = useRef(onActive);
  onActiveRef.current = onActive;
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const line = root.closest<HTMLElement>('[data-lane-item]');
    const spans = [...root.querySelectorAll<HTMLElement>('[data-i]')];
    const cutEl = root.querySelector<HTMLElement>('[data-cut]');
    const dash = root.querySelector<HTMLElement>('[data-dash]');
    let lastOn = -2;
    const apply = (): void => {
      const reveal = speechKey ? reveals.get(speechKey) : undefined;
      const r = activeRange(text, reveal, exact, sentences);
      let on = -1;
      spans.forEach((el, i) => {
        const sn = sentences[i];
        const visible = r.pending && showPending ? true : r.cut ? sn.end <= r.shown : sn.start < r.shown;
        el.hidden = !visible;
        const lit = !!r.active && visible && sn.start < r.active.end && sn.end > r.active.start;
        if (lit) {
          el.setAttribute('data-on', '1');
          on = i;
        } else el.removeAttribute('data-on');
      });
      if (cutEl && dash) {
        const partial = r.cut ? sentences.find((sn) => sn.start < r.shown && sn.end > r.shown) : undefined;
        cutEl.textContent = partial ? text.slice(partial.start, r.shown).trimEnd() : '';
        cutEl.hidden = !partial;
        dash.hidden = !r.cut;
      }
      if (line) {
        line.toggleAttribute('data-pending', r.pending);
        line.toggleAttribute('data-unspoken', r.unspoken);
        line.toggleAttribute('data-speaking', reveal?.status === 'speaking' && !r.pending);
      }
      if (on !== lastOn) {
        lastOn = on;
        if (on >= 0 && spans[on]) onActiveRef.current?.(spans[on]);
      }
    };
    apply();
    const off = reveals.subscribe(apply);
    // The line element may outlive these words (React reuses it — e.g. a summary line that becomes the
    // summary block once its summary is known): the state marks set on it go with them.
    return () => {
      off();
      line?.removeAttribute('data-pending');
      line?.removeAttribute('data-unspoken');
      line?.removeAttribute('data-speaking');
    };
  }, [text, sentences, speechKey, reveals, exact, showPending]);
  return (
    <span ref={ref}>
      {sentences.map((sn, i) => (
        <span key={i}>
          {i > 0 ? ' ' : ''}
          <span className={s.ls} data-i={i}>
            {sn.text}
          </span>
        </span>
      ))}
      <span className={s.ls} data-cut="1" hidden />
      <span data-dash="1" hidden>
        {' '}—
      </span>
    </span>
  );
}

/** Tints a receipt line while its own words (an ack, a failure sentence) are heard. */
function AckTint({ ackKey, reveals, children }: { ackKey?: string; reveals: RevealStore; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !ackKey) return;
    const line = el.closest<HTMLElement>('[data-lane-item]');
    const apply = (): void => {
      const speaking = reveals.get(ackKey)?.status === 'speaking';
      if (speaking) el.setAttribute('data-on', '1');
      else el.removeAttribute('data-on');
      line?.toggleAttribute('data-speaking', speaking);
    };
    apply();
    const off = reveals.subscribe(apply);
    // Untinted when the outcome row takes the ack over (one tinted place), or when the line goes.
    return () => {
      off();
      el.removeAttribute('data-on');
      line?.removeAttribute('data-speaking');
    };
  }, [ackKey, reveals]);
  return (
    <span ref={ref} className={s.ls}>
      {children}
    </span>
  );
}

// ── lines ─────────────────────────────────────────────────────────────────────

export interface LaneApi {
  reveals: RevealStore;
  exact: boolean;
  /** Text of a transcript item (caption key / user item id). */
  item: (id: string) => TranscriptItem | undefined;
  /** "Maya Chen" + subject of an email (dividers). */
  email: (threadId: string) => { name: string; subject: string; color: string } | null;
  results: AgentViewState['voice']['results'];
  web: AgentViewState['voice']['web'];
  pages: AgentViewState['voice']['pages'];
  onRef: (ref: LaneRef) => void;
  onMail: (chip: MailChip) => void;
  onLevel: (fn: (level: number) => void) => () => void;
  /** Keeps a sentence being heard in view (the lane follows the voice). */
  follow?: (el: HTMLElement) => void;
  /**
   * The displayed email's summary in the desktop side column (VOICE-UX-V2 §12.6): rendered as the
   * summary block (its label with the category, tappable sentences); null → a plain AI line.
   */
  summaryBlock?: (item: LaneItemOf<'assistant'>) => ReactNode | null;
  /** An answer's evidence tapped (C0.2): show the email at that passage (it may be another email). */
  onEvidence?: (evidence: NonNullable<LaneItemOf<'assistant'>['evidence']>[number]) => void;
  /** The ack the outcome row tints ("Archived"): its receipt line in the lane stays untinted (one tinted place, P4). */
  pinAckKey?: string;
}

function Bars({ onLevel }: { onLevel: LaneApi['onLevel'] }) {
  const refs = useRef<Array<HTMLElement | null>>([]);
  useEffect(
    () =>
      onLevel((level) => {
        const shape = [0.55, 1, 0.75, 0.4];
        const v = Math.min(1, Math.sqrt(Math.max(0, level)) * 3.2);
        refs.current.forEach((el, i) => {
          if (el) el.style.height = `${Math.round(3 + 9 * v * shape[i])}px`;
        });
      }),
    [onLevel],
  );
  return (
    <span className={s.bars} aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <i key={i} ref={(el) => void (refs.current[i] = el)} />
      ))}
    </span>
  );
}

const Mark = () => (
  <span className={s.mark} aria-hidden="true">
    <Icon name="wave" small />
  </span>
);

function Divider({ item, api }: { item: LaneItemOf<'divider'>; api: LaneApi }) {
  const t = item.target;
  let label = 'Inbox';
  let av: ReactNode = null;
  if (t.kind === 'email') {
    const e = api.email(t.threadId);
    label = e ? `${e.name} · ${e.subject}` : 'Email';
    if (e)
      av = (
        <span className={s.dav} style={{ background: e.color }} aria-hidden="true">
          {initialOf(e.name)}
        </span>
      );
  } else if (t.kind === 'search') {
    const r = api.results[t.resultsId];
    label = r ? (r.kind === 'catch_up' ? `What’s new · ${r.filterLine}` : `Search · ${r.filterLine}`) : 'Search';
  } else if (t.kind === 'web') label = `Web · ${api.web[t.webId]?.query ?? 'search'}`;
  else if (t.kind === 'page') label = api.pages[t.ref]?.host ?? 'Web page';
  return (
    <div className={s.divider} data-testid="vf-lane-divider" data-subject={item.subject}>
      {av}
      <span className={s.divT}>{item.back ? `Back to ${label}` : label}</span>
    </div>
  );
}

const UserLine = memo(function UserLine({ item, api, live }: { item: LaneItemOf<'user'>; api: LaneApi; live: boolean }) {
  const t = api.item(item.itemId);
  const text = t && t.kind === 'user' ? t.text : '';
  const interim = !!(t && t.kind === 'user' && t.interim);
  const words = text.trim().split(/\s+/);
  const tail = interim ? words.pop() ?? '' : '';
  return (
    <div className={s.you} data-lane-item="user" data-testid="vf-lane-user" data-live={live && interim ? '1' : '0'}>
      <div className={s.lab}>
        You<span className={s.sr}>:</span>
        {live && interim && <Bars onLevel={api.onLevel} />}
      </div>
      <div className={s.tx}>
        {interim ? (
          <>
            {words.length ? `${words.join(' ')} ` : ''}
            <span className={s.interim}>{tail}</span>
          </>
        ) : (
          text
        )}
      </div>
    </div>
  );
});

function AiLine({ item, api, old }: { item: LaneItemOf<'assistant'>; api: LaneApi; old: boolean }) {
  const block = item.role === 'summary' ? api.summaryBlock?.(item) : null;
  if (block)
    return (
      <div key="block" className={s.ai} data-lane-item="ai" data-testid="vf-lane-ai" data-role="summary" data-key={item.key}>
        {block}
      </div>
    );
  const t = api.item(item.key);
  const text = t && (t.kind === 'assistant' || t.kind === 'summary') ? t.text : '';
  const streaming = !!(t && t.kind === 'assistant' && t.streaming);
  return (
    <div className={[s.ai, old ? s.old : '', item.role === 'status' ? s.status : ''].join(' ')} data-lane-item="ai" data-testid="vf-lane-ai" data-role={item.role} data-key={item.key} aria-busy={streaming || undefined}>
      <div className={s.lab}>
        <Mark />
        {item.label}
        <span className={s.sr}>:</span>
      </div>
      <div className={s.tx}>
        <SpokenText text={text} speechKey={item.key} reveals={api.reveals} exact={api.exact} onActive={api.follow} />
      </div>
      {item.webId && <SourcesRow webId={item.webId} />}
      {item.evidence?.length && api.onEvidence ? (
        <div className={s.chips}>
          <button className={s.chip} onClick={() => item.evidence && api.onEvidence?.(item.evidence[0])} data-testid="vf-evidence">
            Where it says this
            <Icon name="chevR" small />
          </button>
        </div>
      ) : null}
    </div>
  );
}

function NoteLine({ item, api }: { item: LaneItemOf<'note'>; api: LaneApi }) {
  const body = (
    <>
      <Mark />
      <span className={s.noteT}>{item.text}</span>
    </>
  );
  return item.ref ? (
    <button className={[s.note, item.tone === 'error' ? s.noteErr : ''].join(' ')} data-lane-item="note" data-testid="vf-lane-note" onClick={() => item.ref && api.onRef(item.ref)}>
      {body}
    </button>
  ) : (
    <div className={[s.note, item.tone === 'error' ? s.noteErr : ''].join(' ')} data-lane-item="note" data-testid="vf-lane-note">
      {body}
    </div>
  );
}

const TONE_ICON: Record<LaneItemOf<'receipt'>['tone'], IconName> = { done: 'check', undone: 'undo', pending: 'clock', sent: 'send', failure: 'warn', saved: 'sliders' };

function ReceiptLine({ item, api }: { item: LaneItemOf<'receipt'>; api: LaneApi }) {
  return (
    <div className={[s.rec, item.tone === 'failure' ? s.recErr : ''].join(' ')} data-lane-item="receipt" data-testid="vf-lane-receipt" data-tone={item.tone}>
      <Icon name={TONE_ICON[item.tone]} small />
      <AckTint ackKey={item.ackKey && item.ackKey === api.pinAckKey ? undefined : item.ackKey} reveals={api.reveals}>
        {item.text}
      </AckTint>
    </div>
  );
}

function SourcesLine({ item, api }: { item: LaneItemOf<'sources'>; api: LaneApi }) {
  if (item.webId) return <SourcesRow webId={item.webId} />;
  if (!item.mail?.length) return null;
  return (
    <div className={s.chips} data-testid="vf-lane-sources">
      {item.mail.map((m) => (
        <button key={`${m.threadId}-${m.ref ?? ''}`} className={s.chip} onClick={() => api.onMail(m)} data-testid="vf-lane-chip" data-thread-id={m.threadId}>
          {m.label}
          <Icon name="chevR" small />
        </button>
      ))}
    </div>
  );
}

function Line({ item, api, old, liveUserId }: { item: LaneItem; api: LaneApi; old: boolean; liveUserId: string | null }) {
  switch (item.kind) {
    case 'divider':
      return <Divider item={item} api={api} />;
    case 'user':
      return <UserLine item={item} api={api} live={item.itemId === liveUserId} />;
    case 'assistant':
      return <AiLine item={item} api={api} old={old} />;
    case 'note':
      return <NoteLine item={item} api={api} />;
    case 'receipt':
      return <ReceiptLine item={item} api={api} />;
    default:
      return <SourcesLine item={item} api={api} />;
  }
}

/** Lines in time order (dividers of side questions included): the stage's conversation and the lane's groups. */
export function LaneLines({ items, api, liveUserId, lastAiId, old = false }: { items: LaneItem[]; api: LaneApi; liveUserId: string | null; lastAiId: string | null; old?: boolean }) {
  return (
    <>
      {items.map((x) => (
        <Line key={x.id} item={x} api={api} old={old || (x.kind === 'assistant' && x.id !== lastAiId)} liveUserId={liveUserId} />
      ))}
    </>
  );
}

// ── the outcome row ───────────────────────────────────────────────────────────

export interface OutcomeHandlers {
  onUndo: (undoId: string | undefined) => void;
  onUndoSend: () => void;
  onUndoPending: (id: string) => void;
  onAcceptOffer: (offer: VoiceOffer) => void;
  onRetry: (failureId: string) => void;
  onDismiss: (failureId: string) => void;
  onEditPreference: () => void;
  nameFor: (address: string) => string;
}

function PinRow({ row, h, ackKey, reveals }: { row: PinnedRow; h: OutcomeHandlers; ackKey?: string; reveals?: RevealStore }) {
  if (row.type === 'failure') {
    const f = row.failure;
    return (
      <div className={[s.pin, s.pinErr].join(' ')} data-testid="vf-pin" data-kind="failure" role="alert">
        <Icon name="warn" small />
        <span className={s.pinWhat}>{f.what}</span>
        <span className={s.pinWho}>{f.who ? `· ${f.who}` : ''}</span>
        {f.retry && (
          <button className={s.pinAct} onClick={() => h.onRetry(f.id)} data-testid="vf-retry">
            Retry
          </button>
        )}
        <button className={s.pinX} onClick={() => h.onDismiss(f.id)} aria-label="Dismiss">
          <Icon name="x" small />
        </button>
      </div>
    );
  }
  if (row.type === 'pending') {
    const p = row.pending;
    const offer = row.offer && p.alsoArchive ? row.offer : null;
    const more = row.count > 1;
    return (
      <div className={s.pin} data-testid="vf-pin" data-kind="pending" data-id={p.id} data-count={row.count}>
        {!offer && <Icon name="clock" small />}
        <span className={s.pinWhat}>{p.label.replace(/\s+from\s+.+$/i, '')}</span>
        <span className={s.pinWho}>{more ? `· ${row.count}` : /\sfrom\s/i.test(p.label) ? `· ${offer ? '' : 'from '}${p.label.replace(/^.*?\sfrom\s+/i, '')}` : ''}</span>
        {offer && (
          <button className={[s.pinAct, s.pinQuiet].join(' ')} onClick={() => h.onAcceptOffer(offer)} data-testid="vf-pending-offer">
            Also archive {p.alsoArchive}
          </button>
        )}
        <button className={s.pinAct} onClick={() => h.onUndoPending(p.id)} data-testid="vf-undo-pending">
          {more ? 'Undo last' : 'Undo'}
        </button>
      </div>
    );
  }
  if (row.type === 'sending') {
    const to = row.pending.to.map(h.nameFor).join(', ');
    const reminder = row.pending.followUp ? reminderShort(row.pending.followUp.label) : '';
    return (
      <div className={s.pin} data-testid="vf-pin" data-kind="sending" data-reminder={reminder ? '1' : '0'}>
        <Icon name="clock" small />
        <span className={s.pinWhat}>Sending</span>
        <span className={s.pinWho}>
          · to {to}
          {reminder ? ` · ${reminder}` : ''}
        </span>
        <button className={s.pinAct} onClick={h.onUndoSend} data-testid="vf-undo-send">
          Undo
        </button>
      </div>
    );
  }
  const r = row.receipt;
  const icon: IconName = r.kind === 'preference' ? (/\bVIP\b/.test(r.who ?? '') ? 'star' : 'sliders') : r.kind === 'sent' ? 'send' : r.kind === 'undone' ? 'undo' : r.action === 'label' ? 'tag' : r.action === 'follow_up' ? 'clock' : 'check';
  const canUndo = r.kind !== 'preference' && !!r.undo && r.undo.expiresAt > Date.now();
  const merged = row.count > 1;
  return (
    <div className={[s.pin, row.dim ? s.pinDim : ''].join(' ')} data-testid="vf-pin" data-kind={r.kind} data-dim={row.dim ? '1' : '0'} data-count={row.count}>
      <Icon name={icon} small />
      <span className={s.pinWhat}>
        {reveals && ackKey ? (
          <AckTint ackKey={ackKey} reveals={reveals}>
            {merged ? `${r.what.split(' ')[0]} ${row.count}` : r.what}
          </AckTint>
        ) : merged ? (
          `${r.what.split(' ')[0]} ${row.count}`
        ) : (
          r.what
        )}
      </span>
      <span className={s.pinWho}>{!merged && r.who ? `· ${r.who}` : ''}</span>
      {r.kind === 'preference' ? (
        <button className={s.pinAct} onClick={h.onEditPreference} data-testid="vf-undo">
          Edit
        </button>
      ) : canUndo ? (
        <button className={s.pinAct} onClick={() => h.onUndo(r.undo?.id)} data-testid="vf-undo">
          {merged ? 'Undo last' : 'Undo'}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The outcome row (§10.6, §11.1): fixed directly above the action bar — one or two rows (failure +
 * pending at most), each with one onset; nothing moves when one comes or goes. `ackKey`: the words
 * of the receipt's action (a Full-mode "Archived."), tinted on the row while heard (§10.11).
 */
export function OutcomeRows({ rows, h, ackKey, reveals }: { rows: PinnedRow[]; h: OutcomeHandlers; ackKey?: string; reveals?: RevealStore }) {
  const reduced = useReducedMotion();
  if (!rows.length) return null;
  return (
    <div className={s.pins} aria-live="polite" data-testid="vf-outcome-rows">
      {rows.map((row) => {
        const key = row.type === 'failure' ? row.failure.id : row.type === 'pending' ? `p-${row.pending.id}` : row.type === 'sending' ? `s-${row.pending.draftId}` : `r-${row.receipt.id}`;
        return (
          <motion.div key={key} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: reduced ? 0.15 : 0.18 }}>
            <PinRow row={row} h={h} ackKey={row.type === 'receipt' ? ackKey : undefined} reveals={reveals} />
          </motion.div>
        );
      })}
    </div>
  );
}

// ── the lane ──────────────────────────────────────────────────────────────────

export interface LaneProps {
  lane: LaneItem[];
  api: LaneApi;
  liveUserId: string | null;
  desktop: boolean;
  /** Phone: expanded (content-sized, ≤ 50 % of the card) or one 48 px line. Desktop: always open. */
  expanded: boolean;
  onExpand: (open: boolean) => void;
  /** Someone is talking (the lane is the bright surface): its live border. */
  live: boolean;
  /** A turn has been working > 1 s: the sweep where the next line will appear. */
  sweep: boolean;
  /** The reader is reading: the collapsed line shows the last AI line (§10.9). */
  reading: boolean;
  /** A line is streaming (aria-busy: only finished lines are announced, §10.17). */
  busy: boolean;
  /** Desktop: the email on screen's summary when no line of the lane holds it (not spoken this visit) — after the last group. */
  tail?: ReactNode;
}

/** The lane: groups by subject (older ones fold behind "Earlier ›" on a phone, muted on desktop), the sweep, the outcome row. */
export function Lane({ lane, api, liveUserId, desktop, expanded, onExpand, live, sweep, reading, busy, tail }: LaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showEarlier, setShowEarlier] = useState(false);
  const groups = useMemo(() => laneGroups(lane), [lane]);
  const open = desktop || expanded;
  const shownGroups = open && !desktop && !showEarlier ? groups.slice(-1) : groups;
  const earlier = !desktop && !showEarlier ? groups.length - shownGroups.length : 0;
  const lastAi = useMemo(() => [...lane].reverse().find((x) => x.kind === 'assistant')?.id, [lane]);
  useEffect(() => {
    if (!expanded) setShowEarlier(false);
  }, [expanded]);

  const follow = useCallback((el: HTMLElement) => {
    const c = scrollRef.current;
    if (!c) return;
    const r = el.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    if (r.bottom > cr.bottom - 4) c.scrollTop += r.bottom - cr.bottom + 12;
    else if (r.top < cr.top + 4) c.scrollTop -= cr.top - r.top + 12;
  }, []);
  const lineApi = useMemo(() => ({ ...api, follow }), [api, follow]);
  // Newest nearest the mic: stay at the bottom as lines arrive, unless the user scrolled up.
  useLayoutEffect(() => {
    const c = scrollRef.current;
    if (c && stick.current) c.scrollTop = c.scrollHeight;
  });
  const onScroll = (): void => {
    const c = scrollRef.current;
    if (c) stick.current = c.scrollHeight - c.scrollTop - c.clientHeight < 24;
  };

  const one = collapsedLine(lane, reading);
  const collapsed = !open ? (
    <button className={s.one} onClick={() => onExpand(true)} data-testid="vf-lane-line" aria-expanded={false} aria-label="Show the conversation">
      {one ? (
        <span className={s.oneIn} data-lane-item="one">
          <Mark />
          <span className={s.oneLab}>{one.kind === 'assistant' ? one.label : one.kind === 'note' ? '' : ''}</span>
          <span className={s.oneTx}>
            {one.kind === 'assistant' ? (
              <SpokenText text={lineText(api, one)} speechKey={one.key} reveals={api.reveals} exact={api.exact} showPending />
            ) : (
              one.text
            )}
          </span>
        </span>
      ) : (
        <span className={s.oneIn}>
          <Mark />
          <span className={s.oneTx}>Talk anytime</span>
        </span>
      )}
      <Icon name="chevU" small className={s.oneChev} />
    </button>
  ) : null;

  return (
    <section
      className={[s.lane, open ? s.laneOpen : s.laneClosed, live ? s.laneLive : '', desktop ? s.laneDesk : ''].join(' ')}
      data-testid="vf-lane"
      data-state={open ? 'expanded' : 'collapsed'}
      data-live={live ? '1' : '0'}
      aria-label="Conversation"
    >
      {open && (
        <div className={s.laneScroll} ref={scrollRef} onScroll={onScroll} role="log" aria-live="polite" aria-busy={busy} data-testid="vf-lane-log" tabIndex={-1}>
          <div className={s.laneFill} />
          {!desktop && (
            <button className={s.laneHide} onClick={() => onExpand(false)} aria-label="Hide the conversation" data-testid="vf-lane-hide">
              <Icon name="chevD" small />
            </button>
          )}
          {earlier > 0 && (
            <button className={s.earlier} onClick={() => setShowEarlier(true)} data-testid="vf-lane-earlier">
              Earlier ({earlier}) ›
            </button>
          )}
          {shownGroups.map((g, gi) => {
            const older = gi < shownGroups.length - 1;
            return (
              <div key={g.divider?.id ?? `g${gi}`} className={[s.group, older ? s.groupOld : ''].join(' ')} data-testid="vf-lane-group">
                {g.divider && <Divider item={g.divider} api={lineApi} />}
                {g.items.map((x) => (
                  <Line key={x.id} item={x} api={lineApi} old={older || (x.kind === 'assistant' && x.id !== lastAi)} liveUserId={liveUserId} />
                ))}
              </div>
            );
          })}
          {tail}
          {sweep && <div className={s.sweep} data-testid="vf-lane-sweep" aria-hidden="true" />}
        </div>
      )}
      {collapsed}
    </section>
  );
}

function lineText(api: LaneApi, x: LaneItemOf<'assistant'>): string {
  const t = api.item(x.key);
  return t && (t.kind === 'assistant' || t.kind === 'summary') ? t.text : '';
}

/** A note's subject color for its avatar (dividers). */
export function emailIdentity(name: string, email: string | undefined, subject: string): { name: string; subject: string; color: string } {
  return { name, subject, color: avatarColor(email ?? name) };
}
