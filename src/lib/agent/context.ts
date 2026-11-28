/**
 * Loads the per-user context the prompt needs: drafting preferences
 * (users/{uid}/settings/preferences) and the learned style profile
 * (lib/intelligence/style-profile) for the stable system prompt, and contact
 * notes for a thread's participants (lib/intelligence/contacts) for its
 * THREAD OPENED block. Every loader is isolated: a failure logs a warning and
 * the prompt simply omits that section.
 */
import 'server-only';
import type { AIDraftingPreferences, EmailThread } from '@/types';
import { adminDb } from '@/lib/server/firebase-admin';
import { contactNotesToPrompt, touchContactFromThread } from '@/lib/intelligence/contacts';
import { getStylePromptText } from '@/lib/intelligence/style-profile';
import { DEFAULT_VOICE_STYLE, type VoiceStyle } from './types';
import { coerceVoiceStyle } from './voice-style';

/** What the stable system prompt needs: the same for every turn of this user. */
export interface StableUserContext {
  draftingPreferences?: AIDraftingPreferences;
  styleProfileText?: string;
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

/** Drafting preferences and style profile (both go in the cached system prompt). */
export async function loadStableUserContext(uid: string): Promise<StableUserContext> {
  const [draftingPreferences, styleProfileText] = await Promise.all([
    safe('preferences', loadPreferences(uid)),
    safe('styleProfile', loadStyleProfile(uid)),
  ]);
  return { draftingPreferences, styleProfileText };
}

/** "Known contacts:" block for a thread's participants — part of its THREAD OPENED block, loaded once per thread. */
export async function loadThreadContactNotes(uid: string, thread: EmailThread | null, userEmail: string): Promise<string | undefined> {
  return safe('contacts', loadContactNotes(uid, participantEmails(thread, userEmail)));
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

/** The user's voice preferences (users/{uid}/settings/voiceStyle); the defaults when absent or unreadable. */
export async function loadVoiceStyle(uid: string): Promise<VoiceStyle> {
  const stored = await safe('voiceStyle', adminDb().doc(`users/${uid}/settings/voiceStyle`).get());
  return stored?.exists ? coerceVoiceStyle(stored.data()) : { ...DEFAULT_VOICE_STYLE, instructions: [] };
}

export async function saveVoiceStyle(uid: string, style: VoiceStyle): Promise<void> {
  await adminDb().doc(`users/${uid}/settings/voiceStyle`).set(style);
}
