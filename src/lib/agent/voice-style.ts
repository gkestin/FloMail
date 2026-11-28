/**
 * Standing preferences about how the voice agent talks (docs/VOICE-V3.md §9.7,
 * docs/VOICE-UX.md §8.1), stored at users/{uid}/settings/voiceStyle (load/save in
 * context.ts). The speech policy (canned lines), the intro code and the voice
 * system prompt all read this one document, so "don't say the title" holds for
 * the app's own lines as well as for the model. Written by set_voice_preference
 * (and the settings UI). Pure.
 */
import { DEFAULT_VOICE_STYLE, type VoiceStyle } from './types';

export const MAX_STYLE_INSTRUCTIONS = 12;
export const MAX_STYLE_INSTRUCTION_CHARS = 200;
const CONFIRMATIONS: readonly VoiceStyle['confirmations'][] = ['auto', 'silent', 'short', 'named'];
const INTROS: readonly VoiceStyle['intros'][] = ['auto', 'short', 'full'];

function cleanInstruction(text: string): string {
  return text.replace(/[<>‹›]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_STYLE_INSTRUCTION_CHARS);
}

/** Pure: whatever is stored (or sent) as a valid VoiceStyle. */
export function coerceVoiceStyle(value: unknown): VoiceStyle {
  const v = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const confirmations = CONFIRMATIONS.find((c) => c === v.confirmations) ?? DEFAULT_VOICE_STYLE.confirmations;
  const intros = INTROS.find((i) => i === v.intros) ?? DEFAULT_VOICE_STYLE.intros;
  const instructions = Array.isArray(v.instructions)
    ? [...new Set(v.instructions.filter((i): i is string => typeof i === 'string').map(cleanInstruction).filter(Boolean))].slice(0, MAX_STYLE_INSTRUCTIONS)
    : [];
  return { confirmations, intros, instructions, ...(typeof v.updatedAt === 'number' ? { updatedAt: v.updatedAt } : {}) };
}

export interface PreferenceChange {
  confirmations?: VoiceStyle['confirmations'];
  intros?: VoiceStyle['intros'];
  addInstruction?: string;
  removeInstruction?: string;
}

/** Pure: the style after a change, and what changed (empty when nothing did). */
export function applyPreference(style: VoiceStyle, change: PreferenceChange, now: number): { style: VoiceStyle; changed: string[] } {
  const next: VoiceStyle = { ...style, instructions: [...style.instructions] };
  const changed: string[] = [];
  if (change.confirmations && change.confirmations !== style.confirmations) {
    next.confirmations = change.confirmations;
    changed.push('confirmations');
  }
  if (change.intros && change.intros !== style.intros) {
    next.intros = change.intros;
    changed.push('intros');
  }
  const remove = change.removeInstruction ? cleanInstruction(change.removeInstruction).toLowerCase() : '';
  if (remove) {
    const kept = next.instructions.filter((i) => !i.toLowerCase().includes(remove) && !remove.includes(i.toLowerCase()));
    if (kept.length !== next.instructions.length) {
      next.instructions = kept;
      changed.push('removed');
    }
  }
  const add = change.addInstruction ? cleanInstruction(change.addInstruction) : '';
  if (add && !next.instructions.some((i) => i.toLowerCase() === add.toLowerCase())) {
    next.instructions = [...next.instructions, add].slice(-MAX_STYLE_INSTRUCTIONS);
    changed.push('added');
  }
  if (changed.length) next.updatedAt = now;
  return { style: next, changed };
}

const CONFIRMATION_WORDS: Record<VoiceStyle['confirmations'], string> = {
  auto: 'confirmations — automatic',
  silent: 'confirmations — sound only',
  short: 'confirmations — one word',
  named: 'confirmations — name the email',
};
const INTRO_WORDS: Record<VoiceStyle['intros'], string> = {
  auto: 'intros — sender and gist',
  short: 'intros — gist only',
  full: 'intros — with the subject',
};

/** "Saved: no titles" — the outcome-slot label of a saved preference (the client adds "· Edit"). */
export function preferenceLabel(change: PreferenceChange, changed: string[]): string {
  const parts: string[] = [];
  if (changed.includes('added') && change.addInstruction) parts.push(`“${cleanInstruction(change.addInstruction)}”`);
  if (changed.includes('confirmations') && change.confirmations) parts.push(CONFIRMATION_WORDS[change.confirmations]);
  if (changed.includes('intros') && change.intros) parts.push(INTRO_WORDS[change.intros]);
  if (changed.includes('removed') && change.removeInstruction) return `Removed: “${cleanInstruction(change.removeInstruction)}”`;
  return parts.length ? `Saved: ${parts.join(' · ')}` : 'Saved';
}

/** The voice system prompt's section with the user's standing preferences ('' when they are all default). */
export function voiceStyleSection(style: VoiceStyle | undefined): string {
  if (!style) return '';
  const lines: string[] = [];
  if (style.confirmations !== 'auto') lines.push(`- Confirmations of the app's actions: ${CONFIRMATION_WORDS[style.confirmations].replace('confirmations — ', '')}.`);
  if (style.intros !== 'auto') lines.push(`- Introducing an email: ${INTRO_WORDS[style.intros].replace('intros — ', '')}.`);
  for (const i of style.instructions) lines.push(`- "${i}"`);
  if (!lines.length) return '';
  return `HOW THE USER WANTS YOU TO TALK — their own standing preferences, saved with set_voice_preference. Follow them in everything you say; they outrank the style rules above:\n${lines.join('\n')}`;
}
