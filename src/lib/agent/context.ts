/**
 * Loads the per-user context the prompt needs: drafting preferences
 * (users/{uid}/settings/preferences), the style profile and contact notes.
 *
 * The style profile and contacts are written by another workstream; they are
 * read DEFENSIVELY (any shape, any failure → ignored).
 */
import 'server-only';
import type { AIDraftingPreferences, EmailThread } from '@/types';
import { adminDb } from '@/lib/server/firebase-admin';
import type { ContactNote } from './prompt';

export interface UserContext {
  draftingPreferences?: AIDraftingPreferences;
  styleProfileText?: string;
  contactNotes?: ContactNote[];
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
  const snap = await adminDb().doc(`users/${uid}/settings/styleProfile`).get();
  const text = snap.get('promptText');
  return typeof text === 'string' && text.trim() ? text : undefined;
}

async function loadContactNotes(uid: string, emails: string[]): Promise<ContactNote[]> {
  const unique = Array.from(new Set(emails.map((e) => e.toLowerCase()).filter(Boolean))).slice(0, 8);
  if (!unique.length) return [];
  const refs = unique.map((e) => adminDb().doc(`users/${uid}/contacts/${e}`));
  const snaps = await adminDb().getAll(...refs);
  const notes: ContactNote[] = [];
  snaps.forEach((snap, i) => {
    if (!snap.exists) return;
    const data = asRecord(snap.data()) || {};
    const text = typeof data.notes === 'string' ? data.notes : typeof data.summary === 'string' ? data.summary : '';
    if (!text.trim()) return;
    notes.push({ email: unique[i], name: typeof data.name === 'string' ? data.name : undefined, notes: text });
  });
  return notes;
}

function participantEmails(thread: EmailThread | null, userEmail: string): string[] {
  if (!thread) return [];
  return thread.participants.map((p) => p.email).filter((e) => e.toLowerCase() !== userEmail.toLowerCase());
}

async function safe<T>(label: string, p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    console.warn(`[agent/context] ${label} unavailable`, e instanceof Error ? e.message : e);
    return undefined;
  }
}

export async function loadUserContext(uid: string, userEmail: string, thread: EmailThread | null): Promise<UserContext> {
  const [draftingPreferences, styleProfileText, contactNotes] = await Promise.all([
    safe('preferences', loadPreferences(uid)),
    safe('styleProfile', loadStyleProfile(uid)),
    safe('contacts', loadContactNotes(uid, participantEmails(thread, userEmail))),
  ]);
  return { draftingPreferences, styleProfileText, contactNotes };
}
