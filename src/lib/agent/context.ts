/**
 * Loads the per-user context the prompt needs: drafting preferences
 * (users/{uid}/settings/preferences), the learned style profile
 * (lib/intelligence/style-profile) and contact notes for the focus thread's
 * participants (lib/intelligence/contacts). Every loader is isolated: a
 * failure logs a warning and the prompt simply omits that section.
 */
import 'server-only';
import type { AIDraftingPreferences, EmailThread } from '@/types';
import { adminDb } from '@/lib/server/firebase-admin';
import { contactNotesToPrompt, touchContactFromThread } from '@/lib/intelligence/contacts';
import { getStylePromptText } from '@/lib/intelligence/style-profile';

export interface UserContext {
  draftingPreferences?: AIDraftingPreferences;
  styleProfileText?: string;
  /** "Known contacts:\n- …" block from contactNotesToPrompt, or undefined when nothing is known. */
  contactNotesText?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

async function loadPreferences(uid: string): Promise<AIDraftingPreferences | undefined> {
  const snap = await adminDb().doc(`users/${uid}/settings/preferences`).get();
  const prefs = asRecord(snap.get('aiDraftingPreferences'));
  if (!prefs) return undefined;
  return {
    userName: typeof prefs.userName === 'string' ? prefs.userName : '',
    tones: Array.isArray(prefs.tones) ? (prefs.tones as AIDraftingPreferences['tones']) : [],
    length: typeof prefs.length === 'string' ? (prefs.length as AIDraftingPreferences['length']) : undefined,
    useExclamations: typeof prefs.useExclamations === 'boolean' ? prefs.useExclamations : undefined,
    signOffStyle: typeof prefs.signOffStyle === 'string' ? (prefs.signOffStyle as AIDraftingPreferences['signOffStyle']) : 'none',
    customSignOff: typeof prefs.customSignOff === 'string' ? prefs.customSignOff : undefined,
    customInstructions: typeof prefs.customInstructions === 'string' ? prefs.customInstructions : undefined,
  };
}

async function loadStyleProfile(uid: string): Promise<string | undefined> {
  const text = await getStylePromptText(uid);
  return text.trim() ? text : undefined;
}

async function loadContactNotes(uid: string, emails: string[]): Promise<string | undefined> {
  if (!emails.length) return undefined;
  const text = await contactNotesToPrompt(uid, emails);
  return text.trim() ? text : undefined;
}

function participantEmails(thread: EmailThread | null, userEmail: string): string[] {
  if (!thread) return [];
  return thread.participants.map((p) => p.email).filter((e) => e && e.toLowerCase() !== userEmail.toLowerCase());
}

async function safe<T>(label: string, p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    console.warn(`[agent/context] ${label} unavailable`, e instanceof Error ? e.message : e);
    return undefined;
  }
}

export async function loadUserContext(uid: string, userEmail: string, thread: EmailThread | null | Promise<EmailThread | null>): Promise<UserContext> {
  // Preferences and style profile do not depend on the thread: fetch them while Gmail answers.
  const prefsP = safe('preferences', loadPreferences(uid));
  const styleP = safe('styleProfile', loadStyleProfile(uid));
  const resolved = await thread;
  const [draftingPreferences, styleProfileText, contactNotesText] = await Promise.all([
    prefsP,
    styleP,
    safe('contacts', loadContactNotes(uid, participantEmails(resolved, userEmail))),
  ]);
  return { draftingPreferences, styleProfileText, contactNotesText };
}

/**
 * Fire-and-forget: bump interaction stats for everyone on the focus thread so
 * "who is this?" has an answer next time. Never throws, never awaited by the turn.
 */
export function touchFocusThreadContacts(uid: string, thread: EmailThread | null, userEmail: string): void {
  if (!thread) return;
  touchContactFromThread(uid, thread, userEmail).catch((e) => {
    console.warn('[agent/context] contact touch failed', e instanceof Error ? e.message : e);
  });
}
