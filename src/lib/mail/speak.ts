/**
 * What is spoken of one email (docs/RENDERING.md §6.2, VOICE-UX §9): the blocks a thoughtful
 * assistant reads, in order, each as display sentences (the reading view shows exactly what is
 * heard; number/URL normalization for the voice happens later in toSpeech, per sentence).
 *
 *   spoken      body and forwarded text: paragraphs, headings, list items
 *   summarized  "Forwarded message from Lena Fischer, sent November 3: Venue photos."
 *               tables ("A table, 5 rows by 3 columns: Time, Team, Room." + small tables row by row)
 *               images by meaningful alt text ("Image: Main hall with round tables.")
 *               invitations ("Invitation: Grant proposal check-in, Tuesday, December 1, 3 – 3:30 PM, Room 204.")
 *               buttons when there are few ("Button: Track your package.")
 *   skipped     quotes, signatures, mail-app lines, disclaimers, footers, banners, preheaders,
 *               view-in-browser, social rows, logos, tracking pixels, separators, recipients
 *   counted     other images ("2 images."), attachments ("Attachment: q3.xlsx.")
 */
import type { CalendarEvent } from './calendar';
import { durationMinutes } from './calendar';
import { isMeaninglessAlt } from './lexicon';
import type { MailBlock, MailDoc } from './types';

export type SpokenKind = 'paragraph' | 'heading' | 'list_item' | 'table' | 'image' | 'note' | 'attachment';

export interface SpokenBlock {
  kind: SpokenKind;
  /** Display text of the block, split into sentences later by the read plan. */
  text: string;
  /** For the reader views: the source block (rows of a table, image src …). */
  source?: MailBlock;
}

const SPOKEN_ZONES = new Set(['body', 'forward']);

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** "Mon, Nov 23, 2026 at 11:02 AM" / "November 3, 2026 at 4:12:09 PM CST" / "23 Nov 2026" → "November 23" (time-zone free; null if unknown). */
export function friendlyDate(raw: string | undefined, nowYear = new Date().getUTCFullYear()): string | null {
  if (!raw) return null;
  const t = raw.toLowerCase();
  let month = -1;
  let day = 0;
  let year = 0;
  const md = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/.exec(t);
  const dm = /\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:\s+(\d{4}))?/.exec(t);
  if (md) {
    month = MONTHS.findIndex((m) => m.startsWith(md[1].slice(0, 3)));
    day = parseInt(md[2], 10);
    year = md[3] ? parseInt(md[3], 10) : 0;
  } else if (dm) {
    month = MONTHS.findIndex((m) => m.startsWith(dm[2].slice(0, 3)));
    day = parseInt(dm[1], 10);
    year = dm[3] ? parseInt(dm[3], 10) : 0;
  }
  if (month < 0 || day < 1 || day > 31) return null;
  const name = MONTHS[month][0].toUpperCase() + MONTHS[month].slice(1);
  return `${name} ${day}${year && year !== nowYear ? `, ${year}` : ''}`;
}

function tableSentences(b: MailBlock): string {
  const rows = b.rows || [];
  if (!rows.length) return '';
  const header = b.header ? rows[0] : null;
  const body = header ? rows.slice(1) : rows;
  const cols = Math.max(...rows.map((r) => r.length));
  // Two-column label/value tables (receipts, itineraries) read as "Label: value."
  const keyValue = !header && cols === 2 && body.every((r) => r.length === 2 && r[0].length <= 40);
  if (keyValue && body.length <= 12) return body.map((r) => `${r[0].replace(/:$/, '')}: ${r[1]}.`).join(' ');
  const shape = `A table, ${body.length} ${body.length === 1 ? 'row' : 'rows'} by ${cols} ${cols === 1 ? 'column' : 'columns'}${header ? `: ${header.filter(Boolean).join(', ')}` : ''}.`;
  if (body.length > 8 || cols > 5) return shape;
  const lines = body.map((r) => `${r.filter((c) => c.trim()).join(', ')}.`);
  return [shape, ...lines].join(' ');
}

/** A sentence for the time of an event, in the event's own time zone (deterministic on server and client). */
export function eventWhen(ev: CalendarEvent, tz?: string): string {
  if (!ev.start) return '';
  const zone = tz || ev.tzid || 'UTC';
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: zone }).format(ev.start);
  if (ev.allDay) return `${day}, all day`;
  const time = (t: number): string => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone }).format(t).replace(':00', '');
  const mins = durationMinutes(ev);
  const zoneName = !tz && ev.tzid ? ` ${shortZone(ev.tzid)}` : '';
  return `${day}, ${time(ev.start)}${ev.end && mins !== null && mins < 24 * 60 ? ` to ${time(ev.end)}` : ''}${zoneName}`;
}

function shortZone(tz: string): string {
  const m: Record<string, string> = {
    'America/New_York': 'Eastern time',
    'America/Chicago': 'Central time',
    'America/Denver': 'Mountain time',
    'America/Los_Angeles': 'Pacific time',
    'Europe/London': 'UK time',
    UTC: 'UTC',
  };
  return m[tz] ?? tz.split('/').pop()!.replace(/_/g, ' ') + ' time';
}

const BOILERPLATE_LINE = /^(join|meeting id|passcode|password|dial|tap to join|one tap mobile|find your local number|-+|_+|=+|.*:~:~.*|invitation from|view your event|reply for|learn more|more options|you are receiving|to stop receiving|forwarding this invitation|.*google calendar.*|microsoft teams meeting|join on your computer|meeting options|need help\?)/i;

export function spokenBlocks(doc: MailDoc, opts: { attachments?: { filename: string; mimeType: string }[]; calendar?: CalendarEvent | null; tz?: string; fromName?: string; subject?: string } = {}): { blocks: SpokenBlock[]; images: number } {
  const norm = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const subject = norm((opts.subject || '').replace(/^\s*((re|fwd?|fw|aw|tr|wg)\s*:\s*)+/i, ''));
  let subjectSkipped = false;
  const sender = (opts.fromName || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
  const isSenderAlt = (alt: string): boolean => {
    const a = alt.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
    return !!sender && !!a && (a === sender || sender.includes(a) || a.includes(sender)) && a.length <= sender.length + 12;
  };
  const out: SpokenBlock[] = [];
  let images = 0;
  const ev = opts.calendar;
  if (ev && ev.method !== 'REPLY') {
    const who = ev.organizer?.name || ev.organizer?.email?.split('@')[0];
    const verb = ev.method === 'CANCEL' ? 'Canceled' : ev.sequence > 0 ? 'Updated invitation' : 'Invitation';
    const parts = [`${verb}: ${ev.summary}`, eventWhen(ev, opts.tz), ev.location && !/^https?:/i.test(ev.location) ? ev.location : ev.joinUrl ? 'online' : ''].filter(Boolean);
    out.push({ kind: 'note', text: `${parts.join(', ')}.${who ? ` From ${who}.` : ''}${ev.recurrence ? ` ${ev.recurrence}.` : ''}` });
    const desc = (ev.description || '')
      .split(/\n+/)
      .map((l) => l.trim())
      .filter((l) => l && !BOILERPLATE_LINE.test(l) && !/https?:\/\//.test(l) && !/^\+?\d[\d\s,#*-]{6,}$/.test(l));
    for (const p of desc.slice(0, 6)) out.push({ kind: 'paragraph', text: p });
    // The invitation's HTML body repeats the event; only attachments are added below.
  } else {
    const buttons = doc.blocks.filter((b) => b.kind === 'button' && SPOKEN_ZONES.has(b.zone)).length;
    let lastHeading = '';
    for (const b of doc.blocks) {
      if (!SPOKEN_ZONES.has(b.zone)) continue;
      switch (b.kind) {
        case 'paragraph':
          // punctuation-only lines ("·", "|") are layout
          if (/[\p{L}\p{N}]/u.test(b.text)) out.push({ kind: 'paragraph', text: b.text, source: b });
          break;
        case 'heading':
          lastHeading = b.text;
          // The first heading that repeats the subject: the card already shows it and the intro says it.
          if (!subjectSkipped && subject && norm(b.text) === subject) {
            subjectSkipped = true;
            break;
          }
          if (b.text.trim()) out.push({ kind: 'heading', text: b.text, source: b });
          break;
        case 'list_item':
          if (b.text.trim()) out.push({ kind: 'list_item', text: b.text, source: b });
          break;
        case 'table': {
          const t = tableSentences(b);
          if (t) out.push({ kind: 'table', text: t, source: b });
          break;
        }
        case 'image':
          if (b.alt && !isMeaninglessAlt(b.alt) && b.alt !== lastHeading && !isSenderAlt(b.alt) && !/\b(logo|icon)$/i.test(b.alt)) out.push({ kind: 'image', text: `Image: ${b.alt.replace(/[.!]$/, '')}.`, source: b });
          else if ((b.width ?? 100) >= 48 || b.width === undefined) images++;
          break;
        case 'button':
          if (buttons <= 3 && b.text.trim() && b.text.length <= 50) out.push({ kind: 'note', text: `Button: ${b.text.replace(/[.!]$/, '')}.`, source: b });
          break;
        case 'forward_header': {
          const who = b.meta?.fromName || b.meta?.from;
          const when = friendlyDate(b.meta?.date);
          const subj = b.meta?.subject;
          out.push({ kind: 'note', text: `Forwarded message${who ? ` from ${who}` : ''}${when ? `, sent ${when}` : ''}${subj ? `: ${subj.replace(/[.!]$/, '')}` : ''}.`, source: b });
          break;
        }
        case 'code': {
          const n = b.text.split('\n').length;
          out.push({ kind: 'note', text: `A preformatted block, ${n} ${n === 1 ? 'line' : 'lines'}.`, source: b });
          break;
        }
        default:
          break;
      }
    }
  }
  return { blocks: out, images };
}
