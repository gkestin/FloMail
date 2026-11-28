'use client';

/**
 * The voice transcript (docs/UX-INTENT.md, docs/VOICE-V3.md §3):
 *  - the user's bubble streams interim text in place (dim) and turns solid when final;
 *  - agent captions are revealed at speech pace (RevealStore ← playback clock);
 *  - read-aloud (`speak` email/draft) is a compact block that follows the audio;
 *  - tool chips, named receipts with Undo, notices, "Now viewing" dividers, intel cards.
 */
import { memo, useState, useSyncExternalStore } from 'react';
import { ArrowRight, BookOpen, Check, Loader2, RotateCcw, Square, X } from 'lucide-react';
import { AgentBriefCard, AgentWaitingOnCard } from '../AgentIntelCards';
import type { TranscriptItem } from '@/lib/agent-client';
import { captionKey } from '@/lib/agent/view-model';
import { useReveal } from '@/lib/voice/session';
import type { RevealStore } from '@/lib/voice/store';
import { latestAnnouncement } from './announce';
import { useCountdown } from './useCountdown';

type Item<K extends TranscriptItem['kind']> = Extract<TranscriptItem, { kind: K }>;

const INTERRUPTED = ' — interrupted';

function bubbleStyle(tone: 'user' | 'agent' | 'tool' | 'action' | 'error' | 'info') {
  switch (tone) {
    case 'user':
      return { borderColor: 'rgba(6,182,212,0.3)', background: 'rgba(6,182,212,0.08)', color: 'var(--text-primary)' };
    case 'tool':
      return { borderColor: 'rgba(168,85,247,0.3)', background: 'rgba(168,85,247,0.08)', color: 'rgb(192,132,252)' };
    case 'action':
      return { borderColor: 'rgba(34,197,94,0.4)', background: 'rgba(34,197,94,0.1)', color: 'rgb(74,222,128)' };
    case 'error':
      return { borderColor: 'rgba(239,68,68,0.4)', background: 'rgba(239,68,68,0.08)', color: 'rgb(252,165,165)' };
    case 'info':
      return { borderColor: 'var(--border-subtle)', background: 'transparent', color: 'var(--text-muted)' };
    default:
      return { borderColor: 'var(--border-subtle)', background: 'var(--bg-elevated)', color: 'var(--text-primary)' };
  }
}

function UserBubble({ item }: { item: Item<'user'> }) {
  return (
    <div className="flex justify-end">
      <div
        className="max-w-[85%] px-3 py-1.5 rounded-2xl text-sm border"
        style={{ ...bubbleStyle('user'), opacity: item.interim ? 0.75 : 1, transition: 'opacity 0.2s ease' }}
        data-voice-item="user"
        data-interim={item.interim ? 'true' : 'false'}
      >
        <p className={`leading-relaxed whitespace-pre-wrap ${item.interim ? 'italic' : ''}`} style={item.interim ? { color: 'rgba(103,232,249,0.85)' } : undefined}>
          <span data-testid="user-text">{item.text}</span>
          {item.interim && !/[.!?…]\s*$/.test(item.text) && <span aria-hidden="true">…</span>}
        </p>
      </div>
    </div>
  );
}

/** Agent text, shown only as far as the voice has got. No reveal entry = not spoken (history, typed while paused). */
function AgentCaption({ item, reveals }: { item: Item<'assistant'>; reveals: RevealStore }) {
  const reveal = useReveal(reveals, item.id);
  const full = !reveal || reveal.status === 'done';
  const shown = full ? item.text : item.text.slice(0, reveal.chars);
  if (!shown.trim()) return null; // nothing spoken yet (or interrupted before the first word)
  const interrupted = reveal?.status === 'interrupted';
  return (
    <div className="flex justify-start">
      <div
        className="max-w-[85%] px-3 py-1.5 rounded-2xl text-sm border"
        style={bubbleStyle('agent')}
        data-voice-item="assistant"
        data-item-id={item.id}
        data-reveal={reveal?.status ?? 'static'}
      >
        <p className="leading-relaxed whitespace-pre-wrap">
          <span data-testid="caption-text">{shown}</span>
          {interrupted && (
            <span className="italic" style={{ color: 'var(--text-muted)' }} data-testid="caption-interrupted">
              {INTERRUPTED}
            </span>
          )}
        </p>
      </div>
    </div>
  );
}

function ReadingPart({ id, index, text, reveals, showDone }: { id: string; index: number; text: string; reveals: RevealStore; showDone: boolean }) {
  const reveal = useReveal(reveals, captionKey(id, index));
  if (!reveal || reveal.status === 'pending') return null;
  if (reveal.status === 'done' && !showDone) return null;
  const shown = reveal.status === 'done' ? text : text.slice(0, reveal.chars);
  if (!shown.trim()) return null;
  const current = reveal.status === 'speaking';
  return (
    <p
      className="text-sm leading-relaxed whitespace-pre-wrap pl-2.5"
      style={{ borderLeft: `2px solid ${current ? 'rgb(168,85,247)' : 'var(--border-subtle)'}`, color: current ? 'var(--text-primary)' : 'var(--text-secondary)' }}
      data-reading-part={index}
      data-reveal={reveal.status}
    >
      {shown}
      {reveal.status === 'interrupted' && <span className="italic" style={{ color: 'var(--text-muted)' }}>{INTERRUPTED}</span>}
    </p>
  );
}

/** "Reading" block: verbatim email / draft text, one paragraph at a time, in step with the audio. */
function ReadingBlock({ item, reveals }: { item: Item<'reading'>; reveals: RevealStore }) {
  // Everything read so far stays in view (dimmed) so the eye can follow; the header collapses it to the current paragraph.
  const [expanded, setExpanded] = useState(true);
  // One string describing every paragraph's status keeps this block in step without re-rendering per word.
  const signature = useSyncExternalStore(
    reveals.subscribe,
    () =>
      item.parts
        .map((_, i) => {
          const reveal = reveals.get(captionKey(item.id, i));
          if (!reveal) return 'pending';
          // 'cut' = interrupted before the first word of this paragraph: nothing of it to show.
          return reveal.status === 'interrupted' && reveal.chars === 0 ? 'cut' : reveal.status;
        })
        .join(','),
    () => '',
  );
  const statuses = signature ? signature.split(',') : [];
  const done = statuses.filter((s) => s === 'done').length;
  const speaking = statuses.indexOf('speaking');
  const partial = statuses.includes('interrupted');
  const interrupted = partial || statuses.includes('cut');
  // A long message is read in batches ("say 'keep reading' for the rest"): a later batch starts at ref.part, not at 1.
  const first = item.firstPart ?? 0;
  const total = Math.max(item.total ?? 0, first + item.parts.length);
  const finished = !interrupted && speaking < 0 && done > 0 && done === item.parts.length;
  if (speaking < 0 && done === 0 && !partial) return null; // nothing of it has been heard
  const title = item.source === 'draft' ? 'Reading your draft' : `Reading${item.label ? ` · ${item.label}` : ''}`;
  const whole = first === 0 && item.parts.length >= total;
  const progress = finished
    ? whole
      ? `${total} ${total === 1 ? 'paragraph' : 'paragraphs'}`
      : `${first + done} of ${total}`
    : interrupted
      ? `stopped at ${first + Math.max(1, done + (partial ? 1 : 0))} of ${total}`
      : `${first + Math.max(done, speaking) + 1} of ${total}`;
  return (
    <div className="flex justify-start">
      <section className="max-w-[92%] w-full rounded-xl px-3 py-2 space-y-1.5" style={{ background: 'rgba(168,85,247,0.06)', border: '1px solid rgba(168,85,247,0.2)' }} data-voice-item="reading" aria-label={title}>
        <button type="button" onClick={() => setExpanded((v) => !v)} className="w-full flex items-center gap-2 text-left" title={expanded ? 'Show only the current paragraph' : 'Show everything read so far'}>
          <BookOpen className="w-3.5 h-3.5 flex-shrink-0 text-purple-400" />
          <span className="text-[11px] font-medium uppercase tracking-wide truncate" style={{ color: 'var(--text-secondary)' }}>
            {finished ? title.replace(/^Reading/, 'Read') : title}
          </span>
          <span className="text-[11px] ml-auto flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{progress}</span>
        </button>
        {item.parts.map((text, i) => (
          <ReadingPart key={i} id={item.id} index={i} text={text} reveals={reveals} showDone={expanded} />
        ))}
      </section>
    </div>
  );
}

function ToolChip({ item }: { item: Item<'tool'> }) {
  const failed = item.status === 'failed';
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] px-3 py-1 rounded-full text-xs border flex items-center gap-1.5" style={bubbleStyle(failed ? 'error' : 'tool')} data-voice-item="tool" data-status={item.status}>
        {item.status === 'running' && <Loader2 className="w-3 h-3 animate-spin flex-shrink-0" />}
        {item.status === 'done' && <Check className="w-3 h-3 flex-shrink-0" />}
        {failed && <X className="w-3 h-3 flex-shrink-0" />}
        {item.status === 'cancelled' && <Square className="w-2.5 h-2.5 flex-shrink-0" />}
        <span className="truncate">
          {item.label}
          {item.status === 'cancelled' && ' — interrupted'}
        </span>
      </div>
    </div>
  );
}

/** A named receipt ("Archived — Klarna: 'Use Klarna everywhere'") with Undo while the window is open. */
function ActionReceipt({ item, undoable, onUndo }: { item: Item<'action'>; undoable: boolean; onUndo?: () => void }) {
  const seconds = useCountdown(undoable ? item.undoUntil : null);
  return (
    <div className="flex justify-start">
      <div className="max-w-[92%] px-3 py-1.5 rounded-2xl text-sm border flex items-center gap-2" style={bubbleStyle('action')} data-voice-item="action">
        <Check className="w-3.5 h-3.5 flex-shrink-0" />
        <span className="leading-snug">
          {item.label}
          {item.undone && <span style={{ color: 'var(--text-muted)' }}> (undone)</span>}
        </span>
        {undoable && seconds > 0 && !item.undone && onUndo && (
          <button onClick={onUndo} className="ml-1 flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium flex-shrink-0" style={{ color: 'rgb(251,191,36)', border: '1px solid rgba(251,191,36,0.4)' }}>
            <RotateCcw className="w-3 h-3" /> Undo {seconds}s
          </button>
        )}
      </div>
    </div>
  );
}

function ContextDivider({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 py-1 w-full" data-voice-item="context">
      <div className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
      <div className="flex items-center gap-1.5 px-3 py-1 rounded-full" style={{ background: 'rgba(168,85,247,0.1)', border: '1px solid rgba(168,85,247,0.2)' }}>
        <ArrowRight className="w-3 h-3 text-purple-400" />
        <span className="text-xs text-purple-300 truncate max-w-[220px]">{text}</span>
      </div>
      <div className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
    </div>
  );
}

function Plain({ text, tone, kind }: { text: string; tone: 'agent' | 'action' | 'error' | 'info'; kind: string }) {
  return (
    <div className="flex justify-start">
      <div className={`max-w-[85%] px-3 py-1.5 rounded-2xl border ${tone === 'info' ? 'text-xs' : 'text-sm'}`} style={bubbleStyle(tone)} data-voice-item={kind}>
        <p className="leading-relaxed whitespace-pre-wrap">{text}</p>
      </div>
    </div>
  );
}

export interface VoiceTranscriptProps {
  items: TranscriptItem[];
  reveals: RevealStore;
  /** Items before this index come from an earlier visit (dimmed, under a "Now" divider). */
  historyCount?: number;
  /** The action whose undo window is open (only its receipt shows Undo). */
  lastAction?: { label: string; undoUntil: number } | null;
  onUndoAction?: () => void;
  onOpenThread?: (threadId: string) => void;
}

function TranscriptRow({ item, reveals, lastAction, onUndoAction, onOpenThread }: Omit<VoiceTranscriptProps, 'items' | 'historyCount'> & { item: TranscriptItem }) {
  switch (item.kind) {
    case 'user':
      return <UserBubble item={item} />;
    case 'assistant':
      return <AgentCaption item={item} reveals={reveals} />;
    case 'reading':
      return <ReadingBlock item={item} reveals={reveals} />;
    case 'tool':
      return <ToolChip item={item} />;
    case 'action':
      return <ActionReceipt item={item} undoable={!!lastAction && lastAction.label === item.label && lastAction.undoUntil === item.undoUntil} onUndo={onUndoAction} />;
    case 'sent':
      return <Plain text={`Sent • ${item.to.join(', ')}`} tone="action" kind="sent" />;
    case 'summary':
      return <Plain text={item.text} tone="agent" kind="summary" />;
    case 'notice':
      return <Plain text={item.text} tone={item.level === 'error' ? 'error' : 'info'} kind={item.level === 'error' ? 'error' : 'notice'} />;
    case 'context':
      return <ContextDivider text={item.text} />;
    case 'brief':
      return <div className="max-w-[92%]"><AgentBriefCard brief={item.brief} onOpenThread={onOpenThread} /></div>;
    case 'waiting_on':
      return <div className="max-w-[92%]"><AgentWaitingOnCard items={item.items} onOpenThread={onOpenThread} /></div>;
    default:
      return null;
  }
}

/**
 * The only live region of the transcript: the newest FINAL item that the voice
 * is not already saying (a receipt, a notice, a typed reply). Interim words and
 * word-by-word captions never reach it.
 */
function Announcer({ items, reveals, from }: { items: TranscriptItem[]; reveals: RevealStore; from: number }) {
  const latest = latestAnnouncement(items, from, (id) => reveals.get(id) !== undefined);
  return (
    <div className="sr-only" aria-live="polite" aria-atomic="true" data-testid="voice-announcer" data-item-id={latest?.id}>
      {latest?.text ?? ''}
    </div>
  );
}

function VoiceTranscriptImpl({ items, reveals, historyCount = 0, lastAction, onUndoAction, onOpenThread }: VoiceTranscriptProps) {
  const dividerAt = historyCount > 0 && items.length > historyCount ? historyCount : -1;
  return (
    <>
    <Announcer items={items} reveals={reveals} from={historyCount} />
    <div className="space-y-2.5" role="log" aria-live="off" data-testid="voice-transcript">
      {items.map((item, index) => (
        <div key={item.id} className={`empty:hidden ${dividerAt > 0 && index < dividerAt ? 'opacity-60' : ''}`}>
          {index === dividerAt && (
            <div className="flex items-center gap-3 py-1.5 w-full mb-2">
              <div className="h-px flex-1" style={{ background: 'var(--border-subtle)', opacity: 0.5 }} />
              <span className="text-[11px] font-medium px-2" style={{ color: 'var(--text-muted)', opacity: 0.7 }}>Now</span>
              <div className="h-px flex-1" style={{ background: 'var(--border-subtle)', opacity: 0.5 }} />
            </div>
          )}
          <TranscriptRow item={item} reveals={reveals} lastAction={lastAction} onUndoAction={onUndoAction} onOpenThread={onOpenThread} />
        </div>
      ))}
    </div>
    </>
  );
}

export const VoiceTranscript = memo(VoiceTranscriptImpl);

/** Three pulsing dots while the agent is thinking and nothing is on screen for it yet. */
export function ThinkingDots() {
  return (
    <div className="flex justify-start" data-testid="voice-thinking">
      <div className="px-3.5 py-2.5 rounded-2xl border flex items-center gap-1.5" style={{ borderColor: 'rgba(168,85,247,0.2)', background: 'rgba(168,85,247,0.06)' }}>
        {[0, 1, 2].map((i) => (
          <span key={i} className="w-1.5 h-1.5 rounded-full animate-pulse" style={{ background: 'rgb(192,132,252)', animationDelay: `${i * 0.2}s` }} />
        ))}
      </div>
    </div>
  );
}
