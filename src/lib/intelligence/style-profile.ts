/**
 * Writing-style profile learned from the user's own sent mail.
 *
 * We fetch recent sent messages, keep only the user's fresh text (quotes and
 * signatures stripped with the same helper read-aloud uses), and ask Claude
 * Sonnet for a structured profile plus a compact `promptText` (≤ 900 chars)
 * that the brain injects into its system prompt when drafting.
 *
 * Stored at users/{uid}/settings/styleProfile.
 */
import 'server-only';
import type Anthropic from '@anthropic-ai/sdk';
import { adminDb } from '@/lib/server/firebase-admin';
import { extractTextFromHtml, stripQuotedAndSignature } from '@/lib/voice-agent';
import { listMessageIds, pacedMap } from './gmail-lite';
import { parseFrom, parseAddressList } from '@/lib/email-parsing';
import { DEFAULT_MODEL, structuredCall } from './llm';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const STYLE_PROMPT_MAX_CHARS = 900;

export interface RecipientToneHint {
  recipient: string; // name or email
  hint: string;
}

export interface StyleProfile {
  greetingHabits: string;
  signOff: string;
  formality: string;
  sentenceLength: string;
  typicalPhrases: string[];
  neverDoes: string[];
  recipientToneHints: RecipientToneHint[];
  exemplars: string[];
  /** Compact instruction block for the system prompt (≤ 900 chars). */
  promptText: string;
  generatedAt: number;
  sampleCount: number;
  /** True when the user edited promptText by hand (kept on re-learn unless they re-generate). */
  promptTextEdited?: boolean;
}

interface GmailPart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; size?: number };
  parts?: GmailPart[];
  headers?: { name: string; value: string }[];
}

interface GmailFullMessage {
  id: string;
  threadId: string;
  internalDate?: string;
  payload?: GmailPart;
}

function decodeBase64Url(str: string): string {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b64, 'base64').toString('utf8');
}

function extractBodyText(payload: GmailPart | undefined): string {
  if (!payload) return '';
  let text = '';
  let html = '';
  const walk = (p: GmailPart): void => {
    if (p.body?.data && !p.filename) {
      if (p.mimeType === 'text/plain' && !text) text = decodeBase64Url(p.body.data);
      else if (p.mimeType === 'text/html' && !html) html = decodeBase64Url(p.body.data);
    }
    for (const sub of p.parts || []) walk(sub);
  };
  walk(payload);
  return text || extractTextFromHtml(html);
}

function headerValue(payload: GmailPart | undefined, name: string): string {
  const lower = name.toLowerCase();
  return payload?.headers?.find((h) => h.name.toLowerCase() === lower)?.value || '';
}

export interface SentSample {
  to: string;
  subject: string;
  text: string;
  sentAt: number;
}

/** Fetch recent sent messages and reduce them to the user's own fresh text. */
export async function collectSentSamples(options: {
  accessToken: string;
  userEmail: string;
  sampleSize?: number;
  signal?: AbortSignal;
}): Promise<SentSample[]> {
  const sampleSize = options.sampleSize ?? 40;
  // Over-fetch a little: some sent items are empty forwards or calendar replies.
  const ids = await listMessageIds(options.accessToken, { q: 'in:sent -in:chats -filename:ics', maxResults: Math.min(100, sampleSize + 15) });
  const messages = await pacedMap(
    ids.map((m) => m.id),
    async (id) => {
      const res = await fetch(`${GMAIL_API_BASE}/messages/${id}?format=full`, {
        headers: { Authorization: `Bearer ${options.accessToken}` },
        signal: options.signal,
      });
      if (!res.ok) throw new Error(`messages.get ${id} failed: ${res.status}`);
      return (await res.json()) as GmailFullMessage;
    },
    { signal: options.signal }
  );
  const samples: SentSample[] = [];
  for (const m of messages) {
    const from = parseFrom(headerValue(m.payload, 'From'));
    if (from.email && from.email.toLowerCase() !== options.userEmail.toLowerCase()) continue;
    const raw = extractBodyText(m.payload);
    const fresh = stripQuotedAndSignature(raw).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (fresh.length < 20) continue;
    const to = parseAddressList(headerValue(m.payload, 'To')).map((p) => p.name || p.email).filter(Boolean).join(', ');
    samples.push({
      to,
      subject: headerValue(m.payload, 'Subject'),
      text: fresh.length > 1500 ? fresh.slice(0, 1500) + '…' : fresh,
      sentAt: m.internalDate ? Number(m.internalDate) : 0,
    });
    if (samples.length >= sampleSize) break;
  }
  return samples;
}

const PROFILE_TOOL: Anthropic.Tool = {
  name: 'style_profile',
  description: 'Structured description of how this person writes email.',
  input_schema: {
    type: 'object',
    properties: {
      greetingHabits: { type: 'string', description: 'How they open ("Hi Name," / no greeting / first name only)…' },
      signOff: { type: 'string', description: 'How they close, including whether they sign their name.' },
      formality: { type: 'string', description: 'One line: casual / warm-professional / formal, with nuance.' },
      sentenceLength: { type: 'string', description: 'Typical length and rhythm (short, punchy; long paragraphs…).' },
      typicalPhrases: { type: 'array', items: { type: 'string' }, description: 'Up to 8 phrases they actually use.' },
      neverDoes: { type: 'array', items: { type: 'string' }, description: 'Up to 6 things absent from their writing (no exclamation marks, never "per my last email"…).' },
      recipientToneHints: {
        type: 'array',
        maxItems: 10,
        items: {
          type: 'object',
          properties: { recipient: { type: 'string' }, hint: { type: 'string' } },
          required: ['recipient', 'hint'],
        },
        description: 'Per-recipient tone, only for recipients that appear more than once.',
      },
      exemplars: { type: 'array', maxItems: 3, items: { type: 'string' }, description: 'Three short verbatim snippets (1-3 sentences each) that typify the voice.' },
      promptText: {
        type: 'string',
        description: 'Instructions (≤ 900 characters, plain text, imperative) for an assistant drafting email as this person. Cover greeting, sign-off, formality, length, phrases to use, things to avoid.',
      },
    },
    required: ['greetingHabits', 'signOff', 'formality', 'sentenceLength', 'typicalPhrases', 'neverDoes', 'recipientToneHints', 'exemplars', 'promptText'],
  },
};

const PROFILE_SYSTEM = `You analyse a person's sent email to describe their writing voice so an assistant can draft in it. Be concrete and evidence-based: quote real habits, never invent. If the sample is thin, say so inside the fields rather than guessing. promptText must be under 900 characters.`;

function clampPrompt(text: string): string {
  const t = text.replace(/\s+\n/g, '\n').trim();
  if (t.length <= STYLE_PROMPT_MAX_CHARS) return t;
  const cut = t.slice(0, STYLE_PROMPT_MAX_CHARS);
  const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('\n'));
  return (lastStop > 400 ? cut.slice(0, lastStop + 1) : cut).trim();
}

function strArr(v: unknown, max: number): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, max) : [];
}

function profileRef(uid: string) {
  return adminDb().doc(`users/${uid}/settings/styleProfile`);
}

export async function learnStyleProfile(options: {
  uid: string;
  accessToken: string;
  userEmail: string;
  sampleSize?: number;
  signal?: AbortSignal;
}): Promise<StyleProfile> {
  const samples = await collectSentSamples(options);
  if (samples.length < 3) {
    throw new Error(`Not enough sent mail to learn from (found ${samples.length} usable messages; need at least 3).`);
  }
  const user = samples
    .map((s, i) => `--- Sample ${i + 1} (to: ${s.to || 'unknown'}; subject: ${s.subject || '(none)'}) ---\n${s.text}`)
    .join('\n\n');
  const raw = (await structuredCall({
    model: DEFAULT_MODEL,
    system: PROFILE_SYSTEM,
    user: `Owner: ${options.userEmail}\n\n${user}`,
    tool: PROFILE_TOOL,
    maxTokens: 2500,
    signal: options.signal,
  })) as Record<string, unknown>;

  const hintsRaw = Array.isArray(raw.recipientToneHints) ? (raw.recipientToneHints as unknown[]) : [];
  const recipientToneHints: RecipientToneHint[] = hintsRaw
    .filter((h): h is { recipient: string; hint: string } => {
      const o = h as { recipient?: unknown; hint?: unknown };
      return typeof o?.recipient === 'string' && typeof o?.hint === 'string';
    })
    .slice(0, 10)
    .map((h) => ({ recipient: h.recipient.trim(), hint: h.hint.trim() }));

  const profile: StyleProfile = {
    greetingHabits: String(raw.greetingHabits || ''),
    signOff: String(raw.signOff || ''),
    formality: String(raw.formality || ''),
    sentenceLength: String(raw.sentenceLength || ''),
    typicalPhrases: strArr(raw.typicalPhrases, 8),
    neverDoes: strArr(raw.neverDoes, 6),
    recipientToneHints,
    exemplars: strArr(raw.exemplars, 3).map((e) => e.slice(0, 400)),
    promptText: clampPrompt(String(raw.promptText || '')),
    generatedAt: Date.now(),
    sampleCount: samples.length,
    promptTextEdited: false,
  };
  await profileRef(options.uid).set(profile);
  return profile;
}

export async function getStyleProfile(uid: string): Promise<StyleProfile | null> {
  const snap = await profileRef(uid).get();
  if (!snap.exists) return null;
  return snap.data() as StyleProfile;
}

/** User edited the prompt text in settings. Keeps the rest of the profile. */
export async function saveStylePromptText(uid: string, promptText: string): Promise<StyleProfile | null> {
  const text = clampPrompt(promptText);
  const ref = profileRef(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    const minimal: StyleProfile = {
      greetingHabits: '',
      signOff: '',
      formality: '',
      sentenceLength: '',
      typicalPhrases: [],
      neverDoes: [],
      recipientToneHints: [],
      exemplars: [],
      promptText: text,
      generatedAt: Date.now(),
      sampleCount: 0,
      promptTextEdited: true,
    };
    await ref.set(minimal);
    return minimal;
  }
  await ref.set({ promptText: text, promptTextEdited: true }, { merge: true });
  return { ...(snap.data() as StyleProfile), promptText: text, promptTextEdited: true };
}

/** Convenience for the brain: the prompt block or '' when no profile exists. */
export async function getStylePromptText(uid: string): Promise<string> {
  const p = await getStyleProfile(uid);
  return p?.promptText || '';
}
