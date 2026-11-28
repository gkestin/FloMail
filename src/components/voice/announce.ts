/**
 * What a screen reader hears from the voice transcript. The transcript itself
 * is NOT a live region: interim words and captions change several times a
 * second, and the agent's captions are already being spoken by the voice.
 * Only final items that are not spoken are announced, once each. Pure.
 */
import type { TranscriptItem } from '@/lib/agent/view-model';

/** Text to announce for `item`, or null. `spoken`: the voice is saying (or has said) this item. */
export function announcementFor(item: TranscriptItem, spoken: boolean): string | null {
  switch (item.kind) {
    case 'assistant':
      return spoken || item.streaming || !item.text.trim() ? null : item.text;
    case 'action':
      return item.undone ? `${item.label} (undone)` : item.label;
    case 'sent':
      return `Sent to ${item.to.join(', ')}`;
    case 'notice':
      return item.text;
    case 'tool':
      return item.status === 'failed' ? `${item.label} failed` : null;
    default:
      // The user's own words (interim or final), read-aloud blocks, dividers and cards.
      return null;
  }
}

/** The newest announcement among the items of this visit (index >= `from`). */
export function latestAnnouncement(items: readonly TranscriptItem[], from: number, spoken: (id: string) => boolean): { id: string; text: string } | null {
  for (let i = items.length - 1; i >= Math.max(0, from); i--) {
    const text = announcementFor(items[i], spoken(items[i].id));
    if (text) return { id: items[i].id, text };
  }
  return null;
}
