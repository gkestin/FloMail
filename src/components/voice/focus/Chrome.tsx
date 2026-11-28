'use client';

/**
 * The periphery of the voice screen (docs/VOICE-UX.md §3, §5): top strip (T3),
 * outcome slot (T2), action bar with fixed slots and at most one emphasized
 * button, the desktop rail and the Done list. Still, except for one onset.
 */
import { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import type { AttentionMode } from '@/lib/agent/types';
import type { OutcomeView, TranscriptItem, VoiceDoneEntry, VoiceTrace } from '@/lib/agent/view-model';
import { SNOOZE_OPTIONS, type SnoozeOptionId } from '@/lib/snooze-options';
import { Icon } from './icons';
import { ACTION_LABEL, ACTION_PROGRESS, type ActionId, type ActionSet } from './model';
import { SLOW_MS } from './Dock';
import s from './focus.module.css';

// ── top strip ────────────────────────────────────────────────────────────────

export interface TopStripProps {
  /** "7 to go"; null: the inbox ("27 in inbox"). */
  toGo: number | null;
  /** Instead of "N to go": "3 results", "2 of 3 results", "web page" (VOICE-TOOLS §3.5, §14.5) — with the same ‹ ›. */
  position?: string | null;
  inboxLabel?: string;
  attention: AttentionMode;
  doneCount: number;
  desktop: boolean;
  canPrevious: boolean;
  canSkip: boolean;
  onPrevious: () => void;
  onSkip: () => void;
  onToggleAttention: () => void;
  onDone: () => void;
  onEnd: () => void;
}

export function TopStrip(p: TopStripProps) {
  return (
    <div className={s.top}>
      {p.position ? (
        <div className={s.step}>
          <button className={s.iconBtn} onClick={p.onPrevious} disabled={!p.canPrevious} aria-label="Back" data-testid="vf-prev">
            <Icon name="chevL" />
          </button>
          <span data-testid="vf-position">{p.position}</span>
          <button className={s.iconBtn} onClick={p.onSkip} disabled={!p.canSkip} aria-label="Next" data-testid="vf-skip">
            <Icon name="chevR" />
          </button>
        </div>
      ) : p.toGo === null ? (
        <div className={s.step}>
          <span style={{ paddingLeft: 12, textAlign: 'left' }}>{p.inboxLabel ?? 'Inbox'}</span>
        </div>
      ) : (
        <div className={s.step}>
          <button className={s.iconBtn} onClick={p.onPrevious} disabled={!p.canPrevious} aria-label="Previous email" data-testid="vf-prev">
            <Icon name="chevL" />
          </button>
          <span data-testid="vf-togo">{p.toGo} to go</span>
          <button className={s.iconBtn} onClick={p.onSkip} disabled={!p.canSkip} aria-label="Skip to the next email" data-testid="vf-skip">
            <Icon name="chevR" />
          </button>
        </div>
      )}
      <div className={s.topr}>
        <button className={s.tog} onClick={p.onToggleAttention} aria-label={p.attention === 'screen' ? 'Brief: I am looking. Switch to Full' : 'Full: listening only. Switch to Brief'} data-testid="vf-attention" data-mode={p.attention}>
          <Icon name={p.attention === 'screen' ? 'eye' : 'head'} small />
          {p.attention === 'screen' ? 'Brief' : 'Full'}
        </button>
        {!p.desktop && (
          <button className={s.donec} onClick={p.onDone} aria-label={`${p.doneCount} done — open the Done list`} data-testid="vf-done">
            <Icon name="check" small />
            {p.doneCount}
          </button>
        )}
        <button className={s.iconBtn} onClick={p.onEnd} aria-label="End voice mode" data-testid="vf-end">
          <Icon name="x" />
        </button>
      </div>
    </div>
  );
}

// ── outcome slot ─────────────────────────────────────────────────────────────

export interface OutcomeSlotProps {
  outcome: OutcomeView | null;
  onUndo: (undoId: string | undefined) => void;
  onUndoSend: () => void;
  /** A pending item's Undo (card_action undo with its id) and the offer it carries ("Also archive 2"). */
  onUndoPending?: (id: string) => void;
  onAcceptOffer?: (offer: NonNullable<Extract<OutcomeView, { type: 'pending' }>['offer']>) => void;
  onRetry: () => void;
  onDismiss: (id: string) => void;
  onEditPreference: () => void;
  nameFor: (address: string) => string;
}

/** "Reminder Monday 11 AM if no reply" → "reminder Mon". */
export function reminderShort(label: string): string {
  const day = /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*/i.exec(label)?.[1];
  if (day) return `reminder ${day}`;
  const m = /\b(today|tomorrow|tonight)\b/i.exec(label);
  return m ? `reminder ${m[1].toLowerCase()}` : 'reminder';
}

/** One 44 px row by priority, in a constant 52 px inset (nothing moves when it comes or goes). One onset, then still. */
export function OutcomeSlot({ outcome, onUndo, onUndoSend, onUndoPending, onAcceptOffer, onRetry, onDismiss, onEditPreference, nameFor }: OutcomeSlotProps) {
  const reduced = useReducedMotion();
  if (!outcome) return null;
  let key: string;
  let row: React.ReactNode;
  if (outcome.type === 'failure') {
    const f = outcome.failure;
    key = f.id;
    row = (
      <div className={[s.oc, s.ocErr].join(' ')} data-testid="vf-outcome" data-kind="failure" aria-live="polite">
        <Icon name="warn" small />
        <span className={s.ocWhat}>{f.what}</span>
        <span className={s.ocWho}>{f.who ? `· ${f.who}` : ''}</span>
        {f.retry && (
          <button className={s.ocAct} onClick={onRetry} data-testid="vf-retry">
            Retry
          </button>
        )}
        <button className={s.ocX} onClick={() => onDismiss(f.id)} aria-label="Dismiss">
          <Icon name="x" small />
        </button>
      </div>
    );
  } else if (outcome.type === 'pending') {
    const p = outcome.pending;
    const offer = outcome.offer;
    key = `pending-${p.id}`;
    row = (
      <div className={[s.oc, offer && p.alsoArchive ? s.ocTight : ''].join(' ')} data-testid="vf-outcome" data-kind="pending" data-id={p.id} aria-live="polite">
        {/* With the offer on the row the sender's name needs the room the icon took (390 px). */}
        {!(offer && p.alsoArchive) && <Icon name="clock" small />}
        <span className={s.ocWhat}>{p.label.replace(/\s+from\s+.+$/i, '')}</span>
        <span className={s.ocWho}>{/\sfrom\s/i.test(p.label) ? `· ${offer && p.alsoArchive ? '' : 'from '}${p.label.replace(/^.*?\sfrom\s+/i, '')}` : ''}</span>
        {offer && p.alsoArchive ? (
          <button className={[s.ocAct, s.ocActQuiet].join(' ')} onClick={() => onAcceptOffer?.(offer)} data-testid="vf-pending-offer">
            Also archive {p.alsoArchive}
          </button>
        ) : null}
        <button className={[s.ocAct, offer && p.alsoArchive ? s.ocActNarrow : ''].join(' ')} onClick={() => onUndoPending?.(p.id)} data-testid="vf-undo-pending">
          Undo
        </button>
      </div>
    );
  } else if (outcome.type === 'sending') {
    key = `send-${outcome.pending.draftId}${outcome.pending.followUp ? '-fu' : ''}`;
    const to = outcome.pending.to.map(nameFor).join(', ');
    // A reminder riding on the send (§13.18): "Sending to Parth · reminder Mon · Undo".
    const reminder = outcome.pending.followUp ? reminderShort(outcome.pending.followUp.label) : '';
    row = (
      <div className={s.oc} data-testid="vf-outcome" data-kind="sending" data-reminder={reminder ? '1' : '0'} aria-live="polite">
        <Icon name="send" small />
        <span className={s.ocWhat}>Sending</span>
        <span className={s.ocWho}>
          · to {to}
          {reminder ? ` · ${reminder}` : ''}
        </span>
        <button className={s.ocAct} onClick={onUndoSend} data-testid="vf-undo-send">
          Undo
        </button>
      </div>
    );
  } else {
    const r = outcome.receipt;
    key = r.id;
    const icon = r.kind === 'preference' ? (r.what === 'Saved' && /\bVIP\b/.test(r.who ?? '') ? 'star' : 'sliders') : r.kind === 'sent' ? 'send' : r.kind === 'undone' ? 'undo' : r.action === 'label' ? 'tag' : r.action === 'follow_up' ? 'clock' : 'check';
    const action = r.kind === 'preference' ? 'Edit' : r.undo && r.undo.expiresAt > Date.now() ? 'Undo' : null;
    row = (
      <div className={[s.oc, outcome.dim ? s.ocDim : ''].join(' ')} data-testid="vf-outcome" data-kind={r.kind} data-dim={outcome.dim ? '1' : '0'} aria-live="polite">
        <Icon name={icon} small />
        <span className={s.ocWhat}>{r.what}</span>
        <span className={s.ocWho}>{r.who ? `· ${r.who}` : ''}</span>
        {action && (
          <button className={s.ocAct} onClick={() => (r.kind === 'preference' ? onEditPreference() : onUndo(r.undo?.id))} data-testid="vf-undo">
            {action}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className={s.outcome}>
      <motion.div key={key} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: reduced ? 0.15 : 0.18, ease: [0.05, 0.7, 0.1, 1] }}>
        {row}
      </motion.div>
    </div>
  );
}

// ── action bar ───────────────────────────────────────────────────────────────

export interface ActionBarProps {
  set: ActionSet;
  /** Pressed at once (L4) — by a tap, or by a spoken exact command. */
  pressed: ActionId | null;
  pressedAt: number;
  disabled?: boolean;
  onAction: (id: ActionId) => void;
  onSnooze: (option: SnoozeOptionId) => void;
  waitingCount?: number;
  /** The batch card's primary ("Archive 14"). */
  batchLabel?: string;
  /** Labels that depend on the moment: the offer ("Also archive 2 from Klarna"), "Start" on a catch-up, "Back to email". */
  labels?: Partial<Record<ActionId, string>>;
  /** "Remind me if no reply" (follow_up) with a preset. */
  onRemind?: (option: SnoozeOptionId) => void;
}

const SNOOZE_PRESETS: SnoozeOptionId[] = ['later_today', 'tomorrow', 'this_weekend', 'next_week'];

export function ActionBar({ set, pressed, pressedAt, onAction, onSnooze, waitingCount, batchLabel, labels, onRemind }: ActionBarProps) {
  const [menu, setMenu] = useState<null | 'more' | 'snooze' | 'remind'>(null);
  const [slow, setSlow] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setSlow(false);
    if (!pressed) return;
    const timer = setTimeout(() => setSlow(true), Math.max(0, SLOW_MS - (Date.now() - pressedAt)));
    return () => clearTimeout(timer);
  }, [pressed, pressedAt]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent): void => {
      if (!barRef.current?.contains(e.target as Node)) setMenu(null);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [menu]);

  const label = (id: ActionId): string => {
    if (pressed === id && slow && ACTION_PROGRESS[id]) return ACTION_PROGRESS[id] as string;
    if (id === 'waiting' && waitingCount) return `Waiting on (${waitingCount})`;
    if (id === 'batch_confirm' && batchLabel) return batchLabel;
    return labels?.[id] ?? ACTION_LABEL[id];
  };
  const run = (id: ActionId): void => {
    setMenu(null);
    if (id === 'snooze') {
      setMenu('snooze');
      return;
    }
    if (id === 'remind' && onRemind) {
      setMenu('remind');
      return;
    }
    onAction(id);
  };
  const button = (id: ActionId, primary: boolean) => (
    <button
      key={id}
      className={[s.btn, primary ? s.btnPrimary : '', pressed === id ? s.btnPressed : ''].join(' ')}
      onClick={() => run(id)}
      data-testid={`vf-action-${id}`}
      data-primary={primary ? '1' : '0'}
      aria-pressed={pressed === id}
    >
      {label(id)}
    </button>
  );
  const snoozeOptions = SNOOZE_OPTIONS.filter((o) => SNOOZE_PRESETS.includes(o.id));
  return (
    <div className={s.abar} ref={barRef} data-testid="vf-actions">
      {set.primary && button(set.primary, true)}
      {set.secondary.map((id) => button(id, false))}
      {set.overflow.length > 0 && (
        <button className={[s.btn, s.btnMore].join(' ')} onClick={() => setMenu((m) => (m === 'more' ? null : 'more'))} aria-label="More actions" aria-expanded={menu === 'more'} data-testid="vf-more">
          <Icon name="more" />
        </button>
      )}
      {menu === 'more' && (
        <div className={s.menu} role="menu">
          {set.overflow.map((id) => (
            <button key={id} role="menuitem" className={s.menuItem} onClick={() => run(id)} data-testid={`vf-menu-${id}`}>
              {labels?.[id] ?? ACTION_LABEL[id]}
            </button>
          ))}
        </div>
      )}
      {menu === 'remind' && (
        <div className={s.menu} role="menu" data-testid="vf-remind-menu">
          <div className={s.menuLabel}>Remind me if no reply</div>
          {SNOOZE_OPTIONS.filter((o) => (['tomorrow', 'this_weekend', 'next_week'] as SnoozeOptionId[]).includes(o.id)).map((o) => (
            <button
              key={o.id}
              role="menuitem"
              className={s.menuItem}
              onClick={() => {
                setMenu(null);
                onRemind?.(o.id);
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
      {menu === 'snooze' && (
        <div className={s.menu} role="menu" data-testid="vf-snooze-menu">
          <div className={s.menuLabel}>Snooze until</div>
          {snoozeOptions.map((o) => (
            <button
              key={o.id}
              role="menuitem"
              className={s.menuItem}
              onClick={() => {
                setMenu(null);
                onSnooze(o.id);
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── desktop rail ─────────────────────────────────────────────────────────────

export interface RailItem {
  threadId: string;
  name: string;
  subject: string;
  handled: boolean;
}

export function Rail({ items, current, doneCount, onOpen, onDone }: { items: RailItem[]; current: string | null; doneCount: number; onOpen: (threadId: string) => void; onDone: () => void }) {
  return (
    <aside className={s.rail} data-testid="vf-rail">
      <div className={s.brand}>FloMail · Voice</div>
      <button className={s.railDone} onClick={onDone} data-testid="vf-rail-done">
        <Icon name="check" small />
        {doneCount} done
      </button>
      <div className={s.railLbl}>Queue</div>
      <div className={s.railList}>
        {items.map((it) => (
          <button key={it.threadId} className={[s.it, it.threadId === current ? s.itCur : '', it.handled ? s.itDone : ''].join(' ')} onClick={() => onOpen(it.threadId)} aria-current={it.threadId === current ? 'true' : undefined}>
            <div className={s.itN}>{it.name}</div>
            <div className={s.itS}>{it.subject}</div>
          </button>
        ))}
      </div>
      <div className={s.keys}>
        <b>E</b>archive <b>R</b>reply <b>S</b>snooze
        <br />
        <b>␣</b>read / pause <b>J</b>
        <b>K</b>next / prev
        <br />
        <b>Z</b>undo <b>Esc</b>stop <b>/</b>type
      </div>
    </aside>
  );
}

// ── Done list (+ Transcript) ─────────────────────────────────────────────────

export function DoneSheet({ done, traces = [], transcript, onUndo, onReopen, onClose }: { done: VoiceDoneEntry[]; traces?: VoiceTrace[]; transcript: TranscriptItem[]; onUndo: (entry: VoiceDoneEntry) => void; onReopen: (threadId: string) => void; onClose: () => void }) {
  const [tab, setTab] = useState<'done' | 'transcript'>('done');
  const now = Date.now();
  // T8: the handled emails and, between them, every tool run in human words (newest first).
  const rows: Array<{ at: number; entry?: VoiceDoneEntry; trace?: VoiceTrace }> = [...done.map((entry) => ({ at: entry.at, entry })), ...traces.map((trace) => ({ at: trace.at, trace }))].sort((a, b) => b.at - a.at);
  return (
    <div className={s.sheetBack} onClick={onClose} data-testid="vf-done-sheet">
      <div className={s.sheet} onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Done list">
        <div className={s.sheetHead}>
          <button className={[s.tab, tab === 'done' ? s.tabOn : ''].join(' ')} onClick={() => setTab('done')}>
            Done ({done.filter((d) => !d.undone).length})
          </button>
          <button className={[s.tab, tab === 'transcript' ? s.tabOn : ''].join(' ')} onClick={() => setTab('transcript')}>
            Transcript
          </button>
          <button className={s.iconBtn} style={{ marginLeft: 'auto' }} onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className={s.sheetBody}>
          {tab === 'done' ? (
            rows.length ? (
              rows.map(({ entry: d, trace }) =>
                trace ? (
                  <div key={trace.id} className={[s.traceRow, trace.ok ? '' : s.traceFail].join(' ')} data-testid="vf-trace">
                    <Icon name="search" small />
                    <span>{trace.text}</span>
                  </div>
                ) : d ? (
                <div key={d.id} className={s.doneRow}>
                  <div className={s.doneTxt}>
                    <div>{d.who ?? d.subject ?? 'Email'}</div>
                    <div>
                      {d.undone ? 'Back in inbox' : d.what}
                      {d.subject ? ` · ${d.subject}` : ''}
                    </div>
                  </div>
                  {!d.undone && d.undo && d.undo.expiresAt > now && (
                    <button className={s.ocAct} onClick={() => onUndo(d)}>
                      Undo
                    </button>
                  )}
                  <button className={s.ocAct} onClick={() => onReopen(d.threadId)}>
                    Reopen
                  </button>
                </div>
                ) : null,
              )
            ) : (
              <div className={s.tline}>Nothing handled yet.</div>
            )
          ) : (
            transcript
              .filter((it) => it.kind === 'user' || it.kind === 'assistant' || (it.kind === 'tool' && !!it.trace))
              .map((it) =>
                it.kind === 'tool' ? (
                  <div key={it.id} className={[s.tline, s.tlineTool].join(' ')}>
                    {it.trace}
                  </div>
                ) : (
                  <div key={it.id} className={s.tline}>
                    <b>{it.kind === 'user' ? 'You' : 'FloMail'}</b>
                    {'text' in it ? it.text : ''}
                  </div>
                ),
              )
          )}
        </div>
      </div>
    </div>
  );
}
