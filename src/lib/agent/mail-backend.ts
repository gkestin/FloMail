/**
 * The ONE door to the user's mail for agent tools (docs/VOICE-TOOLS.md §3.7):
 * search, headers, threads, label changes, drafts. v1 is Gmail REST (thin
 * wrappers over lib/gmail.ts and intelligence/gmail-lite.ts, so behaviour is
 * unchanged); the reported 2027-02-01 rule (agents through Google Workspace MCP)
 * would swap in a Gmail-MCP backend behind the same interface. Tools take it
 * from `ctx.mail` (mailOf) and never import lib/gmail.ts themselves; tests
 * inject a fake with realistic latencies (scripts/brain-tools).
 */
import type { EmailDraft, EmailThread } from '@/types';
import {
  archiveThread,
  clearUnsnoozedLabel,
  createGmailDraft,
  deleteGmailDraft,
  fetchThread,
  getAttachment,
  getDraftAttachmentRefs,
  getDraftForThread,
  moveToInbox,
  starThread,
  unstarThread,
  updateGmailDraft,
  type FullGmailDraft,
} from '@/lib/gmail';
import { fetchMessageMeta, fetchThreadMeta, listLabels, listMessagesPage, modifyThreadLabels, type MessageMeta, type ThreadMeta } from '@/lib/intelligence/gmail-lite';
import type { AgentContext } from './types';

export type { FullGmailDraft };

export interface MailSearchPage {
  /** Matching messages, newest first (the user describes a message, not a thread). */
  messages: { id: string; threadId: string }[];
  nextPageToken?: string;
  /** Gmail's estimate of all matches. */
  estimate: number;
}

export interface MailLabel {
  id: string;
  name: string;
  type?: string;
}

export interface MailBackend {
  readonly kind: string;
  search(q: string, options?: { max?: number; pageToken?: string; signal?: AbortSignal }): Promise<MailSearchPage>;
  /** Headers of whole threads (format=metadata, no bodies) — in the order asked, in parallel. */
  threadHeaders(threadIds: readonly string[], signal?: AbortSignal): Promise<ThreadMeta[]>;
  /** Headers of single messages (format=metadata), in parallel. */
  messageHeaders(messageIds: readonly string[], signal?: AbortSignal): Promise<MessageMeta[]>;
  getThread(threadId: string, signal?: AbortSignal): Promise<EmailThread | null>;
  modify(threadId: string, change: { add?: string[]; remove?: string[] }): Promise<void>;
  archive(threadId: string): Promise<void>;
  moveToInbox(threadId: string): Promise<void>;
  star(threadId: string): Promise<void>;
  unstar(threadId: string): Promise<void>;
  labels(signal?: AbortSignal): Promise<MailLabel[]>;
  clearUnsnoozedLabel(threadId: string): Promise<void>;
  drafts: {
    create(draft: EmailDraft): Promise<string>;
    update(draftId: string, draft: EmailDraft): Promise<string>;
    remove(draftId: string): Promise<void>;
    forThread(threadId: string): Promise<FullGmailDraft | null>;
    attachmentRefs(draftId: string): ReturnType<typeof getDraftAttachmentRefs>;
    attachment(messageId: string, attachmentId: string): Promise<string>;
  };
}

/** Gmail REST with the user's token. */
export function restMailBackend(accessToken: string): MailBackend {
  return {
    kind: 'rest',
    async search(q, options = {}) {
      const page = await listMessagesPage(accessToken, { q, maxResults: options.max, pageToken: options.pageToken, signal: options.signal });
      return { messages: page.messages, nextPageToken: page.nextPageToken, estimate: page.resultSizeEstimate };
    },
    threadHeaders: (ids, signal) => Promise.all(ids.map((id) => fetchThreadMeta(accessToken, id, signal))),
    messageHeaders: (ids) => Promise.all(ids.map((id) => fetchMessageMeta(accessToken, id))),
    getThread: async (threadId) => fetchThread(accessToken, threadId),
    modify: (threadId, change) => modifyThreadLabels(accessToken, threadId, { addLabelIds: change.add, removeLabelIds: change.remove }),
    archive: (id) => archiveThread(accessToken, id),
    moveToInbox: (id) => moveToInbox(accessToken, id),
    star: (id) => starThread(accessToken, id),
    unstar: (id) => unstarThread(accessToken, id),
    labels: (signal) => listLabels(accessToken, signal),
    clearUnsnoozedLabel: (id) => clearUnsnoozedLabel(accessToken, id),
    drafts: {
      create: (draft) => createGmailDraft(accessToken, draft),
      update: (id, draft) => updateGmailDraft(accessToken, id, draft),
      remove: (id) => deleteGmailDraft(accessToken, id),
      forThread: (threadId) => getDraftForThread(accessToken, threadId),
      attachmentRefs: (id) => getDraftAttachmentRefs(accessToken, id),
      attachment: (messageId, attachmentId) => getAttachment(accessToken, messageId, attachmentId),
    },
  };
}

const fallback = new WeakMap<AgentContext, MailBackend>();

/** The context's backend (REST with its token when none was injected). */
export function mailOf(ctx: Pick<AgentContext, 'accessToken' | 'mail'> & object): MailBackend {
  if (ctx.mail) return ctx.mail;
  let m = fallback.get(ctx as AgentContext);
  if (!m) {
    m = restMailBackend(ctx.accessToken);
    fallback.set(ctx as AgentContext, m);
  }
  return m;
}
