'use client';

/**
 * Documents (docs/VOICE-UX-V2.md §3, §10, §11): the email, a draft — the sender's or your
 * content only, shown once (P1, P2). The identity line (who, when, how many, the Read control)
 * never dims; the body (`[data-doc-body]`) steps back while someone talks (P5). Whatever is
 * read aloud is tinted where it is (P4), by attributes on DOM nodes from the audio clock.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { EmailDraft, EmailThread } from '@/types';
import type { TranscriptItem, VoiceCard } from '@/lib/agent/view-model';
import { FLASH_MS } from '@/lib/agent/view-model';
import type { RevealStore } from '@/lib/voice/store';
import type { Reader, ReaderSnapshot } from '@/lib/voice/reader';
import type { ReadPlan } from '@/lib/agent/read-plan';
import { Icon } from './icons';
import { EmailBody, latestMessage } from './EmailBody';
import { readDuration, timeLabel, type CardModel } from './model';
import s from './v2.module.css';

/** "to you" / "to you + 23 others" for the latest message's recipients. */
export function recipientsLine(thread: EmailThread | undefined): string {
  const m = latestMessage(thread);
  const n = (m?.to?.length ?? 1) + (m?.cc?.length ?? 0);
  return n <= 1 ? 'to you' : `to you + ${n - 1} ${n - 1 === 1 ? 'other' : 'others'}`;
}

function Identity({ model, thread, replied, readLabel, onRead, imagesOnly }: { model: CardModel; thread: EmailThread | undefined; replied: boolean; readLabel: string; onRead: () => void; imagesOnly: boolean }) {
  const meta = [model.time, `${model.count} ${model.count === 1 ? 'msg' : 'msgs'}`, replied ? 'Replied' : ''].filter(Boolean).join(' · ');
  return (
    <div className={s.idl} data-doc-identity="1">
      <div className={s.av} style={{ background: model.color }} aria-hidden="true">
        {model.initial}
      </div>
      <div className={s.idText}>
        <div className={s.idName} data-testid="vf-sender">
          {model.unread && <i className={s.unread} aria-label="Unread" />}
          {model.sender}
        </div>
        <div className={s.idMeta} data-testid="vf-meta">
          {meta}
          {model.page ? '' : ` · ${recipientsLine(thread)}`}
        </div>
      </div>
      {imagesOnly ? (
        <span className={s.readQuiet}>{model.images} images</span>
      ) : (
        <button className={s.readBtn} onClick={onRead} data-testid="vf-read">
          <Icon name="play" small />
          {readLabel}
        </button>
      )}
    </div>
  );
}

/**
 * The read plan's text, tinted as it is heard — for a short email's intro read in place (§11.2):
 * the server's `reading` (reason 'intro', the reader's keys) or a v1 `speak intro` whose words
 * are the body (`introKey` + `introPrefix`).
 */
export function PlanBody({ plan, reveals, exact, reader, snapshot, introKey, introPrefix }: { plan: ReadPlan; reveals: RevealStore; exact: boolean; reader?: Reader | null; snapshot?: ReaderSnapshot | null; introKey?: string; introPrefix?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const m = plan.messages[0];
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !m) return;
    const flat: Array<{ id: string; text: string }> = [];
    m.blocks.forEach((b, bi) => b.sentences.forEach((t, si) => flat.push({ id: `0.${bi}.${si}`, text: t })));
    const starts: number[] = [];
    let at = 0;
    for (const x of flat) {
      starts.push(at);
      at += x.text.length + 1;
    }
    let lit: string | null = null;
    const apply = (): void => {
      let id: string | null = null;
      if (reader && snapshot) {
        reader.tick();
        const key = reader.speakingKey();
        id = key ? Object.entries(snapshot.keys).find(([, k]) => k === key)?.[0] ?? null : null;
      } else if (introKey) {
        const r = reveals.get(introKey);
        if (r?.status === 'speaking') {
          const chars = r.chars - (introPrefix ?? 0);
          for (let i = 0; i < starts.length; i++) if (chars > starts[i]) id = flat[i].id;
        }
      }
      if (id === lit) return;
      if (lit) el.querySelector(`[data-s="${lit}"]`)?.removeAttribute('data-on');
      if (id && exact) el.querySelector(`[data-s="${id}"]`)?.setAttribute('data-on', '1');
      el.querySelectorAll('p[data-state="active"]').forEach((p) => p.removeAttribute('data-state'));
      if (id) el.querySelector(`p[data-block="${id.split('.').slice(0, 2).join('.')}"]`)?.setAttribute('data-state', 'active');
      lit = id;
    };
    apply();
    return reveals.subscribe(apply);
  }, [m, reveals, exact, reader, snapshot, introKey, introPrefix]);
  if (!m) return null;
  return (
    <div ref={ref} className={s.ebody} data-testid="vf-body" data-plan="1">
      {m.blocks.map((b, bi) => (
        <p key={bi} data-block={`0.${bi}`} data-kind={b.kind}>
          {b.sentences.map((t, si) => (
            <span key={si}>
              <span className={s.ls} data-s={`0.${bi}.${si}`}>
                {t}
              </span>
              {si < b.sentences.length - 1 ? ' ' : ''}
            </span>
          ))}
        </p>
      ))}
    </div>
  );
}

export interface EmailDocumentProps {
  model: CardModel;
  card: VoiceCard | null;
  thread: EmailThread | undefined;
  reveals: RevealStore;
  exact: boolean;
  speed: number;
  continueLabel: string | null;
  onRead: () => void;
  onMoveToInbox: () => void;
  /** A short email's intro is being read in place (§11.2): the plan's sentences instead of the body. */
  introRead: { plan: ReadPlan; reader?: Reader | null; snapshot?: ReaderSnapshot | null; introKey?: string; introPrefix?: number } | null;
  /** The intro reads the body but no plan is on hand (a list snippet): the body is tinted as a whole while heard. */
  introSpeaking?: boolean;
}

/** The email as a document: identity line (+ Read), subject, the sender's body via EmailBody, earlier messages. */
export const EmailDocument = memo(function EmailDocument({ model, card, thread, reveals, exact, speed, continueLabel, onRead, onMoveToInbox, introRead, introSpeaking }: EmailDocumentProps) {
  const [earlierOpen, setEarlierOpen] = useState(false);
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
  const imagesOnly = model.wordCount === 0 && model.images > 0;
  return (
    <article className={s.doc} data-voice-document="email" data-testid="vf-document" data-thread-id={model.threadId}>
      <Identity model={model} thread={thread} replied={!!card?.replied} readLabel={continueLabel ?? `Read · ${readDuration(model.wordCount, speed)}`} onRead={onRead} imagesOnly={imagesOnly} />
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
      {!model.inInbox && (
        <div className={s.inline} data-testid="vf-inline">
          Archived ·{' '}
          <button onClick={onMoveToInbox} data-testid="vf-move-to-inbox">
            Move to inbox
          </button>
        </div>
      )}
      <div className={s.dbody} data-doc-body="1">
        {introRead ? (
          <PlanBody {...introRead} reveals={reveals} exact={exact} />
        ) : introSpeaking ? (
          <div className={s.ls} data-on="1">
            <EmailBody thread={thread} mode="full" fallback={model.paragraphs} />
          </div>
        ) : (
          <EmailBody thread={thread} mode="full" fallback={model.paragraphs} />
        )}
        {model.earlier.length > 0 && (
          <button className={s.earlierBtn} onClick={() => setEarlierOpen((o) => !o)} data-testid="vf-earlier">
            {earlierOpen ? 'Hide earlier messages' : `Earlier (${model.earlier.length})`}
          </button>
        )}
        {earlierOpen &&
          model.earlier.map((m) => (
            <div key={m.id} className={s.earlierMsg}>
              <div className={s.earlierHead}>
                {m.from?.name || m.from?.email} · {timeLabel(Date.parse(m.date))}
              </div>
              <EmailBody thread={thread} message={m} mode="preview" />
            </div>
          ))}
      </div>
    </article>
  );
});

// ── drafts ────────────────────────────────────────────────────────────────────

/** Word ranges of `after` that are new compared with `before` (a voice edit's marks, §3, §10.16). */
export function changedWords(before: string, after: string): Array<[number, number]> {
  const tok = (t: string): Array<{ w: string; start: number; end: number }> => {
    const out: Array<{ w: string; start: number; end: number }> = [];
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t))) out.push({ w: m[0].toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), start: m.index, end: m.index + m[0].length });
    return out;
  };
  const a = tok(before);
  const b = tok(after);
  if (!a.length || a.length * b.length > 250_000) return [];
  // LCS on words: words of `after` outside it are the change.
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i].w === b[j].w ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const keep = new Set<number>();
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i].w === b[j].w) {
      keep.add(j);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  const ranges: Array<[number, number]> = [];
  b.forEach((t, j) => {
    if (keep.has(j)) return;
    const last = ranges[ranges.length - 1];
    if (last && after.slice(last[1], t.start).trim() === '') last[1] = t.end;
    else ranges.push([t.start, t.end]);
  });
  return ranges;
}

/** Exact phrases of `body` the AI added (§11.5), as ranges. */
function addedRanges(body: string, added: string[] | undefined): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const phrase of added ?? []) {
    const at = phrase.trim() ? body.indexOf(phrase.trim()) : -1;
    if (at >= 0) out.push([at, at + phrase.trim().length]);
  }
  return out;
}

/** A paragraph of the draft with its marks (changed words, AI-added phrases) and sentence spans for the read-back tint. */
function DraftParagraph({ text, offset, marks, added, index }: { text: string; offset: number; marks: Array<[number, number]>; added: Array<[number, number]>; index: number }) {
  const cuts = new Set<number>([0, text.length]);
  const local = (ranges: Array<[number, number]>) => ranges.map(([a, b]) => [Math.max(0, a - offset), Math.min(text.length, b - offset)] as [number, number]).filter(([a, b]) => b > a);
  const m = local(marks);
  const ad = local(added);
  for (const [a, b] of [...m, ...ad]) {
    cuts.add(a);
    cuts.add(b);
  }
  const points = [...cuts].sort((x, y) => x - y);
  const pieces = points.slice(0, -1).map((a, i) => {
    const b = points[i + 1];
    const chg = m.some(([x, y]) => x <= a && b <= y);
    const add = ad.some(([x, y]) => x <= a && b <= y);
    const t = text.slice(a, b);
    if (!chg && !add) return <span key={a}>{t}</span>;
    return (
      <span key={a} className={[chg ? s.chg : '', add ? s.added : ''].join(' ')} data-chg={chg ? '1' : undefined} data-added={add ? '1' : undefined} title={add ? 'Added by AI — not from your words' : undefined}>
        {t}
      </span>
    );
  });
  return (
    <p data-part={index}>
      <span className={s.ls} data-part-text="1">
        {pieces}
      </span>
    </p>
  );
}

export interface DraftDocumentProps {
  draft: EmailDraft & { added?: string[] };
  /** "Maya Chen" for an address. */
  nameFor: (address: string) => string;
  sending: boolean;
  /** The draft read aloud (`speak {kind:'draft'}` parts): its transcript item, tinted where it is. */
  readItem: Extract<TranscriptItem, { kind: 'reading' }> | null;
  reveals: RevealStore;
  /** The email it answers (the folded header), or null for a new email. */
  replyTo: { model: CardModel; thread: EmailThread | undefined; card: VoiceCard | null } | null;
  emailOpen: boolean;
  onToggleEmail: () => void;
  /** The folded email header is the identity card's (VOICE-UX-V2 §12.3 F): only its opened email shows here. */
  headerOutside?: boolean;
}

/** The draft as a document (§3, §10.4): label, To/Cc/Subject, body with the voice edit's marks; above it the email it answers, folded. */
export const DraftDocument = memo(function DraftDocument({ draft, nameFor, sending, readItem, reveals, replyTo, emailOpen, onToggleEmail, headerOutside }: DraftDocumentProps) {
  const ref = useRef<HTMLDivElement>(null);
  const prevBody = useRef<string | null>(null);
  const [marks, setMarks] = useState<Array<[number, number]>>([]);
  // A voice edit marks the changed words until the next edit or the send (§10.16).
  useLayoutEffect(() => {
    if (prevBody.current !== null && prevBody.current !== draft.body) setMarks(changedWords(prevBody.current, draft.body));
    prevBody.current = draft.body;
  }, [draft.body]);
  const paragraphs = useMemo(() => {
    const out: Array<{ text: string; offset: number }> = [];
    const re = /[^\n]+(?:\n(?!\s*\n)[^\n]*)*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(draft.body))) if (m[0].trim()) out.push({ text: m[0], offset: m.index });
    return out;
  }, [draft.body]);
  const added = useMemo(() => (sending ? [] : addedRanges(draft.body, draft.added)), [draft.body, draft.added, sending]);
  // Read-back: the part being heard is tinted where it is (To line, then the paragraphs).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !readItem) return;
    const first = readItem.firstPart ?? 0;
    let lit: Element | null = null;
    const apply = (): void => {
      let target: Element | null = null;
      readItem.parts.forEach((text, i) => {
        const r = reveals.get(`${readItem.id}#${i}`);
        if (r?.status !== 'speaking') return;
        const t = text.trim();
        if (/^To\s/.test(t) && i + first === 0) target = el.querySelector('[data-draft-to]');
        else target = [...el.querySelectorAll('[data-part]')].find((p) => (p.textContent ?? '').replace(/\s+/g, ' ').trim() === t.replace(/\s+/g, ' '))?.querySelector('[data-part-text]') ?? null;
      });
      if (target === lit) return;
      lit?.removeAttribute('data-on');
      (target as Element | null)?.setAttribute('data-on', '1');
      lit = target;
    };
    apply();
    return reveals.subscribe(apply);
  }, [readItem, reveals]);
  const to = draft.to.map(nameFor).join(', ');
  const isNew = draft.type === 'new' || !draft.threadId;
  const kind = draft.type === 'forward' ? 'forward' : isNew ? 'email' : 'reply';
  return (
    <div className={s.draftWrap}>
      {replyTo && !headerOutside && (
        <button className={s.replying} onClick={onToggleEmail} data-testid="vf-replying" aria-expanded={emailOpen}>
          <span className={s.ravatar} style={{ background: replyTo.model.color }} aria-hidden="true">
            {replyTo.model.initial}
          </span>
          <span className={s.rtext}>
            <span className={s.ra}>
              {draft.type === 'forward' ? 'Forwarding' : 'Replying to'} {replyTo.model.sender}
            </span>
            <span className={s.rb}>
              {replyTo.model.subject} · {replyTo.model.count} {replyTo.model.count === 1 ? 'msg' : 'msgs'}
            </span>
          </span>
          <span className={s.rshow}>{emailOpen ? 'Hide email' : 'Show email'}</span>
        </button>
      )}
      {replyTo && emailOpen && (
        <div className={s.replyEmail} data-voice-document="email" data-testid="vf-replying-email">
          <EmailBody thread={replyTo.thread} mode="preview" fallback={replyTo.model.paragraphs} />
        </div>
      )}
      <article ref={ref} className={[s.draftDoc, sending ? s.draftSending : ''].join(' ')} data-voice-document="draft" data-testid="vf-draft" data-sending={sending ? '1' : '0'}>
        <div className={s.dlab} data-testid="vf-draft-label">
          {sending ? `Your ${kind}` : `Draft ${kind}`}
          {!sending && <span className={s.dby}>by AI from your words</span>}
        </div>
        <div className={s.dto}>
          <span data-draft-to="1" className={s.ls}>
            <b>To</b>
            {to || '—'}
          </span>
        </div>
        {draft.cc?.length ? (
          <div className={s.dto}>
            <b>Cc</b>
            {draft.cc.map(nameFor).join(', ')}
          </div>
        ) : null}
        {isNew && (
          <div className={s.dto}>
            <b>Subject</b>
            {draft.subject || '(no subject)'}
          </div>
        )}
        <div className={s.dbodyDraft} data-doc-body="1">
          {paragraphs.map((p, i) => (
            <DraftParagraph key={`${i}-${p.offset}`} text={p.text} offset={p.offset} marks={sending ? [] : marks} added={added} index={i} />
          ))}
        </div>
      </article>
    </div>
  );
});

/** The draft's footer while it is being sent (§3, §10.10): "Sending to Maya…" · Undo (44 px, clock icon, no countdown, no dim). */
export function SendingFooter({ to, onUndo }: { to: string; onUndo: () => void }) {
  return (
    <div className={s.sendFoot} data-testid="vf-draft-footer">
      <Icon name="clock" small />
      <span className={s.sendWhat}>Sending to {to}…</span>
      <button className={s.sendUndo} onClick={onUndo} data-testid="vf-undo-send">
        Undo
      </button>
    </div>
  );
}
