/**
 * Voice reading (docs/VOICE-UX.md §9, §16.5). read_email_aloud STARTS a read:
 * it builds the plan of the source text (read-plan.ts: quotes and signature
 * stripped, attachments and images announced, sentences ≤ 200 characters)
 * and emits ONE `reading {plan, startAt, reason}` event; the client plays it
 * and owns playback (pause, resume, repeat, skip, speed), reporting its place
 * in `voice.reading` on every turn. The model is told only "Reading N words"
 * — zero output tokens, guaranteed verbatim — and the turn ends. The whole
 * thread reads oldest → newest. "Keep reading" resumes from the reported
 * place (the marked sentence; its paragraph after a long pause).
 *
 * read_draft_aloud still speaks the draft itself (`speak {kind:'draft'}`),
 * then the app's send question. Voice mode only; get_email_content /
 * get_draft_content stay for the model's own reasoning.
 */
import type { EmailDraft, EmailMessage, EmailThread } from '@/types';
import type { ReadingReport } from '@/lib/voice/contract';
import { displayName } from '@/lib/intelligence/heuristics';
import { sentMessages } from '../intro-text';
import { messageBodyText } from '../prompt';
import { draftSignature } from '../memory';
import { plainLabel, splitParagraphs, stripQuotedAndSignature, wordCount } from '../text';
import { buildReadPlan, firstPlace, isPlace, paragraphsOf, sentencesOf, step, wordsFrom, type ReadPlace, type ReadPlan, type ReadWhich } from '../read-plan';
import { addedClause, changedSentences, isBrief, numberWord, sendQuestion } from '../speech-policy';
import type { AgentContext, AgentTool, ReadCursor, ToolResult } from '../types';
import { currentDraft } from './draft';
import { boolArg, describeThread, draftThread, fail, isToolResult, requireTargetThread, spokenOtherName, stringArg } from './helpers';

/** At most this many spoken parts of a draft per read-back. */
export const MAX_PARTS_PER_READ = 40;
/** ~ speaking rate, to estimate when a read-back's closing question is heard. */
const MS_PER_WORD = 330;
/** After a pause this long "go on" restarts the marked sentence's paragraph, not the sentence (VOICE-UX §7.6). */
export const RESUME_PARAGRAPH_AFTER_MS = 5 * 60_000;

/** Pure: what is spoken for one message — its paragraphs (never longer than 900 characters), then one line per attachment. */
export function messageParts(message: Pick<EmailMessage, 'body' | 'bodyHtml' | 'attachments'>): string[] {
  const body = stripQuotedAndSignature(messageBodyText(message as EmailMessage)).trim();
  const attachments = (message.attachments || []).map((a) => `Attachment: ${a.filename}.`);
  return [...splitParagraphs(body), ...attachments];
}

export type Which = 'latest' | 'all' | 'first';

/** Pure: which messages a read covers. Unsent drafts inside the thread are never read as mail. */
export function pickMessages(thread: EmailThread, which: Which, messageId?: string): EmailMessage[] {
  const messages = sentMessages(thread);
  if (messageId) {
    const byId = messages.find((m) => m.id === messageId);
    return byId ? [byId] : [];
  }
  if (which === 'all') return messages;
  if (which === 'first') return messages.slice(0, 1);
  return messages.slice(-1);
}

/** The plan selection a request asks for ("first" = that one message by id). */
function selection(thread: EmailThread, which: string | undefined, messageId: string | undefined): { which: ReadWhich; messageId?: string } {
  if (messageId) return { which: 'message', messageId };
  if (which === 'all') return { which: 'all' };
  if (which === 'first') return { which: 'message', messageId: sentMessages(thread)[0]?.id };
  return { which: 'latest' };
}

/** The plan as it was when the place was recorded: the same selection, else the same message pinned (a newer message arrived). */
function planFor(thread: EmailThread, cursor: Pick<ReadCursor, 'which' | 'messageId' | 'hash'>, tz?: string): ReadPlan {
  const plan = buildReadPlan(thread, { which: cursor.which === 'first' ? 'message' : cursor.which, messageId: cursor.messageId, tz });
  if (plan.hash === cursor.hash || !cursor.messageId || cursor.which === 'message') return plan;
  return buildReadPlan(thread, { which: 'message', messageId: cursor.messageId, tz });
}

/**
 * Pure: where a resumed read starts — the reported sentence (restarted from its
 * start), or its paragraph after a long pause; null when the place is not in the
 * plan or the read had reached its end.
 */
export function resumePlace(plan: ReadPlan, report: Pick<ReadingReport, 'place' | 'state' | 'at'>, now: number): ReadPlace | null {
  if (!isPlace(plan, report.place)) return null;
  if (report.state === 'ended' && !step(plan, report.place, 'sentence', 1)) return null;
  return now - report.at > RESUME_PARAGRAPH_AFTER_MS ? { ...report.place, sentence: 0 } : report.place;
}

/** The place this turn knows for a thread: the client's report of this turn, else the session's read cursor. */
export function knownPlace(ctx: Pick<AgentContext, 'reading' | 'session'>, threadId: string, options: { reportOnly?: boolean } = {}): (ReadCursor & { state: ReadingReport['state'] }) | null {
  const cursor = ctx.session.readCursor?.threadId === threadId ? ctx.session.readCursor : undefined;
  const report = ctx.reading?.threadId === threadId ? ctx.reading : undefined;
  if (report) {
    // The report names its own selection (C0.1); older clients' reports borrow the cursor's when it is the same text.
    const same = cursor?.hash === report.hash ? cursor : undefined;
    const which = report.which ?? same?.which ?? 'latest';
    const messageId = report.messageId ?? same?.messageId;
    return { threadId, which, ...(messageId ? { messageId } : {}), hash: report.hash, place: report.place, at: report.at, state: report.state };
  }
  if (options.reportOnly) return null;
  return cursor ? { ...cursor, state: cursor.state ?? 'paused' } : null;
}

export interface ReadingState {
  state: ReadingReport['state'];
  /** 1-based paragraph (block) of the message being read, and how many it has. */
  paragraph: number;
  paragraphs: number;
  /** 1-based message of the plan, and how many it has. */
  message: number;
  messages: number;
}

/** What the model's state block says about a read of the email on screen ('none' = nothing is being read). */
export function readingStateOf(ctx: Pick<AgentContext, 'reading' | 'session' | 'tz'>, thread: EmailThread): ReadingState | 'none' {
  const known = knownPlace(ctx, thread.id);
  if (!known) return 'none';
  const plan = planFor(thread, known, ctx.tz);
  const m = plan.messages[known.place.message];
  return { state: known.state, paragraph: known.place.block + 1, paragraphs: m?.blocks.length ?? known.place.block + 1, message: known.place.message + 1, messages: plan.messages.length };
}

function imagesOnlyLine(plan: ReadPlan): string {
  const images = plan.messages.reduce((n, m) => n + m.images, 0);
  return images ? `There's no text in this one — it's just ${images === 1 ? 'one image' : `${numberWord(images)} images`}.` : 'There is no readable text in this one.';
}

async function readEmailAloud(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const thread = await requireTargetThread(ctx, args);
  if (isToolResult(thread)) return thread;
  const now = ctx.now.getTime();
  // "Keep reading" (resume=true) continues from the known place (a stopped read's marker included).
  // A card's Read continues only a read the client reports as paused or still going in THIS turn;
  // after a finished ('ended') read — or with only an old cursor — Read starts from the beginning.
  const resume = boolArg(args, 'resume');
  const tapped = !resume && !!stringArg(args, 'thread_id');
  const reported = tapped ? knownPlace(ctx, thread.id, { reportOnly: true }) : null;
  const known = resume ? knownPlace(ctx, thread.id) : reported && reported.state !== 'ended' ? reported : null;
  let plan: ReadPlan | null = null;
  let startAt: ReadPlace | null = null;
  if (known) {
    const before = planFor(thread, known, ctx.tz);
    startAt = before.hash === known.hash ? resumePlace(before, known, now) : null;
    if (startAt) plan = before;
    else if (resume && before.hash === known.hash) return { content: 'Nothing left to read: that was the end of the message.', endTurn: true, spoken: 'That was the end of it.' };
  } else if (resume) {
    // Edge case 13: nothing is being read — never restart a read nobody asked for.
    return { content: 'No read-aloud of this email is in progress; nothing to continue.', endTurn: true, spoken: "I wasn't reading anything." };
  }
  const reason: 'tool' | 'resume' = plan ? 'resume' : 'tool';
  const chosen = selection(thread, stringArg(args, 'which'), stringArg(args, 'message_id'));
  if (!plan) {
    plan = buildReadPlan(thread, { ...chosen, tz: ctx.tz });
    startAt = firstPlace(plan);
  }
  if (!plan.messages.length) return fail(chosen.messageId ? `No message ${chosen.messageId} in this thread.` : 'This thread has no messages to read.');
  // Images only (VOICE-UX edge case 8): no Read — the card offers "N images · Original"; say what it is.
  const imagesOnly = plan.messages.every((m) => m.blocks.length === (m.images > 0 ? 1 : 0));
  if (!startAt || imagesOnly) return { content: 'The message has no readable text (it may be images only). Told the user.', endTurn: true, spoken: imagesOnlyLine(plan) };
  ctx.emit({ type: 'reading', plan, startAt, reason });
  const words = wordsFrom(plan, startAt);
  const messageId = plan.which === 'all' ? undefined : plan.messages[0]?.messageId;
  // The email itself is what is heard now: "where does it say that?" has nothing to point to (C0.2).
  ctx.patchSession({ readCursor: { threadId: thread.id, which: plan.which, ...(messageId ? { messageId } : {}), hash: plan.hash, place: startAt, at: now, state: 'reading' }, lastHeard: { at: now } });
  const scope = plan.messages.length > 1 ? `${plan.messages.length} messages, oldest first` : plan.which === 'latest' ? 'the latest message' : 'one message';
  ctx.log({ kind: 'read', label: `${reason === 'resume' ? 'Went on reading' : 'Read'} ${scope} of ${describeThread(thread)} aloud (${words} words)`, threadId: thread.id });
  return {
    content: `Reading ${words} words aloud (${scope}, word for word from the source${reason === 'resume' ? ', from where the user stopped' : ''}). The app reads it and the user controls it (pause, go on, repeat, skip); do not read, summarise or continue it yourself.`,
    endTurn: true,
    ...(reason === 'tool' ? { note: `Read ${possessive(spokenOtherName(thread, ctx.userEmail))} email${plan.messages.length > 1 ? ` · ${plan.messages.length} messages` : ''}` } : {}),
  };
}

/** "Maya’s", "James’" — a possessive for a lane note (the typographic apostrophe, as the client's own notes). */
export function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}’` : `${name}’s`;
}

/** How to say a recipient: the name the thread knows them by (any message that names them), else the mailbox name. */
export function nameFor(address: string, thread: EmailThread | null): string {
  const lower = address.toLowerCase();
  const seen = thread ? [...thread.messages.flatMap((m) => [m.from, ...m.to, ...(m.cc || [])]), ...thread.participants] : [];
  const named = seen.find((p) => p.email.toLowerCase() === lower && p.name?.trim());
  return named ? displayName(named) : address.split('@')[0];
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] || 'nobody yet';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** "Sarah Chen and bob" — how a list of recipient addresses is said. */
export function spokenRecipients(addresses: string[], thread: EmailThread | null): string {
  return joinNames(addresses.map((a) => plainLabel(nameFor(a, thread))));
}

/** "Send it to Sarah Chen, copying Cara?" — the app's question; recipients are always said before a send (VOICE-UX §10). */
export function sendQuestionFor(draft: Pick<EmailDraft, 'to' | 'cc'>, thread: EmailThread | null): string {
  return sendQuestion(spokenRecipients(draft.to, thread), draft.cc?.length ? spokenRecipients(draft.cc, thread) : undefined);
}

/** Pure: the body of a draft as spoken — its paragraphs, then one line per attachment. */
export function draftBodyParts(draft: EmailDraft): string[] {
  const attachments = (draft.attachments || []).map((a) => `Attachment: ${a.filename}.`);
  return [...splitParagraphs((draft.body || '').trim()), ...attachments];
}

/** Pure: what is spoken for a draft read in full — who it goes to (the safety check before a send), then the body. */
export function draftParts(draft: EmailDraft, thread: EmailThread | null): string[] {
  const to = spokenRecipients(draft.to, thread);
  const cc = draft.cc?.length ? `, copying ${spokenRecipients(draft.cc, thread)}` : '';
  const subject = draft.type === 'reply' ? '' : ` Subject: ${draft.subject}.`;
  return [`To ${to}${cc}.${subject}`, ...draftBodyParts(draft)];
}

function bodySentences(body: string | undefined): string[] {
  return paragraphsOf((body || '').trim()).flatMap(sentencesOf);
}

/**
 * Pure: what presenting a draft says before the send question (docs/VOICE-UX.md §8.1, revised
 * Dec 2026): a new draft is read from its first word in both modes — looking at the screen
 * (Brief) is no reason to skip it, and a bare "Send it to …?" gave no time to read; after a voice
 * revision only the changed sentences (said as the change, CHANGE_LEAD); `read` (the user asked to
 * hear it) reads recipients and body.
 */
export function presentDraftParts(draft: EmailDraft, thread: EmailThread | null, how: { read: boolean; brief: boolean; before?: EmailDraft }): string[] {
  if (how.read) return draftParts(draft, thread);
  if (how.before) {
    const changed = changedSentences(bodySentences(how.before.body), bodySentences(draft.body));
    return changed.length ? [changed.join(' ')] : [];
  }
  return draftBodyParts(draft);
}

/** Said before the changed words of a revised draft, so a read of the end alone is not taken for a read that started late. */
export const CHANGE_LEAD = 'Changed:';

async function readDraftAloud(ctx: AgentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const current = await currentDraft(ctx);
  if (!current) return fail('There is no draft right now. Call prepare_draft first.');
  const thread = await draftThread(ctx, current.draft);
  const read = boolArg(args, 'read');
  const all = presentDraftParts(current.draft, thread, { read, brief: isBrief(ctx.attention), before: read ? undefined : ctx.draftRevision?.before });
  const parts = all.slice(0, MAX_PARTS_PER_READ);
  const change = !read && !!ctx.draftRevision?.before && parts.length > 0;
  if (change) ctx.emit({ type: 'speak', text: CHANGE_LEAD, kind: 'canned' });
  parts.forEach((text, i) => {
    ctx.emit({
      type: 'speak',
      text,
      kind: 'draft',
      ref: { threadId: current.draft.threadId, part: i, parts: all.length },
      ...(i === 0 ? { label: 'Reading your draft' } : {}),
    });
  });
  if (all.length > parts.length) ctx.emit({ type: 'speak', text: 'The rest of the draft is on screen.', kind: 'canned' });
  const question = sendQuestionFor(current.draft, thread);
  // Full: the phrases the AI added (the user did not say them) in one clause before the question (§11.5);
  // after an edit, only the ones the edit added. Brief: the card marks them.
  const announced = new Set(read ? [] : ctx.draftRevision?.before.added ?? []);
  const clause = isBrief(ctx.attention) ? null : addedClause((current.draft.added ?? []).filter((p) => !announced.has(p)));
  const asked = clause ? `${clause} ${question}` : question;
  const words = parts.reduce((n, p) => n + wordCount(p), 0) + wordCount(asked) + (change ? 1 : 0);
  // The app's own literal question, about exactly this draft: the only way a bare "yes" may send (types.ts LastOffer).
  const heardInMs = words * MS_PER_WORD;
  const now = Date.now();
  ctx.patchSession({ lastOffer: { kind: 'send', threadId: ctx.session.focus.threadId, draftSig: draftSignature(current.draft), at: now + heardInMs, notBefore: now + heardInMs / 2 } });
  const said = parts.length ? `Reading ${words} words of the draft aloud (word for word)` : 'The draft is on screen; nothing of it was read aloud';
  return {
    content: `${said}, then asking "${asked}". The user can interrupt.`,
    endTurn: true,
    spoken: asked,
    ...(parts.length ? { note: read ? 'Read the draft' : ctx.draftRevision?.before ? 'Read the change' : 'Read the draft' } : {}),
  };
}

export const readEmailAloudTool: AgentTool = {
  name: 'read_email_aloud',
  description:
    'Start reading the open email out loud, word for word. The app reads the source text itself (quoted replies and signatures removed, attachments announced), highlights the sentence being read and lets the user pause, go on, repeat and skip; you do not get the text and must not repeat it. Ends your turn. Use for "read it", "read it to me", "read the whole thread", "what does it say exactly". For a summary or a question about the content use get_email_content instead. resume=true only for "keep reading" / "go on" when the state block says a read stopped.',
  input_schema: {
    type: 'object',
    properties: {
      which: { type: 'string', enum: ['latest', 'all', 'first'], description: 'Which message(s): the latest (default), the whole thread oldest to newest, or the first.' },
      message_id: { type: 'string', description: 'A specific message id from the thread block (overrides `which`).' },
      resume: { type: 'boolean', description: 'Continue the read that stopped, from where the user stopped.' },
    },
    required: [],
  },
  statusLabel: 'Reading it to you…',
  modes: ['voice'],
  execute: readEmailAloud,
};

export const readDraftAloudTool: AgentTool = {
  name: 'read_draft_aloud',
  description:
    'Present the current draft and ask "Send it to …?" (always naming the recipients). Call it after prepare_draft / update_draft: the app reads a new draft from the top, and just the changed words after an edit. For "read it back" / "read me the draft" / "read the whole thing" pass read=true: recipients first, then the body word for word. The app speaks it; you do not repeat it. Ends your turn. An unsent Gmail draft in the open thread counts as the current draft.',
  input_schema: { type: 'object', properties: { read: { type: 'boolean', description: 'true when the user asked to hear the draft.' } }, required: [] },
  statusLabel: 'Reading your draft…',
  modes: ['voice'],
  execute: readDraftAloud,
};
