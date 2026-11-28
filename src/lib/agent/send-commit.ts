/**
 * Undo-send commit path shared by the client (`POST /api/agent/commit-send`),
 * the cron sweeper (jobs/pending-sends.ts) and SPA unload beacons — plus the
 * matching cancel primitive used by undo_send.
 *
 * Invariants:
 * - The Gmail draft is never deleted up front. Commit sends it with
 *   drafts.send (atomic send + delete). A 404 means it was already sent
 *   (duplicate commit) and counts as success.
 * - Commit and cancel are atomic against each other: commit first CLAIMS the
 *   pending send in a Firestore transaction (`pendingSend.committing = true`);
 *   cancel runs its own transaction and refuses once the claim exists. A
 *   spoken "undo" that lands after the claim is told the email already went out.
 * - A failed commit (network blip, 429, token mint) is retried across sweeper
 *   runs up to MAX_COMMIT_ATTEMPTS; only then is the send abandoned, the draft
 *   put back on screen and the user told exactly where things stand.
 */
import 'server-only';
import { FieldValue } from 'firebase-admin/firestore';
import { getDraftById, sendGmailDraft, verifySentSince } from '@/lib/gmail';
import { adminAuth } from '@/lib/server/firebase-admin';
import { getAccessTokenForUser } from '@/lib/server/google-tokens';
import { deleteSessionFields, replaceSessionFields, sessionRef } from './session';
import { writeFollowUp } from './follow-ups';
import type { EmailDraft } from '@/types';
import type { LedgerEntry, PendingSend, UIEvent } from './types';

export const MAX_COMMIT_ATTEMPTS = 5;
/** A claim older than this is considered abandoned (process died mid-send) and may be re-claimed. */
export const CLAIM_STALE_MS = 2 * 60 * 1000;
/** Delay before the sweeper retries a failed commit. */
export const RETRY_DELAY_MS = 15_000;

export type CommitOutcome =
  | { status: 'sent'; pending: PendingSend }
  /** drafts.send said the draft was gone AND a sent copy was verified in Gmail. */
  | { status: 'already_gone'; pending: PendingSend }
  | { status: 'none' }
  | { status: 'not_due'; commitAt: number }
  | { status: 'in_progress'; pending: PendingSend }
  | { status: 'retrying'; pending: PendingSend; attempts: number; error: string }
  | { status: 'failed'; pending: PendingSend; error: string };

export type CancelOutcome = 'cancelled' | 'gone' | 'committing';

export interface CommitOptions {
  /** Commit even if commitAt is in the future (client "send now" after the countdown). */
  force?: boolean;
  /** Where to deliver the UI events of the commit (none are written anywhere else). */
  emit?: (event: UIEvent) => void;
  now?: number;
  /** The user's address (for sent-verification); looked up from Firebase Auth when omitted. */
  userEmail?: string;
}

interface Claim {
  pending: PendingSend;
  ledger: LedgerEntry[];
  draft?: EmailDraft;
  pendingContext: string[];
}

const emailCache = new Map<string, string>();

async function userEmailFor(uid: string, opts: { userEmail?: string }): Promise<string> {
  if (opts.userEmail) return opts.userEmail;
  const hit = emailCache.get(uid);
  if (hit) return hit;
  const record = await adminAuth().getUser(uid);
  const email = record.email || '';
  if (email) emailCache.set(uid, email);
  return email;
}

type ClaimResult =
  | { kind: 'claimed'; claim: Claim }
  | { kind: 'none' }
  | { kind: 'not_due'; commitAt: number }
  | { kind: 'in_progress'; pending: PendingSend };

function ledgerEntry(pending: PendingSend, now: number): LedgerEntry {
  return {
    at: now,
    kind: 'send',
    label: `Sent email to ${pending.to.join(', ')} re '${pending.subject}'`,
    threadId: pending.threadId,
  };
}

/**
 * Hands a UI event to the caller, if it is listening. There is no out-of-band
 * relay any more (voice v3 removed the Firestore `events` stream): the client
 * that commits gets the outcome as the HTTP response of /api/agent/commit-send,
 * and a commit by the cron sweeper is visible in the session document
 * (pendingSend gone, ledger line added) the next time the client reads it.
 */
async function publish(_uid: string, _sessionId: string, event: UIEvent, opts: CommitOptions): Promise<void> {
  opts.emit?.(event);
}

/** Transaction: take the pendingSend for sending unless it is gone, not due, or already claimed. */
async function claimPendingSend(uid: string, sessionId: string, opts: CommitOptions, now: number): Promise<ClaimResult> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const pending = snap.get('pendingSend') as PendingSend | undefined;
    if (!snap.exists || !pending) return { kind: 'none' };
    if (!opts.force && pending.commitAt > now) return { kind: 'not_due', commitAt: pending.commitAt };
    if (pending.committing && now - (pending.committingAt || 0) < CLAIM_STALE_MS) return { kind: 'in_progress', pending };
    tx.update(ref, { 'pendingSend.committing': true, 'pendingSend.committingAt': now, updatedAt: now });
    const claim: Claim = {
      pending: { ...pending, committing: true, committingAt: now },
      ledger: (snap.get('ledger') as LedgerEntry[] | undefined) || [],
      draft: snap.get('draft') as EmailDraft | undefined,
      pendingContext: (snap.get('pendingContext') as string[] | undefined) || [],
    };
    return { kind: 'claimed', claim };
  });
}

export interface CancelResult {
  outcome: CancelOutcome;
  /** The send that was cancelled (or is being sent). */
  pending?: PendingSend;
  /** The draft stored with it, to put back on screen. */
  draft?: EmailDraft;
}

/**
 * Transaction: remove the pendingSend unless it is gone or already being sent.
 * The ONLY authority on "too late" — never the clock. Appends its ledger line
 * in the same write (arrayUnion: nothing another request logged is lost).
 */
export async function cancelPendingSendTx(uid: string, sessionId: string, now: number = Date.now()): Promise<CancelResult> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx): Promise<CancelResult> => {
    const snap = await tx.get(ref);
    const pending = snap.get('pendingSend') as PendingSend | undefined;
    if (!snap.exists || !pending) return { outcome: 'gone' };
    if (pending.committing && now - (pending.committingAt || 0) < CLAIM_STALE_MS) return { outcome: 'committing', pending };
    const entry: LedgerEntry = { at: now, kind: 'send', label: `Undid the send to ${pending.to.join(', ')}`, ...(pending.threadId ? { threadId: pending.threadId } : {}) };
    tx.update(ref, { pendingSend: FieldValue.delete(), ledger: FieldValue.arrayUnion(entry), updatedAt: now });
    return { outcome: 'cancelled', pending, draft: snap.get('draft') as EmailDraft | undefined };
  });
}

export type FollowUpOnSendOutcome = 'set' | 'gone' | 'committing';
/** What became of a send that is no longer pending, from the ledger: 'sent' only with its "Sent email" line. */
export type SendFate = 'sent' | 'stopped' | 'unknown';

/**
 * Transaction: sets (null = removes) the reminder riding on the pending send (§14.10). It
 * writes ONLY the `pendingSend.followUp` field, and only while that same send (`draftId`)
 * is pending and no committer holds it: a commit reads the reminder from its claim, so one
 * added after the claim would be lost — and writing the whole field back would wipe the
 * claim (an "undo" would then say "Stopped" while Gmail sends).
 */
export async function setPendingSendFollowUp(
  uid: string,
  sessionId: string,
  draftId: string,
  followUp: PendingSend['followUp'] | null,
  now: number = Date.now(),
  /** The send's createdAt: for 'gone', its ledger lines from then say whether it went out or was stopped. */
  since?: number,
): Promise<{ outcome: FollowUpOnSendOutcome; pending?: PendingSend; fate?: SendFate }> {
  const ref = sessionRef(uid, sessionId);
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const pending = snap.get('pendingSend') as PendingSend | undefined;
    if (!snap.exists || !pending || pending.draftId !== draftId) return { outcome: 'gone' as const, fate: sendFate((snap.exists && (snap.get('ledger') as LedgerEntry[] | undefined)) || [], since ?? 0) };
    if (pending.committing && now - (pending.committingAt || 0) < CLAIM_STALE_MS) return { outcome: 'committing' as const, pending };
    tx.update(ref, { 'pendingSend.followUp': followUp ? JSON.parse(JSON.stringify(followUp)) : FieldValue.delete(), updatedAt: now });
    const next: PendingSend = { ...pending };
    if (followUp) next.followUp = followUp;
    else delete next.followUp;
    return { outcome: 'set' as const, pending: next };
  });
}

/** The newest send line since `since`: "Sent email …" = it went out; "Undid the send …" = stopped; none = unknown (e.g. given up). */
export function sendFate(ledger: readonly LedgerEntry[], since: number): SendFate {
  const lines = ledger.filter((e) => e && e.kind === 'send' && e.at >= since).sort((a, b) => a.at - b.at);
  const last = lines[lines.length - 1];
  if (!last) return 'unknown';
  if (/^Sent email\b/.test(last.label)) return 'sent';
  if (/^Undid the send\b/.test(last.label)) return 'stopped';
  return 'unknown';
}

export interface UndoSendResult {
  /** 'sent' = there was nothing to cancel and the mail is verifiably out. */
  outcome: CancelOutcome | 'sent';
  ok: boolean;
  /** For the screen, in order: `send_cancelled`, then `draft` (the draft is back). */
  events: UIEvent[];
  /** For the model. */
  content: string;
  /** One short line the voice client can say as is. */
  spoken: string;
  draft?: EmailDraft;
}

export interface UndoSendOptions {
  userEmail?: string;
  /** A send this caller knew about (used only to check Sent when the document has none any more). */
  known?: PendingSend;
  now?: number;
}

/** The session lost its copy of the draft (it is still in Gmail): read it back by id and store it again. */
async function restoreDraft(uid: string, sessionId: string, pending: PendingSend): Promise<EmailDraft | undefined> {
  try {
    const found = await getDraftById(await getAccessTokenForUser(uid), pending.draftId);
    if (!found) return undefined;
    const draft: EmailDraft = {
      threadId: found.threadId ?? pending.threadId,
      to: found.to.length ? found.to : pending.to,
      cc: found.cc?.length ? found.cc : undefined,
      bcc: found.bcc?.length ? found.bcc : undefined,
      subject: found.subject || pending.subject,
      body: found.body,
      type: found.type,
      inReplyTo: found.inReplyTo,
      references: found.references,
      gmailDraftId: pending.draftId,
    };
    await replaceSessionFields(uid, sessionId, { draft });
    return draft;
  } catch (e) {
    console.error('[agent/send-commit] could not reload the draft after an undo', e instanceof Error ? e.message : e);
    return undefined;
  }
}

async function wasSent(uid: string, known: PendingSend, opts: UndoSendOptions): Promise<boolean> {
  try {
    return await verifySentSince({
      accessToken: await getAccessTokenForUser(uid),
      threadId: known.threadId,
      userEmail: await userEmailFor(uid, opts),
      sinceMs: known.createdAt,
      to: known.to,
      subject: known.subject,
    });
  } catch {
    return false;
  }
}

const NOTHING_WAITING: Pick<UndoSendResult, 'ok' | 'events' | 'content' | 'spoken'> = {
  ok: true,
  events: [],
  content: 'Nothing to undo: no send is waiting.',
  spoken: 'Nothing is waiting to send.',
};

/**
 * Undo-send for every caller: the undo_send tool, the reflex, and the client's
 * direct `POST /api/agent/action {kind:'undo_send'}` (said "stop" while a send
 * was pending). Idempotent: a second call finds nothing waiting and says so.
 * What it reports follows the transaction's outcome only; "it went out" is
 * claimed only when the commit is in flight or the mail is verified in Sent.
 */
export async function undoPendingSend(uid: string, sessionId: string, opts: UndoSendOptions = {}): Promise<UndoSendResult> {
  const result = await cancelPendingSendTx(uid, sessionId, opts.now ?? Date.now());
  if (result.outcome === 'committing') {
    return { outcome: 'committing', ok: false, events: [], content: 'ERROR: Too late — that email was already being sent and has gone out. Offer to write a follow-up.', spoken: 'Too late — it already went out.' };
  }
  if (result.outcome === 'gone') {
    if (opts.known && (await wasSent(uid, opts.known, opts))) {
      return { outcome: 'sent', ok: false, events: [], content: `ERROR: Too late — the email to ${opts.known.to.join(', ')} has already gone out (it is in Sent). Offer to write a follow-up.`, spoken: 'Too late — it already went out.' };
    }
    return { outcome: 'gone', ...NOTHING_WAITING };
  }
  const pending = result.pending as PendingSend;
  const draft = result.draft ?? (await restoreDraft(uid, sessionId, pending));
  const events: UIEvent[] = [{ type: 'send_cancelled', draftId: pending.draftId }];
  if (draft) events.push({ type: 'draft', draft });
  return {
    outcome: 'cancelled',
    ok: true,
    events,
    draft,
    content: draft ? 'Send cancelled: nothing went out. The draft is back on screen, still saved in Gmail.' : 'Send cancelled: nothing went out. The draft is still in Gmail drafts but could not be put back on screen.',
    spoken: draft ? 'Stopped — the draft is back.' : 'Stopped — nothing was sent. The draft is in your Gmail drafts.',
  };
}

/**
 * A reminder said while the send was pending (pendingSend.followUp, docs/VOICE-TOOLS.md §14.10)
 * is written now the email is out: replies are messages after this one. Never fails the send.
 */
async function writeReminderAfterSend(uid: string, pending: PendingSend, sentThreadId: string | undefined, now: number): Promise<void> {
  const threadId = pending.threadId || sentThreadId;
  if (!pending.followUp || !threadId) return;
  try {
    await writeFollowUp(uid, { threadId, dueAt: pending.followUp.dueAt, ...(pending.followUp.tz ? { tz: pending.followUp.tz } : {}), since: now, label: pending.followUp.label, who: pending.to[0]?.split('@')[0], subject: pending.subject, createdAt: now });
  } catch (e) {
    console.error('[agent/send-commit] reminder write failed', uid, threadId, e instanceof Error ? e.message : e);
  }
}

async function markSent(uid: string, sessionId: string, claim: Claim, opts: CommitOptions, now: number): Promise<void> {
  // arrayUnion, not a rewrite from the claim-time snapshot: an action logged while drafts.send was in flight stays.
  await sessionRef(uid, sessionId).update({ ledger: FieldValue.arrayUnion(ledgerEntry(claim.pending, now)), updatedAt: now });
  await deleteSessionFields(uid, sessionId, ['pendingSend', 'draft']);
  await publish(uid, sessionId, { type: 'send_committed', draftId: claim.pending.draftId, to: claim.pending.to }, opts);
  await publish(uid, sessionId, { type: 'draft_cleared', reason: 'sent' }, opts);
}

async function markFailed(uid: string, sessionId: string, claim: Claim, error: string, opts: CommitOptions): Promise<void> {
  await deleteSessionFields(uid, sessionId, ['pendingSend']);
  await publish(uid, sessionId, { type: 'send_cancelled', draftId: claim.pending.draftId }, opts);
  if (claim.draft) await publish(uid, sessionId, { type: 'draft', draft: claim.draft }, opts);
  await publish(
    uid,
    sessionId,
    { type: 'error', text: `Couldn't send to ${claim.pending.to.join(', ')} after ${MAX_COMMIT_ATTEMPTS} attempts — it is still saved as a draft. (${error})` },
    opts,
  );
}

/** Keeps the pendingSend (undo still works), releases the claim, schedules a retry. */
async function scheduleRetry(uid: string, sessionId: string, claim: Claim, error: string, opts: CommitOptions, now: number): Promise<CommitOutcome> {
  const attempts = (claim.pending.attempts || 0) + 1;
  if (attempts >= MAX_COMMIT_ATTEMPTS) {
    await markFailed(uid, sessionId, claim, error, opts);
    return { status: 'failed', pending: claim.pending, error };
  }
  const pending: PendingSend = { ...claim.pending, committing: false, attempts, lastError: error.slice(0, 300), commitAt: now + RETRY_DELAY_MS };
  await replaceSessionFields(uid, sessionId, { pendingSend: pending });
  await publish(uid, sessionId, { type: 'notice', text: `Gmail didn't accept the send yet (attempt ${attempts}); retrying shortly. You can still undo.` }, opts);
  return { status: 'retrying', pending, attempts, error };
}

/**
 * Gmail no longer has the draft. That is only "sent" if the mail is provably
 * out (a message from the user newer than the arming time in the thread / in
 * Sent). Otherwise the send is abandoned with the draft restored and the
 * agent told, so it never claims "Sent" on a 404.
 */
async function abandonNotFound(uid: string, sessionId: string, claim: Claim, opts: CommitOptions): Promise<CommitOutcome> {
  const error = 'Gmail no longer has that draft and no sent copy was found';
  await deleteSessionFields(uid, sessionId, ['pendingSend']);
  const note = `The send to ${claim.pending.to.join(', ')} did NOT go through: Gmail no longer had the draft (${claim.pending.draftId}) and nothing matching was found in Sent. Tell the user plainly; the draft is back on screen to redo.`;
  await replaceSessionFields(uid, sessionId, { pendingContext: [...claim.pendingContext, note].slice(-10) });
  await publish(uid, sessionId, { type: 'send_cancelled', draftId: claim.pending.draftId }, opts);
  if (claim.draft) await publish(uid, sessionId, { type: 'draft', draft: claim.draft }, opts);
  await publish(uid, sessionId, { type: 'error', text: `Couldn't send to ${claim.pending.to.join(', ')} — Gmail no longer had the draft and it is not in Sent. Nothing went out; the draft is back.` }, opts);
  return { status: 'failed', pending: claim.pending, error };
}

async function resolveNotFound(uid: string, sessionId: string, claim: Claim, accessToken: string, opts: CommitOptions, now: number): Promise<CommitOutcome> {
  const { pending } = claim;
  const verified = await verifySentSince({
    accessToken,
    threadId: pending.threadId,
    userEmail: await userEmailFor(uid, opts),
    sinceMs: pending.createdAt,
    to: pending.to,
    subject: pending.subject,
  });
  if (!verified) return abandonNotFound(uid, sessionId, claim, opts);
  await markSent(uid, sessionId, claim, opts, now);
  return { status: 'already_gone', pending };
}

async function sendClaimed(uid: string, sessionId: string, claim: Claim, opts: CommitOptions, now: number): Promise<CommitOutcome> {
  try {
    const accessToken = await getAccessTokenForUser(uid);
    const result = await sendGmailDraft(accessToken, claim.pending.draftId);
    if (result.status === 'not_found') return await resolveNotFound(uid, sessionId, claim, accessToken, opts, now);
    await markSent(uid, sessionId, claim, opts, now);
    await writeReminderAfterSend(uid, claim.pending, result.threadId, now);
    return { status: 'sent', pending: claim.pending };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[agent/send-commit] attempt failed', uid, sessionId, error);
    return scheduleRetry(uid, sessionId, claim, error, opts, now);
  }
}

/** Commits a session's pendingSend now. Safe to call twice and from several places at once. */
export async function commitPendingSend(uid: string, sessionId: string, opts: CommitOptions = {}): Promise<CommitOutcome> {
  const now = opts.now ?? Date.now();
  const claimed = await claimPendingSend(uid, sessionId, opts, now);
  if (claimed.kind === 'none') return { status: 'none' };
  if (claimed.kind === 'not_due') return { status: 'not_due', commitAt: claimed.commitAt };
  if (claimed.kind === 'in_progress') return { status: 'in_progress', pending: claimed.pending };
  return sendClaimed(uid, sessionId, claimed.claim, opts, now);
}
