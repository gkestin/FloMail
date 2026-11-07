/**
 * What of a draft may live in the session document. Attachment bytes (base64
 * `data`, up to 25 MB) must never be stored there: a Firestore document is
 * capped at 1 MiB and the Gmail draft already holds the bytes once
 * syncGmailDraft has run. Pure (no I/O) so scripts/test-brain.mjs can check it.
 */
import type { DraftAttachment, EmailDraft } from '@/types';

export function stripAttachmentData(attachments: DraftAttachment[] | undefined): DraftAttachment[] | undefined {
  if (!attachments?.length) return attachments;
  return attachments.map((a) => {
    if (a.data === undefined) return a;
    const rest: DraftAttachment = { ...a };
    delete rest.data;
    return rest;
  });
}

/** Returns a copy of the draft safe to persist (metadata only for attachments). */
export function draftForStorage(draft: EmailDraft): EmailDraft {
  if (!draft.attachments?.length) return draft;
  return { ...draft, attachments: stripAttachmentData(draft.attachments) };
}

/** True when an attachment's bytes must be fetched (from the original message or the saved Gmail draft) before upload. */
export function needsAttachmentFetch(a: DraftAttachment): boolean {
  return !a.data && !!a.messageId && !!a.attachmentId;
}

export interface AttachmentRef {
  messageId: string;
  attachmentId: string;
  filename: string;
  size: number;
}

/**
 * After a Gmail draft save: point every attachment at the part inside the saved
 * draft message so the bytes can be dropped from the session and re-fetched on
 * the next rebuild. Matched by filename (first unmatched part wins).
 */
export function attachRefsFromGmailDraft(attachments: DraftAttachment[] | undefined, refs: AttachmentRef[]): DraftAttachment[] | undefined {
  if (!attachments?.length || !refs.length) return attachments;
  const pool = [...refs];
  return attachments.map((a) => {
    const idx = pool.findIndex((r) => r.filename === a.filename);
    if (idx === -1) return a;
    const [ref] = pool.splice(idx, 1);
    return { ...a, messageId: ref.messageId, attachmentId: ref.attachmentId };
  });
}
