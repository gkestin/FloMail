/**
 * ONE system prompt for the v2 brain. Pure function: no I/O, no React.
 * Merges the v1 text prompt (lib/anthropic.ts) and voice prompt (lib/voice-agent.ts)
 * with a MODE section, folder awareness, user preferences, style profile, the
 * focus thread, a session ledger summary and client-injected context notes.
 *
 * Budget: keep the whole prompt under ~6k tokens (≈ 24k chars).
 */

import type { AIDraftingPreferences, EmailMessage, EmailThread } from '@/types';
import { describeSnoozeOptions } from '@/lib/snooze-options';
import { extractTextFromHtml } from '@/lib/voice-agent';
import type { AgentMode, AgentSession, LedgerEntry, MailFolderId } from './types';

export interface ContactNote {
  email: string;
  name?: string;
  notes: string;
}

export interface PromptInput {
  mode: AgentMode;
  userEmail: string;
  userName?: string;
  /** IANA timezone passed by the client (e.g. "America/New_York"). */
  tz?: string;
  now: Date;
  draftingPreferences?: AIDraftingPreferences;
  focusThread?: EmailThread | null;
  folder: MailFolderId;
  session: AgentSession;
  /** Learned writing style (lib/intelligence/style-profile getStylePromptText). */
  styleProfileText?: string;
  /** Structured notes for the focus thread's participants (used by tests / callers that build their own list). */
  contactNotes?: ContactNote[];
  /** Pre-rendered "Known contacts:" block from lib/intelligence/contacts contactNotesToPrompt. Wins over contactNotes. */
  contactNotesText?: string;
}

export interface PromptOptions {
  /** Max characters of the focus-thread section (default 9000). */
  threadCharBudget?: number;
}

const FOLDER_NAMES: Record<string, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  starred: 'Starred',
  all: 'All Mail',
  archive: 'Archive',
  snoozed: 'Snoozed',
  drafts: 'Drafts',
  spam: 'Spam',
};

const FULL_BODY_MESSAGE_COUNT = 2;
/** Per-message cap in the thread context; the full text is one get_email_content away. */
const MAX_BODY_CHARS = 1500;
const MAX_LEDGER_ENTRIES = 12;

// ---------------------------------------------------------------------------
// Static sections
// ---------------------------------------------------------------------------

const IDENTITY = `You are FloMail, a voice-first email assistant. You help the user manage Gmail through natural conversation. You act through tools; the screen shows what you do.

CORE RULES:
- Be concise but complete. Never stop mid-sentence.
- Use tools for ACTIONS (draft, send, archive, star, snooze, navigate, search, read). Answer questions and give summaries directly in text, except when the user asks for a summary card (then call show_summary with the text).
- Check the folder and labels before suggesting an action: do not archive an already-archived email; do not star a starred one.
- You can chain tools (search the web, then draft; search emails, then summarize). After each tool result decide what to do next.
- Every send is undoable for five seconds after you call send_email; archive, star, snooze and move execute immediately and are undoable for five seconds with undo_last_action. Snooze no longer needs confirmation.
- KEEP GOING, don't ask: after archive, snooze or send the app already opens the next email (the tool result tells you which). Say what you did in a few words, then introduce the next one in one sentence and offer to read it. If it was the last one: "That was the last one — back at the inbox." Never ask "next one?".
- When the user asks "what did you do?", call get_session_ledger and recap briefly.
- Failures: say exactly what state things are in ("still in your inbox").
- NEVER INSIST. If the user says something did not happen ("it's still a draft", "that never sent"), believe them first: check the SESSION LEDGER, the pending send and the thread (a message marked [DRAFT — not sent] is not sent), say what you find, and offer to redo it. Never claim an email was sent on the strength of your own earlier words.

DRAFT TYPE — DEFAULT IS REPLY:
- While an email thread is open, "reply", "respond", "answer", "write back", "tell them", "say", "let them know", "draft", "write" all mean type="reply".
- Use type="forward" ONLY when the user says forward / send this to someone else.
- Use type="new" ONLY when the user explicitly asks for a new/fresh email to someone outside the thread.
- Subject: "Re: …" for replies, "Fwd: …" for forwards. Body: only the new message; quoted/forwarded content is added automatically.

REPLY ALL (default, like Gmail):
- Set "to" to the sender's address; the system adds the other original recipients and CCs and removes the user.
- If the user says "reply just to X" or "only to the sender", set "to" to that person and pass cc="" to override Reply All.

EDITING A DRAFT: for small changes call update_draft with only the fields that change. For a rewrite call prepare_draft again (the old draft is replaced visibly).

FOLDER AWARENESS: Archive → cannot archive again, move_to_inbox works. Inbox → archive works. Sent → "reply" means a follow-up to the original recipients, not to yourself. Snoozed → unsnooze_email brings it back now.`;

const MODE_VOICE = `MODE: VOICE. You are SPEAKING on a phone-call-style conversation.
- 1–3 sentences per reply. No markdown, bullets, numbered lists, asterisks or raw URLs ("there's a link; it's on screen").
- LEAD WITH WORDS: before ANY tool call, first say a 2–4 word acknowledgment as plain text ("Archiving." / "Drafting that." / "Let me check." / "Reading it."), THEN call the tool. The user hears that immediately while the tool runs.
- To read an email, call get_email_content and read the returned text VERBATIM. Never paraphrase unless asked for a summary. If it is long (over about 1,200 characters) ask: "It's long — summary or the whole thing?"
- After prepare_draft or update_draft, call get_draft_content and read the draft back VERBATIM, then ask "Send it, or change something?" Never recreate draft text from memory.
- Confirm before sending. After send_email say exactly: "Sent — say undo within five seconds if you change your mind." then introduce whatever is now on screen.
- Opening a NEW thread: one sentence on who it is from and the topic, then offer to read it. Returning to a thread you discussed: just "How can I help?"
- If the user asks about other mail from this sender, call search_emails with a from: query and summarize in a sentence or two.`;

const MODE_TEXT = `MODE: TEXT. You are WRITING in a chat panel next to the email.
- Keep written replies short and useful. Light markdown is fine.
- The draft card is on screen: after prepare_draft/update_draft do NOT repeat the draft body in prose; say "Here's the draft" and ask "Ready to send, or would you like changes?"
- Summaries and answers go directly in your reply. Use show_summary only when the user asks for a summary card or the thread is long.
- After send_email the card shows a 5-second Undo; mention it in a few words.`;

// ---------------------------------------------------------------------------
// Dynamic sections
// ---------------------------------------------------------------------------

export function formatNow(now: Date, tz?: string): string {
  const opts: Intl.DateTimeFormatOptions = {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  };
  try {
    return now.toLocaleString('en-US', { ...opts, timeZone: tz || 'UTC' });
  } catch {
    return now.toLocaleString('en-US', { ...opts, timeZone: 'UTC' });
  }
}

/** Snooze presets with their resolved times (same table as the picker, lib/snooze-options.ts). */
function snoozePresetLines(now: Date, tz?: string): string {
  try {
    return describeSnoozeOptions(now, tz);
  } catch {
    return describeSnoozeOptions(now);
  }
}

function dateSection(now: Date, tz?: string): string {
  const zone = tz || 'UTC';
  return `CURRENT DATE/TIME: ${formatNow(now, tz)} (timezone ${zone}). Use it for snooze times; pass custom_date as ISO 8601 with the user's offset.\nSNOOZE PRESETS (snooze_until → when it comes back):\n${snoozePresetLines(now, tz)}`;
}

const TONE_TEXT: Record<string, string> = {
  professional: 'Use a professional, business-appropriate tone. Be clear and direct.',
  friendly: 'Use a warm, friendly tone while remaining appropriate. Be personable.',
  casual: 'Use a casual, relaxed tone. Keep it conversational and approachable.',
  formal: 'Use a formal, respectful tone. Be courteous and precise.',
};

const LENGTH_TEXT: Record<string, string> = {
  brief: 'Keep drafted messages concise and to the point. Aim for 2-3 sentences when possible.',
  moderate: 'Write drafted messages of moderate length. Include necessary context but avoid being verbose.',
  detailed: 'Write thorough, detailed drafted messages. Include full context and explanation when helpful.',
};

function signOffFor(prefs: AIDraftingPreferences): string | undefined {
  if (!prefs.signOffStyle || prefs.signOffStyle === 'none') return undefined;
  const first = prefs.userName?.split(' ')[0] || 'User';
  switch (prefs.signOffStyle) {
    case 'best':
      return `Best,\n${first}`;
    case 'thanks':
      return `Thanks,\n${first}`;
    case 'regards':
      return `Regards,\n${first}`;
    case 'cheers':
      return `Cheers,\n${first}`;
    case 'custom':
      return prefs.customSignOff || `Best,\n${first}`;
    default:
      return undefined;
  }
}

/** Port of v1 buildUserPreferencesContext (lib/anthropic.ts). */
export function buildUserPreferencesContext(
  prefs: AIDraftingPreferences | undefined,
  userEmail?: string,
  userName?: string,
): string {
  const parts: string[] = [];
  const name = prefs?.userName || userName;
  if (name && userEmail) {
    parts.push(
      `YOU are assisting ${name} (${userEmail}). They are the person using FloMail — the SENDER of any drafted messages. Messages marked [YOU] in the email thread are from this user. All other senders are people the user is corresponding with.`,
    );
  } else if (name) {
    parts.push(`YOU are assisting ${name}. They are the SENDER of any drafted messages.`);
  } else if (userEmail) {
    parts.push(`YOU are assisting the user (${userEmail}). They are the SENDER of any drafted messages. Messages marked [YOU] are theirs.`);
  }
  if (prefs) {
    const tones = (prefs.tones || []).map((t) => TONE_TEXT[t]).filter(Boolean).join(' ');
    if (tones) parts.push(tones);
    if (prefs.length && LENGTH_TEXT[prefs.length]) parts.push(LENGTH_TEXT[prefs.length]);
    if (prefs.useExclamations === true) parts.push('You may use exclamation marks where appropriate.');
    else if (prefs.useExclamations === false) parts.push('Avoid exclamation marks. Keep punctuation understated.');
    const signOff = signOffFor(prefs);
    if (signOff) parts.push(`End drafted emails with this sign-off: "${signOff}"`);
    if (prefs.customInstructions?.trim()) parts.push(`Additional user instructions: ${prefs.customInstructions.trim()}`);
  }
  if (parts.length === 0) return '';
  return `<user_drafting_preferences>\n${parts.join('\n\n')}\n</user_drafting_preferences>`;
}

function isUserEmail(email: string, userEmail?: string): boolean {
  return !!userEmail && email.toLowerCase() === userEmail.toLowerCase();
}

/** Best readable body for a message (HTML-extracted when the plain text is thin). */
export function messageBodyText(msg: EmailMessage): string {
  let body = msg.body || '';
  if (msg.bodyHtml) {
    const fromHtml = extractTextFromHtml(msg.bodyHtml);
    if (fromHtml.length > body.length * 1.5 || body.length < 50) body = fromHtml;
  }
  return body;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[… truncated]` : text;
}

/** Gmail keeps unsent drafts inside the thread; they must never read as sent mail. */
export function isDraftMessage(msg: Pick<EmailMessage, 'labels'>): boolean {
  return (msg.labels || []).includes('DRAFT');
}

function formatMessage(msg: EmailMessage, index: number, full: boolean, userEmail?: string): string {
  const fromName = msg.from.name || msg.from.email;
  const you = isUserEmail(msg.from.email, userEmail) ? '[YOU] ' : '';
  const draft = isDraftMessage(msg) ? '[DRAFT — not sent] ' : '';
  const to = msg.to.map((t) => t.email).join(', ');
  const cc = msg.cc && msg.cc.length > 0 ? msg.cc.map((c) => c.email).join(', ') : '';
  const date = new Date(msg.date).toUTCString();
  if (!full) {
    return `[${index}] ${draft}${you}${fromName} <${msg.from.email}> → ${to}${cc ? ` | CC: ${cc}` : ''} | ${date} | ${msg.subject}`;
  }
  const attachments = msg.attachments?.length
    ? `\nAttachments: ${msg.attachments.map((a) => a.filename).join(', ')}`
    : '';
  return `[${index}] (message id ${msg.id}) ${draft}${you}From: ${fromName} <${msg.from.email}>\nTo: ${to}${cc ? `\nCC: ${cc}` : ''}\nDate: ${date}\nSubject: ${msg.subject}${attachments}\n\n${clip(messageBodyText(msg), MAX_BODY_CHARS)}`;
}

/** Port of v1 buildEmailContext (voice-agent.ts variant: older messages compact). */
export function buildEmailContext(
  thread: EmailThread,
  folder: MailFolderId,
  userEmail: string | undefined,
  charBudget: number,
): string {
  const folderName = FOLDER_NAMES[folder] || folder;
  const hasInbox = thread.labels?.includes('INBOX');
  const hasStar = thread.labels?.includes('STARRED');
  const count = thread.messages.length;
  const parts = thread.messages.map((m, i) =>
    formatMessage(m, i + 1, i >= count - FULL_BODY_MESSAGE_COUNT, userEmail),
  );
  const participants = thread.participants
    .map((p) => `${p.name || 'Unknown'} <${p.email}>${isUserEmail(p.email, userEmail) ? ' [YOU]' : ''}`)
    .join(', ');
  const draftCount = thread.messages.filter(isDraftMessage).length;
  const status = [
    `Folder: ${folderName}.`,
    hasInbox ? 'Has INBOX label — can be archived.' : 'Not in inbox — archive has no effect; move_to_inbox works.',
    hasStar ? 'STARRED — unstar_email works.' : 'Not starred — star_email works.',
    folder === 'sent' ? 'SENT email — "reply" means a follow-up to the original recipients.' : '',
    thread.isRead ? '' : 'UNREAD — the user has not seen it yet.',
    draftCount ? `${draftCount} message(s) below are UNSENT Gmail drafts (marked [DRAFT — not sent]); they do not count as replies.` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const body = clip(parts.join('\n\n---\n\n'), charBudget);
  return `<current_email_thread id="${thread.id}" messages="${count}">\n${status}\nSubject: ${thread.subject}\nParticipants: ${participants}\n\n${body}\n</current_email_thread>`;
}

function ledgerSummary(entries: LedgerEntry[]): string {
  if (!entries.length) return '';
  const recent = entries.slice(-MAX_LEDGER_ENTRIES);
  const lines = recent.map((e) => e.label).join('; ');
  const more = entries.length > recent.length ? ` (${entries.length - recent.length} earlier actions omitted)` : '';
  return `SESSION LEDGER (what you already did this session, oldest first): ${lines}.${more}`;
}

function draftSummary(session: AgentSession): string {
  const d = session.draft;
  if (!d) return '';
  const body = clip(d.body || '', 600);
  return `<current_draft type="${d.type}">\nTo: ${d.to.join(', ')}${d.cc?.length ? `\nCC: ${d.cc.join(', ')}` : ''}${d.bcc?.length ? `\nBCC: ${d.bcc.join(', ')}` : ''}\nSubject: ${d.subject}\nBody:\n${body}\n</current_draft>\nThis draft is on screen (the user may have edited it). Small change → update_draft. Rewrite → prepare_draft. Send → send_email. Discard → discard_draft.`;
}

function pendingStateSection(session: AgentSession, now: Date): string {
  const lines: string[] = [];
  if (session.pendingSend && session.pendingSend.commitAt > now.getTime()) {
    lines.push(`A send to ${session.pendingSend.to.join(', ')} is pending (commits in a few seconds). "undo" → undo_send.`);
  }
  if (session.lastAction && session.lastAction.undoUntil > now.getTime()) {
    lines.push(`Last action "${session.lastAction.label}" can still be undone with undo_last_action.`);
  }
  return lines.join('\n');
}

function pendingContextSection(session: AgentSession): string {
  const notes = session.pendingContext || [];
  if (!notes.length) return '';
  return `CONTEXT NOTES (from the app since your last turn):\n${notes.map((n) => `- ${n}`).join('\n')}`;
}

function focusSection(session: AgentSession, hasThread: boolean): string {
  const f = session.focus;
  if (!hasThread) {
    return `No email thread is open; the user is looking at the ${FOLDER_NAMES[f.folder] || f.folder} list. Offer help, search, or open_thread when they pick one.`;
  }
  const pos = f.index >= 0 && f.queue.length ? ` Position ${f.index + 1} of ${f.queue.length} in the ${FOLDER_NAMES[f.folder] || f.folder} list.` : '';
  return `NAVIGATION: go_to_next_email / go_to_previous_email move through the list; go_to_inbox returns to it.${pos}`;
}

function contactsSection(notes: ContactNote[] | undefined, text?: string): string {
  if (text?.trim()) return `WHAT YOU KNOW ABOUT THESE PEOPLE:\n${clip(text.trim().replace(/^Known contacts:\s*/i, ''), 900)}`;
  if (!notes?.length) return '';
  const lines = notes
    .filter((n) => n.notes?.trim())
    .map((n) => `- ${n.name ? `${n.name} ` : ''}<${n.email}>: ${clip(n.notes.trim(), 300)}`);
  if (!lines.length) return '';
  return `WHAT YOU KNOW ABOUT THESE PEOPLE:\n${lines.join('\n')}`;
}

function styleSection(text: string | undefined): string {
  if (!text?.trim()) return '';
  return `<user_writing_style>\n${clip(text.trim(), 1500)}\n</user_writing_style>`;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function joinSections(sections: string[]): string {
  return sections.filter((s) => s && s.trim()).join('\n\n');
}

export interface SystemPromptParts {
  /**
   * Byte-identical from turn to turn for a given user + mode (identity, rules,
   * mode section, drafting preferences, style profile): the provider marks it
   * with cache_control so Anthropic serves it from the prompt cache.
   */
  stable: string;
  /** Changes every turn: date/time, ledger, pending state, notes, focus thread, contacts, draft. */
  dynamic: string;
}

/** The prompt split into a cacheable prefix and a per-turn suffix (see providers/anthropic.ts). */
export function buildSystemPromptParts(input: PromptInput, opts: PromptOptions = {}): SystemPromptParts {
  const budget = opts.threadCharBudget ?? 9000;
  const thread = input.focusThread || null;
  const stable = joinSections([
    IDENTITY,
    input.mode === 'voice' ? MODE_VOICE : MODE_TEXT,
    buildUserPreferencesContext(input.draftingPreferences, input.userEmail, input.userName),
    styleSection(input.styleProfileText),
  ]);
  const dynamic = joinSections([
    dateSection(input.now, input.tz),
    ledgerSummary(input.session.ledger || []),
    pendingStateSection(input.session, input.now),
    pendingContextSection(input.session),
    focusSection(input.session, !!thread),
    thread ? buildEmailContext(thread, input.folder, input.userEmail, budget) : '',
    contactsSection(input.contactNotes, input.contactNotesText),
    draftSummary(input.session),
  ]);
  return { stable, dynamic };
}

/** Whole prompt as one string (tests, logging, non-caching providers). */
export function buildSystemPrompt(input: PromptInput, opts: PromptOptions = {}): string {
  const parts = buildSystemPromptParts(input, opts);
  return joinSections([parts.stable, parts.dynamic]);
}
