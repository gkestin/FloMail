/**
 * Request parsing shared by the /api/agent/* routes.
 */
import 'server-only';
import type { EmailDraft } from '@/types';
import { HttpError } from '@/lib/server/auth';
import { isValidSessionId } from './session';
import type { AgentMode, MailFolderId, SessionFocus } from './types';

const FOLDERS: MailFolderId[] = ['inbox', 'sent', 'drafts', 'snoozed', 'starred', 'spam', 'all', 'archive'];
const MAX_TEXT_CHARS = 8000;
const MAX_QUEUE = 500;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function requireSessionId(value: unknown): string {
  if (!isValidSessionId(value)) throw new HttpError(400, 'sessionId must look like thread:{id}, compose:{id} or voice:{id}');
  return value;
}

export function parseMode(value: unknown, fallback: AgentMode = 'text'): AgentMode {
  return value === 'voice' || value === 'text' ? value : fallback;
}

/**
 * False for turns that carry no words: ASR sometimes delivers "..." or lone
 * punctuation for a full sentence. Such a turn must not run the loop (it would
 * act on nothing) nor enter the history.
 */
export function isMeaningfulUtterance(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** What the agent says back to a wordless turn. */
export const DIDNT_CATCH_THAT = "Sorry, I didn't catch that — say it again?";

export function requireText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'text is required');
  return value.trim().slice(0, MAX_TEXT_CHARS);
}

export function parseTz(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

function stringList(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === 'string').slice(0, max);
}

export function parseFocusPatch(value: unknown): Partial<SessionFocus> | undefined {
  if (value === undefined || value === null) return undefined;
  const f = asRecord(value);
  const patch: Partial<SessionFocus> = {};
  if (typeof f.folder === 'string' && (FOLDERS as string[]).includes(f.folder)) patch.folder = f.folder as MailFolderId;
  if ('threadId' in f) patch.threadId = typeof f.threadId === 'string' && f.threadId ? f.threadId : undefined;
  const queue = stringList(f.queue, MAX_QUEUE);
  if (queue) patch.queue = queue;
  if (typeof f.index === 'number' && Number.isInteger(f.index)) patch.index = f.index;
  if (f.queueSource === 'folder' || f.queueSource === 'priority') patch.queueSource = f.queueSource;
  return patch;
}

function optionalStringList(value: unknown): string[] | undefined {
  const list = stringList(value, 50);
  return list && list.length ? list : undefined;
}

/** Accepts the DraftCard's EmailDraft; `null` clears the draft; `undefined` = untouched. */
export function parseDraftPatch(value: unknown): EmailDraft | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const d = asRecord(value);
  const type = d.type === 'reply' || d.type === 'forward' || d.type === 'new' ? d.type : 'new';
  return {
    threadId: typeof d.threadId === 'string' ? d.threadId : undefined,
    to: stringList(d.to, 50) || [],
    cc: optionalStringList(d.cc),
    bcc: optionalStringList(d.bcc),
    subject: typeof d.subject === 'string' ? d.subject : '',
    body: typeof d.body === 'string' ? d.body : '',
    quotedContent: typeof d.quotedContent === 'string' ? d.quotedContent : undefined,
    type,
    inReplyTo: typeof d.inReplyTo === 'string' ? d.inReplyTo : undefined,
    references: typeof d.references === 'string' ? d.references : undefined,
    attachments: Array.isArray(d.attachments) ? (d.attachments as EmailDraft['attachments']) : undefined,
    gmailDraftId: typeof d.gmailDraftId === 'string' ? d.gmailDraftId : undefined,
  };
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return asRecord(await req.json());
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}
