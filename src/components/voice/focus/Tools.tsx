'use client';

/**
 * What the tools leave on screen (docs/VOICE-TOOLS.md §3.5, §4.3, §13–14): the
 * results card (a search, or a catch-up "Since 9:00"), the answer sheet over the
 * card body, the page card, the sources row and the hit chips. Each result lands
 * in exactly one known place; nothing here talks to the network — taps go back
 * to the screen as card actions.
 */
import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { MailResults, PageView, ResultBadge, ResultRow, WebSource } from '@/lib/agent/types';
import type { VoiceNote, VoiceSheet } from '@/lib/agent/view-model';
import type { RevealStore } from '@/lib/voice/store';
import { useReveal } from '@/lib/voice/session';
import { Icon } from './icons';
import { avatarColor, initialOf, readDuration, timeLabel } from './model';
import s from './focus.module.css';

/** What notes, sheets and cards need to know about the session's lists (from the reducer) and how to open a ref. */
export interface ToolsApi {
  web: (id: string) => { query: string; results: WebSource[] } | undefined;
  results: (id: string) => MailResults | undefined;
  /** open_result: a mail row (`resultsId` + 'r2') or a web source ('w2'). */
  open: (ref: string, resultsId?: string) => void;
}

const NO_TOOLS: ToolsApi = { web: () => undefined, results: () => undefined, open: () => undefined };
export const ToolsContext = createContext<ToolsApi>(NO_TOOLS);

const BADGE: Partial<Record<ResultBadge, string>> = { archived: 'Archived', sent: 'Sent', spam: 'Spam', trash: 'Trash', this: 'This one' };

/** "today" / "2 h" / "yesterday" / "Nov 3" for a source's date. */
export function sourceAge(date: string | undefined, now = Date.now()): string {
  if (!date) return '';
  const at = Date.parse(date);
  if (!Number.isFinite(at)) return '';
  const diff = now - at;
  // A date without a time is midnight UTC: compare calendar days.
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const day = new Date(now).toISOString().slice(0, 10);
    if (date === day) return 'today';
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    if (date === yesterday) return 'yesterday';
  } else if (diff >= 0 && diff < 12 * 3_600_000) return `${Math.max(1, Math.round(diff / 3_600_000))} h`;
  return new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** The sources row (§4.3, §14.14): the top 2–3 results by rank — "w1 nws.gov · today  w2 weather.com · 2 h". Tap opens the page. */
export function SourcesRow({ webId }: { webId: string }) {
  const tools = useContext(ToolsContext);
  const set = tools.web(webId);
  if (!set?.results.length) return null;
  return (
    <div className={s.srcs} data-testid="vf-sources">
      {set.results.slice(0, 3).map((r) => {
        const age = sourceAge(r.date);
        return (
          <button key={r.ref} className={s.src} onClick={() => tools.open(r.ref)} data-testid="vf-source" data-ref={r.ref}>
            <b>{r.ref}</b>
            {r.host}
            {age ? ` · ${age}` : ''}
          </button>
        );
      })}
    </div>
  );
}

/** Mail hits beside a read (§14.3): ≤ 3 labelled chips that open them, and the total. */
export function HitChips({ hits }: { hits: NonNullable<VoiceNote['hits']> }) {
  const tools = useContext(ToolsContext);
  const set = tools.results(hits.resultsId);
  const rows = hits.refs.map((ref) => set?.rows.find((r) => r.ref === ref)).filter((r): r is ResultRow => !!r);
  if (!rows.length) return null;
  const more = Math.max(0, hits.total - rows.length);
  return (
    <div className={s.chips} data-testid="vf-hits">
      {rows.map((r) => (
        <button key={r.ref} className={s.chip} onClick={() => tools.open(r.ref, hits.resultsId)} data-testid="vf-hit" data-ref={r.ref}>
          {timeLabel(r.date)} · {r.label || r.subject}
          <Icon name="chevR" small />
        </button>
      ))}
      {more > 0 && <span className={s.chipMore}>+{more} more</span>}
    </div>
  );
}

/** A note's extras: its sources (a web answer about the email) or its hits (a search during a read). */
export function NoteExtras({ note }: { note: VoiceNote }) {
  if (note.webId) return <SourcesRow webId={note.webId} />;
  if (note.hits) return <HitChips hits={note.hits} />;
  return null;
}

// ── results card (§3.5, §14.8) ────────────────────────────────────────────────

function Badges({ badges }: { badges: ResultBadge[] }) {
  const shown = badges.map((b) => BADGE[b]).filter(Boolean);
  if (!shown.length) return null;
  return (
    <>
      {shown.map((b) => (
        <span key={b} className={s.badge}>
          {b}
        </span>
      ))}
    </>
  );
}

/**
 * The row whose line is being heard (C0.1: a speak event's ref {resultsId, row}): the T1 bar
 * follows the audio — the reveal store says which caption is speaking, from the audio clock.
 */
export function useSpeakingRow(reveals: RevealStore, lines: ReadonlyArray<{ key: string; row: string }>): string | null {
  const read = useCallback(() => {
    for (const line of lines) if (reveals.get(line.key)?.status === 'speaking') return line.row;
    return null;
  }, [reveals, lines]);
  return useSyncExternalStore(reveals.subscribe, read, () => null);
}

function ResultRowView({ row, speaking, onOpen }: { row: ResultRow; speaking: boolean; onOpen: () => void }) {
  const name = row.from.name?.trim() || row.from.email;
  return (
    <button className={[s.rrow, speaking ? s.t1 : ''].join(' ')} onClick={onOpen} data-testid="vf-result-row" data-ref={row.ref} data-thread-id={row.threadId} data-t1={speaking ? '1' : '0'}>
      <div className={s.av} style={{ background: avatarColor(row.from.email || name) }} aria-hidden="true">
        {initialOf(name)}
      </div>
      <div style={{ minWidth: 0 }}>
        <div className={s.rrowN}>
          <span className={s.rrowName}>{name}</span>
          <Badges badges={row.badges} />
        </div>
        <div className={s.rrowSj}>{row.subject}</div>
        {row.snippet && <div className={s.rrowSn}>{row.snippet}</div>}
      </div>
      <div className={s.rrowD}>{timeLabel(row.date)}</div>
    </button>
  );
}

/** "9:00" / "Yesterday 4:00 PM" for a catch-up's start. */
export function sinceLabel(since: number | undefined, now = Date.now()): string {
  if (!since) return 'What’s new';
  const d = new Date(since);
  const h = d.getHours();
  const time = `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}${h >= 12 ? ' PM' : ''}`;
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** How many of a catch-up's rows need the user (the server lists them first: "… · 1 needs you"). */
export function needsYouCount(results: Pick<MailResults, 'filterLine' | 'rows'>): number {
  const m = /(\d+)\s+needs?\s+you/i.exec(results.filterLine);
  return m ? Math.min(results.rows.length, Number(m[1])) : results.rows.length;
}

export interface ResultsCardProps {
  results: MailResults;
  /** The row whose words are being spoken (T1), by ref. */
  speakingRef?: string | null;
  onOpen: (ref: string) => void;
  onClose: () => void;
  onMore: () => void;
  /** Catch-up: "Archive all" on the FYI row. */
  onArchiveFyi: () => void;
}

/** The results card: header + filter line (tap: how it was found), rows ≤ 8, "More"; a catch-up groups needs-you and FYI. */
export function ResultsCardContent({ results, speakingRef, onOpen, onClose, onMore, onArchiveFyi }: ResultsCardProps) {
  const [how, setHow] = useState(false);
  const [fyiOpen, setFyiOpen] = useState(false);
  const catchUp = results.kind === 'catch_up';
  const rows = results.rows.slice(0, 8);
  const needs = catchUp ? needsYouCount(results) : rows.length;
  const fyi = catchUp ? rows.slice(needs) : [];
  const head = catchUp ? rows.slice(0, needs) : rows;
  const fyiNames = [...new Set(fyi.map((r) => r.from.name?.trim() || r.from.email))];
  const fyiLabel = fyiNames.length <= 2 ? fyiNames.join(', ') : `${fyiNames.slice(0, 2).join(', ')}, ${fyiNames.length - 2} more`;
  return (
    <div data-testid="vf-results" data-kind={results.kind} data-results-id={results.id}>
      <div className={s.rhead}>
        <h2 className={s.rheadH} tabIndex={-1} data-voice-heading="1" data-testid="vf-results-title">
          {catchUp ? `Since ${sinceLabel(results.since)}` : 'Search'}
        </h2>
        <button className={s.rclose} onClick={onClose} aria-label={catchUp ? 'Close what’s new' : 'Close search'} data-testid="vf-close-results">
          <Icon name="x" small />
          Close
        </button>
      </div>
      <button className={s.filt} onClick={() => setHow((h) => !h)} aria-expanded={how} data-testid="vf-filter-line">
        {catchUp ? results.filterLine.replace(/^Since [^·]+·\s*/, '') : results.filterLine}
      </button>
      {how && (
        <div className={s.how} data-testid="vf-how">
          {howFound(results)}
        </div>
      )}
      {!rows.length && <div className={s.empty}>Nothing found.</div>}
      {catchUp && head.length > 0 && <div className={s.lbl}>{head.length === 1 ? 'Needs you' : `Needs you · ${head.length}`}</div>}
      <div className={s.rrows}>
        {head.map((r) => (
          <ResultRowView key={r.ref} row={r} speaking={speakingRef === r.ref} onOpen={() => onOpen(r.ref)} />
        ))}
      </div>
      {fyi.length > 0 && (
        <>
          <div className={s.lbl}>FYI · {fyi.length}</div>
          {fyiOpen ? (
            <div className={s.rrows}>
              {fyi.map((r) => (
                <ResultRowView key={r.ref} row={r} speaking={speakingRef === r.ref} onOpen={() => onOpen(r.ref)} />
              ))}
            </div>
          ) : (
            <div className={s.fyiRow} data-testid="vf-fyi-row">
              <button className={s.fyiMain} onClick={() => setFyiOpen(true)}>
                <div className={s.av} style={{ background: avatarColor(fyiLabel) }} aria-hidden="true">
                  {initialOf(fyiLabel)}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div className={s.rrowName}>{fyiLabel}</div>
                  <div className={s.rrowSn}>{fyi.map((r) => r.label || r.subject).join(' · ')}</div>
                </div>
              </button>
              <button className={s.fyiAct} onClick={onArchiveFyi} data-testid="vf-fyi-archive">
                Archive all
              </button>
            </div>
          )}
        </>
      )}
      {results.hasMore && (
        <button className={s.moreNotes} onClick={onMore} data-testid="vf-results-more">
          More results
        </button>
      )}
    </div>
  );
}

/** "How it was found" under the filter line: the query in words and the one relaxation. */
function howFound(results: MailResults): string {
  const q = results.query ?? {};
  const parts: string[] = [];
  if (q.person) parts.push(`${q.direction === 'to' ? 'to' : 'from'} ${q.person}`);
  if (q.about) parts.push(`about “${q.about}”`);
  if (q.when) parts.push('phrase' in q.when ? q.when.phrase : [q.when.after && `after ${q.when.after}`, q.when.before && `before ${q.when.before}`].filter(Boolean).join(', '));
  if (q.where) parts.push(q.where === 'all' ? 'all mail' : q.where.replace(/^label:/, 'label '));
  const found = `About ${results.total} found${parts.length ? ` — ${parts.join(', ')}` : ''}.`;
  return results.relaxed ? `${found} Nothing matched exactly, so I ${results.relaxed}.` : found;
}

// ── answer sheet (§13.7, §14.5) ───────────────────────────────────────────────

export function AnswerSheet({ sheet, reveals, aboveOutcome, onClose }: { sheet: VoiceSheet; reveals: RevealStore; aboveOutcome: boolean; onClose: () => void }) {
  const reveal = useReveal(reveals, sheet.key);
  const speaking = reveal?.status === 'speaking';
  let text = sheet.text;
  if (reveal && (reveal.status === 'speaking' || reveal.status === 'pending' || reveal.status === 'interrupted')) text = sheet.text.slice(0, Math.max(0, reveal.chars));
  return (
    <div className={s.asheet} data-above-outcome={aboveOutcome ? '1' : '0'} data-testid="vf-answer-sheet" role="region" aria-label="Answer">
      <div className={s.grab} aria-hidden="true" />
      <button className={s.asheetX} onClick={onClose} aria-label="Close the answer" data-testid="vf-sheet-close">
        <Icon name="x" small />
      </button>
      {sheet.request && <div className={s.noteQ}>You · {sheet.request}</div>}
      <div className={[s.noteA, speaking ? s.t1 : ''].join(' ')} data-testid="vf-sheet-answer" data-t1={speaking ? '1' : '0'}>
        {text}
      </div>
      <SourcesRow webId={sheet.webId} />
    </div>
  );
}

// ── page card (§4.3, §13.24, §14.5) ───────────────────────────────────────────

/** A page's blocks as reader text: headings, list items, paragraphs (the reading view uses the same plan). */
function PageBlocks({ page }: { page: PageView }) {
  const out: ReactNode[] = [];
  const blocks = page.plan.messages[0]?.blocks ?? [];
  let list: ReactNode[] = [];
  const flush = (key: string): void => {
    if (!list.length) return;
    out.push(
      <ul key={`ul-${key}`} className={s.pList}>
        {list}
      </ul>,
    );
    list = [];
  };
  blocks.forEach((b, i) => {
    const text = b.sentences.join(' ');
    if (b.kind === 'list_item') {
      list.push(<li key={i}>{text}</li>);
      return;
    }
    flush(String(i));
    // The page's own first heading is its title (already the card's heading).
    if (b.kind === 'heading') {
      if (i === 0 && text.trim() === page.title.trim()) return;
      out.push(
        <h3 key={i} className={s.pH}>
          {text}
        </h3>,
      );
    } else out.push(<p key={i}>{text}</p>);
  });
  flush('end');
  return <>{out}</>;
}

export function PageCardContent({ page, speed, continueLabel, onRead }: { page: PageView; speed: number; continueLabel: string | null; onRead: () => void }) {
  const updated = page.date ? sourceAge(page.date) : '';
  const words = page.plan.words || page.plan.messages[0]?.blocks.reduce((n, b) => n + b.sentences.join(' ').split(/\s+/).length, 0) || 0;
  return (
    <div data-testid="vf-page" data-ref={page.ref}>
      <div className={s.sender}>{page.host}</div>
      <h2 className={s.subject} style={{ marginTop: 4 }} tabIndex={-1} data-voice-heading="1" data-testid="vf-page-title">
        {page.title}
      </h2>
      <div className={s.pmeta}>
        {updated ? `Updated ${updated} · ` : ''}
        {page.minutes} min
      </div>
      <div className={s.sep} />
      {page.extractFailed ? <div className={s.pFail}>I can’t get that page — here’s what the search said.</div> : null}
      <div className={[s.preview, s.pBody].join(' ')}>
        <PageBlocks page={page} />
      </div>
      {!page.extractFailed && words > 0 && (
        <div className={s.readrow}>
          <button className={s.tbtn} onClick={onRead} data-testid="vf-read">
            <Icon name="play" small />
            {continueLabel ?? `Read · ${page.minutes >= 1 ? `${page.minutes} min` : readDuration(words, speed)}`}
          </button>
        </div>
      )}
    </div>
  );
}
