/**
 * Pure renderers for an InboxBrief: the spoken headline (voice) and the compact
 * text block returned to the model / shown in chat. Wording follows
 * docs/UX-INTENT.md ("3 need you: X about …, Y about … Want to start with X?").
 */
import type { BriefItem, InboxBrief, WaitingOnItem } from '@/lib/agent/types';
import { spokenSubject } from './heuristics';

function spokenName(from: string): string {
  // `from` on a BriefItem is "Name <email>" or just a name/email.
  const name = from.replace(/<[^>]*>/g, '').replace(/"/g, '').trim() || from.trim();
  if (name.includes('@')) return name.split('@')[0];
  const first = name.split(/\s+/)[0];
  return first || name;
}

function joinSpoken(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

export interface SpokenOptions {
  /** How many "needs you" items to name (default 3). */
  max?: number;
  /** When true the brief is being re-read later in a session: shorter form. */
  returning?: boolean;
}

/** One spoken sentence or two, no markdown, no URLs. */
export function briefToSpoken(brief: InboxBrief, options: SpokenOptions = {}): string {
  const max = options.max ?? 3;
  const needs = brief.items.filter((i) => i.category === 'needs_you');
  const n = brief.counts.needs_you;

  if (n === 0) {
    const noise = brief.counts.noise;
    const fyi = brief.counts.fyi;
    if (options.returning) return 'How can I help?';
    const tail = noise > 0 ? ` Want me to clean up the ${noise === 1 ? 'one noisy thread' : `${noise} noisy ones`}?` : ' How can I help?';
    const fyiPart = fyi > 0 ? ` ${fyi} ${fyi === 1 ? 'is' : 'are'} just FYI.` : '';
    return `Nothing needs you right now.${fyiPart}${tail}`;
  }

  const top = needs.slice(0, max);
  const named = top.map((i) => `${spokenName(i.from)} about ${spokenSubject(i.subject)}`);
  const first = spokenName(top[0].from);
  const lead = n > max ? `${n} need you. Top ${max === 3 ? 'three' : max}: ` : `${n} need${n === 1 ? 's' : ''} you: `;
  return `${lead}${joinSpoken(named)}. Want to start with ${first}?`;
}

function ago(ms: number, now: number): string {
  const mins = Math.max(0, Math.round((now - ms) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function itemLine(i: BriefItem, idx: number): string {
  return `${idx}. ${i.from} — "${i.subject}" — ${i.reason} [thread ${i.threadId}]`;
}

function waitingLine(w: WaitingOnItem, idx: number): string {
  return `${idx}. ${w.to} — "${w.subject}" — ${w.daysWaiting} day${w.daysWaiting === 1 ? '' : 's'} [thread ${w.threadId}]`;
}

/** Compact text for the model and the chat transcript. */
export function briefToText(brief: InboxBrief, now: number = Date.now()): string {
  const needs = brief.items.filter((i) => i.category === 'needs_you');
  const fyi = brief.items.filter((i) => i.category === 'fyi');
  const noise = brief.items.filter((i) => i.category === 'noise');
  const lines: string[] = [];
  lines.push(
    `Inbox brief (generated ${ago(brief.generatedAt, now)}): ${brief.counts.needs_you} need you, ${brief.counts.fyi} FYI, ${brief.counts.noise} noise.`
  );
  if (needs.length) {
    lines.push('Needs you (priority order):');
    needs.slice(0, 10).forEach((i, k) => lines.push(itemLine(i, k + 1)));
    if (needs.length > 10) lines.push(`…and ${needs.length - 10} more.`);
  }
  if (fyi.length) {
    lines.push('FYI:');
    fyi.slice(0, 6).forEach((i, k) => lines.push(itemLine(i, k + 1)));
    if (fyi.length > 6) lines.push(`…and ${fyi.length - 6} more.`);
  }
  if (noise.length) {
    const senders = Array.from(new Set(noise.map((i) => spokenName(i.from)))).slice(0, 4).join(', ');
    lines.push(`Noise: ${noise.length} (${senders}${noise.length > 4 ? ', …' : ''}). Offer "clean up the noise" (batch_action category noise).`);
  }
  if (brief.waitingOn && brief.waitingOn.length) {
    lines.push(`Waiting on ${brief.waitingOn.length}:`);
    brief.waitingOn.slice(0, 5).forEach((w, k) => lines.push(waitingLine(w, k + 1)));
  }
  return lines.join('\n');
}

/** Spoken form of the waiting-on list ("You're waiting on 3 people: …"). */
export function waitingOnToSpoken(items: WaitingOnItem[], max = 3): string {
  if (items.length === 0) return "You're not waiting on anyone right now.";
  const named = items.slice(0, max).map((w) => `${w.to.split(/\s+/)[0]} about ${spokenSubject(w.subject)}, ${w.daysWaiting} day${w.daysWaiting === 1 ? '' : 's'}`);
  const more = items.length > max ? `, and ${items.length - max} more` : '';
  return `You're waiting on ${items.length} ${items.length === 1 ? 'person' : 'people'}: ${joinSpoken(named)}${more}. Want me to draft a follow-up?`;
}
