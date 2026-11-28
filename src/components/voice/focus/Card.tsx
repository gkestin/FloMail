'use client';

/**
 * The email card (T0, docs/VOICE-UX.md §4) and the inbox card. Spoken words
 * land IN the card: the intro fills / highlights the gist, answers become
 * notes, a short email's body is what the intro reads. T1 (cyan side bar) is
 * the one thing being spoken right now; at most one at a time.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { EmailDraft, EmailMessage } from '@/types';
import type { BatchPreviewItem, InboxBrief } from '@/lib/agent/types';
import { FLASH_MS, visibleNotes, type VoiceCard, type VoiceNote } from '@/lib/agent/view-model';
import type { RevealStore } from '@/lib/voice/store';
import { useReveal } from '@/lib/voice/session';
import { messageView, type MessageView } from '@/lib/agent/read-plan';
import { ReaderBlocks, useAttachmentLoader } from '@/components/mail/ReaderBlocks';
import { EmailBody } from '@/components/mail/EmailBody';
import { useModalSheet } from '@/components/mail/EmailFrame';
import { MailErrorBoundary } from '@/components/mail/MailErrorBoundary';
import { Icon } from './icons';
import { NoteExtras } from './Tools';
import { avatarColor, displayText, initialOf, READ_WPM, readDuration, timeLabel, type CardModel } from './model';
import s from './focus.module.css';

/** True while the caption `key` is being spoken (T1). */
export function useSpeaking(reveals: RevealStore, key: string | undefined): boolean {
  const reveal = useReveal(reveals, key ?? '\u0000');
  return !!key && reveal?.status === 'speaking';
}

function Header({ model, flash, inInbox, onMoveToInbox }: { model: CardModel; flash?: VoiceCard['flash']; inInbox: boolean; onMoveToInbox: () => void }) {
  const [open, setOpen] = useState(false);
  const flashing = !!flash && Date.now() - flash.at < FLASH_MS;
  const [, rerender] = useState(0);
  useLayoutEffect(() => {
    if (!flashing) return;
    const timer = setTimeout(() => rerender((n) => n + 1), FLASH_MS - (Date.now() - (flash?.at ?? 0)) + 20);
    return () => clearTimeout(timer);
  }, [flashing, flash]);
  return (
    <>
      <div className={s.hdr}>
        <div className={s.av} style={{ background: model.color }} aria-hidden="true">
          {model.initial}
        </div>
        <div className={s.whoRow}>
          <div className={s.sender} data-testid="vf-sender">
            {model.unread && <i className={s.unreadDot} aria-label="Unread" />}
            {model.sender}
          </div>
          <div className={s.meta}>
            {[model.time, `${model.count} ${model.count === 1 ? 'msg' : 'msgs'}`].filter(Boolean).join(' · ')}
          </div>
        </div>
      </div>
      <h2 className={[s.subject, open ? s.subjectOpen : ''].join(' ')} tabIndex={-1} data-voice-heading="1" onClick={() => setOpen((o) => !o)} data-testid="vf-subject">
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
      {!inInbox && (
        <div className={s.inline} data-testid="vf-inline">
          Archived ·{' '}
          <button onClick={onMoveToInbox} data-testid="vf-move-to-inbox">
            Move to inbox
          </button>
        </div>
      )}
    </>
  );
}

/** The gist line: the header's gist at once, or the intro's words as they are spoken (no skeleton). */
function Gist({ card, reveals }: { card: VoiceCard; reveals: RevealStore }) {
  const gist = card.gist;
  const reveal = useReveal(reveals, gist?.key ?? '\u0000');
  if (!gist) return null;
  const speaking = !!gist.key && reveal?.status === 'speaking';
  const fromSpeech = !!gist.key && !card.header?.gist;
  let shown = gist.text;
  let rest = '';
  if (fromSpeech && reveal && reveal.status !== 'done' && reveal.status !== 'interrupted') {
    const n = Math.max(0, reveal.chars - (gist.from ?? 0));
    shown = gist.text.slice(0, n);
    rest = gist.text.slice(n);
  }
  return (
    <div className={[s.gist, speaking ? s.t1 : ''].join(' ')} data-testid="vf-gist" data-t1={speaking ? '1' : '0'}>
      {shown}
      {rest && <span className={s.unspoken}>{rest}</span>}
    </div>
  );
}

function Note({ note, reveals }: { note: VoiceNote; reveals: RevealStore }) {
  const reveal = useReveal(reveals, note.key);
  const speaking = reveal?.status === 'speaking';
  let text = note.text;
  if (reveal && (reveal.status === 'speaking' || reveal.status === 'pending' || reveal.status === 'interrupted')) {
    const n = Math.max(0, reveal.chars - (note.from ?? 0));
    text = note.text.slice(0, n);
  }
  if (!text.trim() && !note.request) return null;
  return (
    <div data-testid="vf-note" data-t1={speaking ? '1' : '0'}>
      {note.request && <div className={s.noteQ}>You · {note.request}</div>}
      <div className={[s.noteA, speaking ? s.t1 : ''].join(' ')}>{text}</div>
      <NoteExtras note={note} />
    </div>
  );
}

function Notes({ card, reveals }: { card: VoiceCard; reveals: RevealStore }) {
  const [all, setAll] = useState(false);
  if (!card.notes.length) return null;
  const { hidden, notes } = all ? { hidden: 0, notes: card.notes } : visibleNotes(card);
  return (
    <div className={s.notes}>
      {hidden > 0 && (
        <button className={s.moreNotes} onClick={() => setAll(true)}>
          {hidden} earlier {hidden === 1 ? 'note' : 'notes'}
        </button>
      )}
      {notes.map((n) => (
        <Note key={n.id} note={n} reveals={reveals} />
      ))}
    </div>
  );
}

function DraftBlock({ draft, sending, speaking, nameFor }: { draft: EmailDraft; sending: boolean; speaking: boolean; nameFor: (address: string) => string }) {
  const to = draft.to.map(nameFor).join(', ');
  return (
    <div className={[s.draft, speaking ? s.t1 : '', sending ? s.draftDim : ''].join(' ')} data-testid="vf-draft">
      <div className={s.draftH}>
        {draft.type === 'reply' ? 'Reply to' : draft.type === 'forward' ? 'Forward to' : 'To'} {to}
        {draft.type === 'new' && draft.subject ? ` · ${draft.subject}` : ''}
      </div>
      <div className={s.draftB}>{draft.body}</div>
      <div className={s.draftS}>
        {sending ? (
          <>
            <Icon name="clock" small />
            Sending…
          </>
        ) : (
          'Draft · not sent'
        )}
      </div>
    </div>
  );
}

function Earlier({ messages, onClose }: { messages: EmailMessage[]; onClose: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className={s.earlier}>
      {messages.map((m) => (
        <div key={m.id}>
          <button className={[s.earlierRow, ''].join(' ')} style={{ width: '100%' }} onClick={() => setOpen((o) => (o === m.id ? null : m.id))}>
            <span>{m.from?.name || m.from?.email}</span>
            <span>{timeLabel(Date.parse(m.date))}</span>
          </button>
          {open === m.id && <div className={s.earlierBody}>{displayText(m) || m.snippet}</div>}
        </div>
      ))}
      <button className={s.moreNotes} onClick={onClose}>
        Hide earlier messages
      </button>
    </div>
  );
}

/**
 * "Original": a message as designed, full screen (the card's read row, the reading view's header, the
 * "›" chips). Portalled to <body> — inside the card, the stage's `will-change: transform` would make it
 * the containing block of a fixed sheet. Carries the focus tokens (.root) with it; cid: images Gmail did
 * not inline load with the user's Gmail token. Modal: focus starts on Close and stays in the sheet, Escape
 * closes it, the page behind neither scrolls nor takes keys; focus goes back to what opened it.
 */
export function OriginalSheet({ message, subject, onClose }: { message: EmailMessage; subject: string; onClose: () => void }) {
  const loadAttachment = useAttachmentLoader();
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useModalSheet(sheetRef, onClose, { initial: closeRef });
  return createPortal(
    <div ref={sheetRef} role="dialog" aria-modal="true" aria-label="Original email" tabIndex={-1} data-testid="vf-original-sheet" className={s.root} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'var(--bg-base, #0d0d0d)', display: 'flex', flexDirection: 'column', outline: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderBottom: '1px solid var(--border, #242424)' }}>
        <button ref={closeRef} className={s.tbtn} onClick={onClose} aria-label="Close the original" data-testid="vf-original-close">
          <Icon name="x" small />
        </button>
        <div style={{ minWidth: 0, flex: 1, fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{subject}</div>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', padding: 12 }}>
        <EmailBody message={message} loadAttachment={loadAttachment} />
      </div>
    </div>,
    document.body,
  );
}

/** "Original" as a quiet button (icon + hairline outline) — never the emphasized control. */
export function OriginalButton({ label = 'Original', onClick, disabled, testId = 'vf-original' }: { label?: string; onClick: () => void; disabled?: boolean; testId?: string }) {
  return (
    <button className={s.origBtn} onClick={onClick} disabled={disabled} data-testid={testId} title="The email as sent">
      <Icon name="eye" small />
      {label}
    </button>
  );
}

/**
 * What the plan left out of a message (VOICE-UX §4.3, §9.2): a quiet chip row after its last block —
 * "Earlier messages ›" (quoted history) and "Signature ›" — each opening the original. Not read.
 */
export function SkippedChips({ skipped, onOpen }: { skipped: MessageView['skipped'] | null | undefined; onOpen: () => void }) {
  if (!skipped || (!skipped.quote && !skipped.signature)) return null;
  const open = (e: MouseEvent<HTMLButtonElement>): void => {
    e.stopPropagation(); // the card's body tap opens the reading view
    onOpen();
  };
  return (
    <div className={s.skipRow} data-testid="vf-skipped">
      {skipped.quote && (
        <button className={s.skipChip} onClick={open} title="Show in the original" data-testid="vf-skipped-quote">
          Earlier messages ›
        </button>
      )}
      {skipped.signature && (
        <button className={s.skipChip} onClick={open} title="Show in the original" data-testid="vf-skipped-signature">
          Signature ›
        </button>
      )}
    </div>
  );
}

export interface EmailCardProps {
  model: CardModel;
  card: VoiceCard | null;
  draft: EmailDraft | null;
  sending: boolean;
  reveals: RevealStore;
  speed: number;
  onRead: () => void;
  /** Body tap (setting "Tap opens and reads aloud"). */
  onBodyTap?: () => void;
  /** "Continue · 1:10 left" when the email has a reading place. */
  continueLabel?: string | null;
  onMoveToInbox: () => void;
  /** Rendered after the body (the reading controller's tint lives on these paragraphs). */
  bodyRef?: (el: HTMLDivElement | null) => void;
  /** A recipient's name from its address. */
  nameFor: (address: string) => string;
}

/**
 * A read longer than this (minutes at the listener's speed) is announced as long in the read row ("Long
 * email · 9 min"; the tap still reads all). Offering "Read the first part" needs the reader to stop at a block boundary
 * (src/lib/voice/reader.ts has no end place yet), so for now the row only says so.
 */
const LONG_READ_MIN = 3;

/** The focus card's scroll content (header → gist → body → read row → notes → draft). */
export const EmailCardContent = memo(function EmailCardContent({ model, card, draft, sending, reveals, speed, onRead, onBodyTap, continueLabel, onMoveToInbox, bodyRef, nameFor }: EmailCardProps) {
  const [earlierOpen, setEarlierOpen] = useState(false);
  const [originalOpen, setOriginalOpen] = useState(false);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const introSpeaking = useSpeaking(reveals, card?.introKey);
  const bodySpoken = introSpeaking && !model.showGist;
  // Elastic body (§4.3): the whole message when it fits; fade only when clipped. Measured, not observed.
  useLayoutEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    const measure = (): void => {
      el.classList.toggle(s.previewOver, el.scrollHeight > el.clientHeight + 2);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  });
  // Short email (§4.2): the intro is "From <who> —" + the body verbatim; the sentence being heard is tinted
  // in the body itself (DOM attributes from the audio clock, no React state per word).
  const sentenceBody = !model.showGist && !!model.plan && !!card?.introKey;
  const planBlocks = model.plan?.messages[0]?.blocks ?? null;
  // The reader extras of the latest message (pictures, the "›" chips, the preheader): display only.
  const latest = model.latest && model.plan?.messages[0]?.messageId === model.latest.id ? model.latest : undefined;
  const view = useMemo(() => (latest ? messageView(latest) : null), [latest]);
  // Images only (§4.4): no words of the sender — only attachment lines and the "N images." line (whose
  // own words plan.words counts) — so "N images · Original" instead of Read.
  const imagesOnly = model.images > 0 && (planBlocks ? planBlocks.every((b) => b.kind === 'attachment') : model.wordCount === 0);
  const longRead = !continueLabel && model.wordCount / READ_WPM / Math.max(0.5, speed) > LONG_READ_MIN;
  // What the intro reads verbatim (paragraphText): paragraphs, headings and list items, in order — their
  // sentences are numbered b.0, b.1 … for the tint; other blocks (tables, images, notes) are shown, not lit.
  const SPOKEN_BY_INTRO = new Set(['paragraph', 'heading', 'list_item']);
  const paragraphs = sentenceBody && planBlocks ? planBlocks.filter((b) => SPOKEN_BY_INTRO.has(b.kind)).map((b) => b.sentences) : null;
  const flatIndex = (() => {
    if (!planBlocks) return null;
    const map = new Map<string, number>();
    let n = 0;
    planBlocks.forEach((b, bi) => {
      if (SPOKEN_BY_INTRO.has(b.kind)) b.sentences.forEach((_, si) => map.set(`${bi}.${si}`, n++));
    });
    return map;
  })();
  const introKey = card?.introKey;
  const introPrefix = card?.introPrefix ?? 0;
  useEffect(() => {
    const el = previewRef.current;
    if (!paragraphs || !introKey || !el) return;
    const flat = paragraphs.flat();
    const starts: number[] = [];
    let at = 0;
    for (const sentence of flat) {
      starts.push(at);
      at += sentence.length + 1;
    }
    let lit = -1;
    const apply = (): void => {
      const r = reveals.get(introKey);
      let index = -1;
      if (r?.status === 'speaking') {
        const chars = r.chars - introPrefix;
        for (let i = 0; i < starts.length; i++) if (chars > starts[i]) index = i;
      }
      if (index === lit) return;
      if (lit >= 0) el.querySelector(`[data-s="b.${lit}"]`)?.removeAttribute('data-on');
      if (index >= 0) el.querySelector(`[data-s="b.${index}"]`)?.setAttribute('data-on', '1');
      lit = index;
    };
    apply();
    return reveals.subscribe(apply);
    // paragraphs is derived from the plan (stable per email)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [introKey, introPrefix, reveals, model.plan]);
  return (
    <>
      <Header model={model} flash={card?.flash} inInbox={model.inInbox} onMoveToInbox={onMoveToInbox} />
      {model.showGist && card && <Gist card={card} reveals={reveals} />}
      <div className={s.sep} />
      <div
        ref={(el) => {
          previewRef.current = el;
          bodyRef?.(el);
        }}
        className={[s.preview, bodySpoken ? `${s.t1} ${s.previewSpk}` : ''].join(' ')}
        onClick={onBodyTap}
        data-testid="vf-body"
        data-t1={bodySpoken ? '1' : '0'}
      >
        {planBlocks && planBlocks.length ? (
          <div className="fm-reader">
            {imagesOnly && view?.preheader && (
              <p className={s.preheader} data-testid="vf-preheader">
                {view.preheader}
              </p>
            )}
            <MailErrorBoundary resetKey={`${model.threadId}:${model.latest?.id ?? ''}`} fallbackText={() => model.latest?.body || model.paragraphs.join('\n\n')}>
              <ReaderBlocks
                blocks={planBlocks}
                attr="data-para"
                blockKey={(bi) => String(bi)}
                sentenceKey={(bi, si) => (flatIndex?.has(`${bi}.${si}`) ? `b.${flatIndex.get(`${bi}.${si}`)}` : `x.${bi}.${si}`)}
                sentenceClass={s.s}
                message={latest}
                pictures={view?.pictures}
                compact
              />
            </MailErrorBoundary>
            {latest && <SkippedChips skipped={view?.skipped} onOpen={() => setOriginalOpen(true)} />}
          </div>
        ) : (
          model.paragraphs.map((p, i) => (
            <p key={i} data-para={i}>
              {p}
            </p>
          ))
        )}
      </div>
      <div className={s.readrow}>
        {imagesOnly ? (
          <OriginalButton label={`${model.images} ${model.images === 1 ? 'image' : 'images'} · Original`} onClick={() => setOriginalOpen(true)} disabled={!model.latest} />
        ) : (
          <button className={s.tbtn} onClick={onRead} data-testid="vf-read" data-long={longRead ? '1' : undefined} title={longRead ? 'Reads all of it' : undefined}>
            <Icon name="play" small />
            {continueLabel ?? `${longRead ? 'Long email' : 'Read'} · ${readDuration(model.wordCount, speed)}`}
          </button>
        )}
        {model.earlier.length > 0 && (
          <button className={[s.tbtn, s.tbtnMuted].join(' ')} onClick={() => setEarlierOpen((o) => !o)}>
            Earlier ({model.earlier.length})
          </button>
        )}
        {!imagesOnly && model.latest && <OriginalButton onClick={() => setOriginalOpen(true)} />}
      </div>
      {originalOpen && model.latest && <OriginalSheet message={model.latest} subject={model.subject} onClose={() => setOriginalOpen(false)} />}
      {earlierOpen && <Earlier messages={model.earlier} onClose={() => setEarlierOpen(false)} />}
      {card && <Notes card={card} reveals={reveals} />}
      {draft && <DraftBlock draft={draft} sending={sending} speaking={false} nameFor={nameFor} />}
    </>
  );
});

export interface InboxRow {
  threadId: string;
  name: string;
  why: string;
  email?: string;
}

export function InboxCardContent({ brief, rows, total, onOpen, notes }: { brief: InboxBrief | null; rows: InboxRow[]; total: number; onOpen: (threadId: string) => void; notes?: ReactNode }) {
  const counts = brief ? `${brief.counts.needs_you} need you · ${brief.counts.fyi} FYI · ${brief.counts.noise} noise` : total ? `${total} in the queue` : '';
  return (
    <>
      <div className={s.inboxH}>Inbox</div>
      {counts && <div className={s.counts}>{counts}</div>}
      {rows.length > 0 ? (
        <>
          <div className={s.lbl}>{brief ? 'Needs you' : 'Next up'}</div>
          {rows.map((r) => (
            <button key={r.threadId} className={s.row} onClick={() => onOpen(r.threadId)} data-testid="vf-inbox-row">
              <div className={s.av} style={{ background: avatarColor(r.email ?? r.name) }} aria-hidden="true">
                {initialOf(r.name)}
              </div>
              <div style={{ minWidth: 0 }}>
                <div className={s.rowN}>{r.name}</div>
                <div className={s.rowW}>{r.why}</div>
              </div>
            </button>
          ))}
        </>
      ) : (
        <div className={s.empty} data-testid="vf-caught-up">
          You&rsquo;re all caught up
        </div>
      )}
      {notes}
    </>
  );
}

/**
 * The batch card (§4): "Archive 14 emails?", one row per email (tap to leave one
 * out), primary "Archive N" and Cancel in the action bar. Shown while the
 * brain's `batch_preview` waits for an answer.
 */
export function BatchCardContent({ title, items, excluded, onToggle }: { title: string; items: BatchPreviewItem[]; excluded: ReadonlySet<string>; onToggle: (threadId: string) => void }) {
  return (
    <div data-testid="vf-batch">
      <h2 className={s.inboxH} tabIndex={-1} data-voice-heading="1" data-testid="vf-batch-title">
        {title}
      </h2>
      <div className={s.counts}>Tap one to leave it out.</div>
      <div className={s.lbl}>Emails</div>
      {items.map((it) => {
        const name = it.from.replace(/<.*>/, '').trim() || it.from;
        const out = excluded.has(it.threadId);
        return (
          <button key={it.threadId} className={[s.row, out ? s.rowOut : ''].join(' ')} onClick={() => onToggle(it.threadId)} aria-pressed={!out} data-testid="vf-batch-row" data-selected={out ? '0' : '1'}>
            <div className={s.av} style={{ background: avatarColor(it.from) }} aria-hidden="true">
              {out ? <Icon name="x" small /> : initialOf(name)}
            </div>
            <div style={{ minWidth: 0 }}>
              <div className={s.rowN}>{name}</div>
              <div className={s.rowW}>{it.subject}</div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
