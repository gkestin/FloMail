/**
 * The person index (docs/VOICE-TOOLS.md §3.2 step 1, §13.13): who "Maya" is when
 * the user says it. users/{uid}/agentIndex/people holds ≤ 3,000 entries
 * harvested from To/Cc of the user's sent mail (up to 500 messages nightly,
 * ~100 more when a voice session opens), merged with contact memory; kept in
 * memory per instance. Matching is by spelling AND sound (STT mishears: "Maia",
 * "Myra" → Maya), weighted by how often and how recently the user wrote to them.
 * No People API.
 */
import { adminDb } from '@/lib/server/firebase-admin';
import { listContacts } from '@/lib/intelligence/contacts';
import { isAutomatedAddress } from '@/lib/intelligence/heuristics';
import type { MailBackend } from './mail-backend';

export interface PersonEntry {
  name?: string;
  email: string;
  /** Messages the user sent to them (harvest) or interactions (contacts). */
  count: number;
  /** Epoch ms of the latest. */
  last: number;
  vip?: boolean;
}

export interface PersonMatch extends PersonEntry {
  score: number;
}

export interface Resolution {
  /** Best first; empty = nobody known by that name. */
  matches: PersonMatch[];
  /** Two strong candidates for different people: ask ("Maya Chen or Maya Patel?"). */
  ambiguous: boolean;
}

export const PEOPLE_MAX = 3000;
const HARVEST_NIGHTLY = 500;
export const HARVEST_TOP_UP = 100;
const CACHE_MS = 10 * 60_000;

const docPath = (uid: string): string => `users/${uid}/agentIndex/people`;
const cache = new Map<string, { at: number; entries: PersonEntry[] }>();

/** Tests and the harvester drop the in-memory copy. */
export function forgetPeople(uid?: string): void {
  if (uid) cache.delete(uid);
  else cache.clear();
}

export async function loadPeople(uid: string, now: number = Date.now()): Promise<PersonEntry[]> {
  const hit = cache.get(uid);
  if (hit && now - hit.at < CACHE_MS) return hit.entries;
  const [snap, contacts] = await Promise.all([
    adminDb().doc(docPath(uid)).get().catch(() => null),
    listContacts(uid, 200).catch(() => []),
  ]);
  const stored = (snap?.exists ? (snap.data()?.entries as PersonEntry[] | undefined) : undefined) || [];
  const byEmail = new Map(stored.map((e) => [e.email.toLowerCase(), { ...e }]));
  for (const c of contacts) {
    const key = c.email.toLowerCase();
    const known = byEmail.get(key);
    const vip = (c as { vip?: boolean }).vip;
    if (known) {
      known.name = known.name || c.name;
      if (vip !== undefined) known.vip = vip;
    } else byEmail.set(key, { email: key, name: c.name, count: c.interactionCount || 1, last: c.lastInteractionAt || 0, ...(vip !== undefined ? { vip } : {}) });
  }
  const entries = [...byEmail.values()];
  cache.set(uid, { at: now, entries });
  return entries;
}

/** Merges recipients into the stored index (count ↑, latest date), capped at PEOPLE_MAX by weight. */
export function mergePeople(existing: PersonEntry[], seen: Array<{ name?: string; email: string; at: number }>): PersonEntry[] {
  const byEmail = new Map(existing.map((e) => [e.email.toLowerCase(), { ...e }]));
  for (const s of seen) {
    const email = s.email.toLowerCase();
    if (!email.includes('@') || isAutomatedAddress(email)) continue;
    const e = byEmail.get(email);
    if (e) {
      e.count += 1;
      e.last = Math.max(e.last, s.at);
      if (!e.name && s.name) e.name = s.name;
    } else byEmail.set(email, { email, ...(s.name ? { name: s.name } : {}), count: 1, last: s.at });
  }
  return [...byEmail.values()].sort((a, b) => b.count - a.count || b.last - a.last).slice(0, PEOPLE_MAX);
}

/**
 * Reads the To/Cc of the user's latest sent messages and merges them into the index
 * (nightly: 500; when a voice session opens: a ~100-message top-up). Never throws.
 */
export async function harvestPeople(uid: string, mail: Pick<MailBackend, 'search' | 'messageHeaders'>, userEmail: string, max: number = HARVEST_NIGHTLY): Promise<number> {
  try {
    const page = await mail.search('in:sent', { max });
    const ids = page.messages.map((m) => m.id).slice(0, max);
    const seen: Array<{ name?: string; email: string; at: number }> = [];
    for (let i = 0; i < ids.length; i += 25) {
      for (const m of await mail.messageHeaders(ids.slice(i, i + 25))) {
        for (const r of [...m.to, ...m.cc]) if (r.email.toLowerCase() !== userEmail.toLowerCase()) seen.push({ name: r.name, email: r.email, at: m.date });
      }
    }
    const ref = adminDb().doc(docPath(uid));
    const snap = await ref.get();
    const entries = mergePeople(((snap.exists ? snap.data()?.entries : undefined) as PersonEntry[]) || [], seen);
    await ref.set({ entries, updatedAt: Date.now() });
    forgetPeople(uid);
    return seen.length;
  } catch (e) {
    console.warn('[people] harvest failed', uid, e instanceof Error ? e.message : e);
    return 0;
  }
}

/** How old the index may get before a voice session's open tops it up. */
const TOP_UP_AFTER_MS = 20 * 3_600_000;

/** A voice session opened: a ~100-message top-up when the index is missing or old. Never throws. */
export async function topUpPeople(uid: string, mail: MailBackend, userEmail: string, now: number = Date.now()): Promise<void> {
  try {
    const snap = await adminDb().doc(docPath(uid)).get();
    const updatedAt = snap.exists ? (snap.data()?.updatedAt as number | undefined) : undefined;
    if (updatedAt && now - updatedAt < TOP_UP_AFTER_MS) return;
    await harvestPeople(uid, mail, userEmail, HARVEST_TOP_UP);
  } catch (e) {
    console.warn('[people] top-up failed', uid, e instanceof Error ? e.message : e);
  }
}

// ---------------------------------------------------------------------------
// Matching: spelling (edit distance) and sound (a small phonetic key)
// ---------------------------------------------------------------------------

/** Levenshtein distance, capped (cheap for names). */
export function editDistance(a: string, b: string, cap = 3): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * A small sound key (in the spirit of Metaphone): vowels after the first letter
 * dropped, look-alike sounds folded, doubles collapsed. "Maya", "Maia", "Mya" → "M";
 * "Kristin", "Christine" → "KRSTN".
 */
export function soundKey(word: string): string {
  let w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return '';
  w = w.replace(/^kn|^gn|^pn|^wr/, (m) => m[1]).replace(/^x/, 's').replace(/^wh/, 'w');
  w = w.replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/sch/g, 'sk').replace(/ch/g, 'k').replace(/sh/g, 's').replace(/th/g, 't').replace(/gh/g, 'g');
  w = w.replace(/c(?=[iey])/g, 's').replace(/c/g, 'k').replace(/q/g, 'k').replace(/x/g, 'ks').replace(/z/g, 's').replace(/v/g, 'f').replace(/dg/g, 'j');
  const first = w[0];
  const rest = w.slice(1).replace(/[aeiouyhw]/g, '');
  return `${first}${rest}`.replace(/(.)\1+/g, '$1').toUpperCase();
}

const TITLES = /^(the|my|dr|prof|professor|mr|mrs|ms|miss|mx)$/;

function tokens(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9@.\s'-]/g, ' ').split(/[\s.]+/).filter((t) => t && !TITLES.test(t));
}

function tokenScore(said: string, name: string): number {
  if (said === name) return 1;
  if (name.startsWith(said) && said.length >= 3) return 0.85;
  const d = editDistance(said, name, 2);
  if (said.length >= 4 && d === 1) return 0.75;
  if (said.length >= 3 && soundKey(said) === soundKey(name) && said[0] === name[0]) return 0.7;
  if (said.length >= 6 && d === 2) return 0.5;
  return 0;
}

/** How well `said` ("Maya", "Maya Chen", "the registrar", "maya@x.edu") names `entry`, 0..1. */
export function nameScore(said: string, entry: Pick<PersonEntry, 'name' | 'email'>): number {
  const s = said.trim().toLowerCase();
  if (!s) return 0;
  if (s.includes('@')) return s === entry.email.toLowerCase() ? 1 : 0;
  const saidTokens = tokens(s);
  const nameTokens = [...tokens(entry.name || ''), ...tokens(entry.email.split('@')[0].replace(/[._-]+/g, ' '))];
  if (!saidTokens.length || !nameTokens.length) return 0;
  let total = 0;
  for (const t of saidTokens) total += Math.max(0, ...nameTokens.map((n) => tokenScore(t, n)));
  return total / saidTokens.length;
}

/** Frequency and recency on top of the name match (a person written to weekly beats one from 2019). */
function weight(entry: PersonEntry, now: number): number {
  const days = entry.last ? (now - entry.last) / 86_400_000 : 365;
  return Math.min(1, Math.log10(1 + entry.count) / 2) * 0.6 + Math.max(0, 1 - days / 365) * 0.4 + (entry.vip ? 0.1 : 0);
}

export function resolvePerson(said: string, entries: readonly PersonEntry[], now: number = Date.now()): Resolution {
  const matches: PersonMatch[] = [];
  for (const e of entries) {
    const n = nameScore(said, e);
    if (n < 0.5) continue;
    matches.push({ ...e, score: n * 0.8 + weight(e, now) * 0.2 });
  }
  matches.sort((a, b) => b.score - a.score);
  const [a, b] = matches;
  // Two people answer to the name about equally well (both full name matches, close weights): ask.
  const ambiguous = !!a && !!b && nameScore(said, b) >= 0.85 && nameScore(said, a) - nameScore(said, b) < 0.1 && a.score - b.score < 0.08 && (a.name || a.email) !== (b.name || b.email);
  return { matches: matches.slice(0, 5), ambiguous };
}
