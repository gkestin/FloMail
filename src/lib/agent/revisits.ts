/**
 * Which emails were already introduced in this session (VOICE-UX-V2 §12.7.5, contract C0.2): an
 * arrival at one of them, unchanged since (same newest message), is a REVISIT — never introduced
 * again (speech-policy.ts revisitLine: one short canned line in Full, nothing in Brief). A new
 * message in the thread makes it new again. Pure; the list lives in the session (≤ 100, newest last).
 */
import type { EmailThread } from '@/types';
import { sentMessages } from './text';
import type { AgentSession } from './types';

export const MAX_INTRODUCED = 100;

function newestMessageId(thread: Pick<EmailThread, 'messages'>): string | undefined {
  const messages = sentMessages(thread);
  return messages[messages.length - 1]?.id;
}

/** The email was introduced in this session at the message that is still its newest. */
export function isRevisit(session: Pick<AgentSession, 'introduced'>, thread: Pick<EmailThread, 'id' | 'messages'>): boolean {
  const messageId = newestMessageId(thread);
  return !!messageId && !!session.introduced?.some((e) => e.threadId === thread.id && e.messageId === messageId);
}

/** The list with `thread` introduced now (moved to the end, capped). */
export function withIntroduced(list: AgentSession['introduced'], thread: Pick<EmailThread, 'id' | 'messages'>): NonNullable<AgentSession['introduced']> {
  const messageId = newestMessageId(thread);
  const rest = (list || []).filter((e) => e.threadId !== thread.id);
  return messageId ? [...rest, { threadId: thread.id, messageId }].slice(-MAX_INTRODUCED) : rest;
}
