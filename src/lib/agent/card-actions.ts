/**
 * Card actions (taps and keys on a voice card, docs/VOICE-UX.md §16.6a): each
 * arrives as a `card_action` event turn through /api/agent/turn, under the
 * session lock, and runs the SAME tool as the spoken command — on the card's
 * explicit thread, even when that is no longer the focus (the speech then names
 * the email). Pure: the mapping both ways (card → tool call, failed tool call →
 * the card action that retries it) and the words for a failure.
 */
import type { CardAction } from '@/lib/voice/contract';
import { isSnoozeOptionId } from '@/lib/snooze-options';
import type { CardActionKind } from './types';

export interface CardCall {
  tool: string;
  args: Record<string, unknown>;
}

const THREAD_TOOLS: Partial<Record<CardActionKind, string>> = {
  archive: 'archive_email',
  star: 'star_email',
  unstar: 'unstar_email',
  move_to_inbox: 'move_to_inbox',
};

/** The tool call a card action runs, or why it cannot run. */
export function cardCall(action: CardAction): CardCall | { error: string } {
  const threadId = action.threadId;
  const direct = THREAD_TOOLS[action.kind];
  if (direct) return { tool: direct, args: { thread_id: threadId } };
  switch (action.kind) {
    case 'snooze':
      if (!isSnoozeOptionId(action.option)) return { error: 'Pick a time to snooze it until.' };
      if (action.option === 'custom' && !action.customDate) return { error: 'Pick a date to snooze it until.' };
      return { tool: 'snooze_email', args: { thread_id: threadId, snooze_until: action.option, ...(action.customDate ? { custom_date: action.customDate } : {}) } };
    case 'skip':
      return { tool: 'go_to_next_email', args: { from_thread: threadId } };
    case 'previous':
      return { tool: 'go_to_previous_email', args: { from_thread: threadId } };
    case 'read':
      return { tool: 'read_email_aloud', args: { thread_id: threadId, which: 'latest' } };
    case 'read_draft':
      return { tool: 'read_draft_aloud', args: { read: true } };
    case 'undo':
      return { tool: 'undo_last_action', args: action.undoId ? { undo_id: action.undoId } : {} };
    case 'send':
      // A tap on Send is the user's own decision: the turn opens the send gate for it (loop.ts runReflexTurn).
      return { tool: 'send_email', args: { confirm: 'confirmed' } };
    case 'discard_draft':
      return { tool: 'discard_draft', args: {} };
    case 'open_result':
      return action.ref ? { tool: 'open_ref', args: { ref: action.ref, ...(action.resultsId ? { results_id: action.resultsId } : {}) } } : { error: 'Which one?' };
    case 'results_more':
      return { tool: 'results_more', args: action.resultsId ? { results_id: action.resultsId } : {} };
    case 'close_results':
      return { tool: 'close_results', args: action.resultsId ? { results_id: action.resultsId } : {} };
    case 'back':
      return { tool: 'go_back', args: {} };
    case 'archive_rows':
      return action.refs?.length ? { tool: 'archive_rows', args: { refs: action.refs, ...(action.resultsId ? { results_id: action.resultsId } : {}) } } : { error: 'Which ones?' };
    case 'follow_up':
      if (!action.threadId) return { error: 'Which email?' };
      return { tool: 'follow_up_email', args: { thread_id: action.threadId, ...(action.option === 'custom' && action.customDate ? { custom_date: action.customDate } : isSnoozeOptionId(action.option) ? { option: action.option } : {}) } };
    case 'unsubscribe':
      // A tap is the user's own decision (no T5 gate for card actions).
      return action.threadId ? { tool: 'unsubscribe_email', args: { thread_id: action.threadId } } : { error: 'Which email?' };
    default:
      return { error: 'That button does nothing here.' };
  }
}

interface Retryable {
  kind: CardActionKind;
  /** Infinitive for "Couldn't archive Parth's email". */
  verb: string;
  /** What state things are in after the failure. */
  state: string;
}

const RETRYABLE: Record<string, Retryable> = {
  archive_email: { kind: 'archive', verb: 'archive', state: 'still in your inbox' },
  star_email: { kind: 'star', verb: 'star', state: 'still not starred' },
  unstar_email: { kind: 'unstar', verb: 'unstar', state: 'still starred' },
  move_to_inbox: { kind: 'move_to_inbox', verb: 'move', state: 'still archived' },
  snooze_email: { kind: 'snooze', verb: 'snooze', state: 'still in your inbox' },
};

/** Words for a failed card-able action, or undefined when the tool is not one. */
export function failureWords(tool: string): Pick<Retryable, 'verb' | 'state'> | undefined {
  return RETRYABLE[tool];
}

/** The card action that repeats a failed tool call on `threadId` (always marked as a retry). */
export function retryFor(tool: string, args: Record<string, unknown>, threadId: string | null): CardAction | undefined {
  const r = RETRYABLE[tool];
  if (!r || !threadId) return undefined;
  const action: CardAction = { kind: r.kind, threadId, retry: true };
  if (r.kind === 'snooze' && isSnoozeOptionId(args.snooze_until)) {
    action.option = args.snooze_until;
    if (typeof args.custom_date === 'string') action.customDate = args.custom_date;
  }
  return action;
}

/** What the card action turn records as the user's part (no mail text: ids and the button only). */
export function cardNote(action: CardAction): string {
  const extra = action.kind === 'snooze' && action.option ? ` (${action.option})` : '';
  const where = action.threadId ? ` on the card of thread ${action.threadId}` : action.ref ? ` (${action.ref})` : action.refs?.length ? ` (${action.refs.join(', ')})` : '';
  return `[The user pressed ${action.kind.replace(/_/g, ' ')}${extra}${where}${action.retry ? ' — a retry' : ''}.]`;
}
