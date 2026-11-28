/**
 * Contact memory: users/{uid}/contacts/{emailLower}.
 *
 * Two kinds of knowledge live here:
 *  - explicit notes the user asked us to remember ("Sarah is my accountant,
 *    always cc her partner");
 *  - passive interaction stats touched whenever a thread is opened (name,
 *    last interaction, count, last subject) so "who is this?" has an answer.
 */
import 'server-only';
import { FieldValue } from 'firebase-admin/firestore';
import type { EmailThread } from '@/types';
import { adminDb } from '@/lib/server/firebase-admin';
import { fetchMessageMeta, listMessageIds, pacedMap } from './gmail-lite';
import { cleanSubject, sameEmail } from './heuristics';

export interface ContactRecord {
  email: string;
  name?: string;
  relationship?: string;
  /** Free-form notes, newest last. */
  notes: string[];
  lastInteractionAt?: number;
  interactionCount?: number;
  lastSubject?: string;
  /** VIPs come first in briefs and triage (docs/VOICE-TOOLS.md §13.20). */
  vip?: boolean;
  updatedAt: number;
}

export const CONTACT_PROMPT_MAX_CHARS = 600;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase().replace(/^<|>$/g, '');
}

/** Doc id = lower-cased email; '/' is the only character Firestore forbids in an id. */
export function contactDocId(email: string): string {
  return normalizeEmail(email).replace(/\//g, '%2F');
}

function contactRef(uid: string, email: string) {
  return adminDb().doc(`users/${uid}/contacts/${contactDocId(email)}`);
}

export async function rememberContact(
  uid: string,
  email: string,
  note: string,
  extra: { name?: string; relationship?: string } = {}
): Promise<ContactRecord> {
  const ref = contactRef(uid, email);
  const now = Date.now();
  const trimmed = note.trim();
  const patch: Record<string, unknown> = { email: normalizeEmail(email), updatedAt: now };
  if (trimmed) patch.notes = FieldValue.arrayUnion(trimmed);
  if (extra.name) patch.name = extra.name.trim();
  if (extra.relationship) patch.relationship = extra.relationship.trim();
  await ref.set(patch, { merge: true });
  const snap = await ref.get();
  return normalizeRecord(snap.data() as Partial<ContactRecord>, email);
}

function normalizeRecord(data: Partial<ContactRecord> | undefined, email: string): ContactRecord {
  return {
    email: data?.email || normalizeEmail(email),
    name: data?.name,
    relationship: data?.relationship,
    notes: Array.isArray(data?.notes) ? data.notes.filter((n): n is string => typeof n === 'string') : [],
    lastInteractionAt: data?.lastInteractionAt,
    interactionCount: data?.interactionCount,
    lastSubject: data?.lastSubject,
    ...(typeof data?.vip === 'boolean' ? { vip: data.vip } : {}),
    updatedAt: data?.updatedAt || 0,
  };
}

export async function recallContact(uid: string, email: string): Promise<ContactRecord | null> {
  const snap = await contactRef(uid, email).get();
  if (!snap.exists) return null;
  return normalizeRecord(snap.data() as Partial<ContactRecord>, email);
}

export async function listContacts(uid: string, max = 50): Promise<ContactRecord[]> {
  const snap = await adminDb().collection(`users/${uid}/contacts`).orderBy('updatedAt', 'desc').limit(max).get();
  return snap.docs.map((d) => normalizeRecord(d.data() as Partial<ContactRecord>, d.id));
}

/**
 * Passive touch when a thread is opened: everyone on the thread except the
 * user gets name / lastInteractionAt / interactionCount / lastSubject.
 */
export async function touchContactFromThread(uid: string, thread: EmailThread, userEmail?: string): Promise<void> {
  const last = thread.messages[thread.messages.length - 1];
  if (!last) return;
  const at = Date.parse(last.date) || Date.now();
  const subject = cleanSubject(thread.subject);
  const seen = new Map<string, string | undefined>();
  for (const p of thread.participants) {
    if (!p.email || (userEmail && sameEmail(p.email, userEmail))) continue;
    const key = normalizeEmail(p.email);
    if (!seen.has(key) || (!seen.get(key) && p.name)) seen.set(key, p.name);
  }
  if (seen.size === 0) return;
  const batch = adminDb().batch();
  for (const [email, name] of seen) {
    const patch: Record<string, unknown> = {
      email,
      lastInteractionAt: at,
      lastSubject: subject,
      interactionCount: FieldValue.increment(1),
      updatedAt: Date.now(),
    };
    if (name) patch.name = name;
    batch.set(contactRef(uid, email), patch, { merge: true });
  }
  await batch.commit();
}

/** ≤ 600 chars of contact notes for the system prompt, or '' when nothing is known. */
export async function contactNotesToPrompt(uid: string, emails: string[]): Promise<string> {
  const unique = Array.from(new Set(emails.map(normalizeEmail).filter(Boolean))).slice(0, 10);
  if (unique.length === 0) return '';
  const snaps = await adminDb().getAll(...unique.map((e) => contactRef(uid, e)));
  const lines: string[] = [];
  for (const snap of snaps) {
    if (!snap.exists) continue;
    const c = normalizeRecord(snap.data() as Partial<ContactRecord>, snap.id);
    const bits: string[] = [];
    if (c.relationship) bits.push(c.relationship);
    if (c.notes.length) bits.push(c.notes.slice(-3).join('; '));
    if (c.interactionCount) bits.push(`${c.interactionCount} past thread${c.interactionCount === 1 ? '' : 's'}`);
    if (bits.length === 0) continue;
    lines.push(`- ${c.name ? `${c.name} <${c.email}>` : c.email}: ${bits.join('. ')}`);
  }
  if (lines.length === 0) return '';
  let out = 'Known contacts:\n' + lines.join('\n');
  if (out.length > CONTACT_PROMPT_MAX_CHARS) out = out.slice(0, CONTACT_PROMPT_MAX_CHARS - 1).replace(/\n[^\n]*$/, '') + '…';
  return out;
}

export interface ContactHistoryItem {
  threadId: string;
  messageId: string;
  subject: string;
  date: number;
  from: string;
  snippet: string;
}

/** Last few exchanges with an address via Gmail search (from: / to:). */
export async function getContactHistory(options: {
  accessToken: string;
  email: string;
  max?: number;
  signal?: AbortSignal;
}): Promise<ContactHistoryItem[]> {
  const email = normalizeEmail(options.email);
  const max = options.max ?? 5;
  const ids = await listMessageIds(options.accessToken, { q: `(from:${email} OR to:${email}) -in:chats`, maxResults: max });
  const metas = await pacedMap(ids.map((m) => m.id), (id) => fetchMessageMeta(options.accessToken, id), { signal: options.signal });
  return metas
    .sort((a, b) => b.date - a.date)
    .map((m) => ({
      threadId: m.threadId,
      messageId: m.id,
      subject: m.subject || '(no subject)',
      date: m.date,
      from: m.from.name ? `${m.from.name} <${m.from.email}>` : m.from.email,
      snippet: m.snippet.slice(0, 160),
    }));
}
