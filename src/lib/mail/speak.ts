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
import { durationMinutes, isWallClock } from './calendar';
import { isMeaninglessAlt } from './lexicon';
import { linkInfo, registrableDomain } from './links';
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
  const cols = rows.reduce((n, r) => Math.max(n, r.length), 0);
  // Two-column label/value tables (receipts, itineraries) read as "Label: value."
  const keyValue = !header && cols === 2 && body.every((r) => r.length === 2 && r[0].length <= 40);
  if (keyValue && body.length <= 12) return body.map((r) => `${r[0].replace(/:$/, '')}: ${r[1]}.`).join(' ');
  const shape = `A table, ${body.length} ${body.length === 1 ? 'row' : 'rows'} by ${cols} ${cols === 1 ? 'column' : 'columns'}${header ? `: ${header.filter(Boolean).join(', ')}` : ''}.`;
  if (body.length > 8 || cols > 5) return shape;
  const lines = body.map((r) => `${r.filter((c) => c.trim()).join(', ')}.`);
  return [shape, ...lines].join(' ');
}

/** "dana@example.org", "Dana Ruiz <dana@example.org>", "dana@example.org 617.555.0123", "Email: dana@…". */
/** Contact lines are short: the regex only ever sees ≤ 160 characters. */
function contactOnly(t: string): boolean {
  const s = t.trim();
  return s.length <= 160 && CONTACT_ONLY.test(s);
}
const CONTACT_ONLY = /^(?:(?:e-?mail|email address|contact|phone|tel|mobile|cell)\s*:\s*)?(?:[\p{L}.'’ -]{0,60}<)?[\w.+-]+@[\w-]+(?:\.[\w-]+)+>?(?:\s*[|,·•]?\s*\+?[\d(][\d\s().-]{6,})?$/iu;

/**
 * A sentence for the time of an event — deterministic on server and client (never the runtime's zone):
 * - all-day and floating times as written, with no zone ("Tuesday, December 2, all day");
 * - absolute times (Z / TZID) in the listener's zone `tz` when known, no zone said ("3 PM to 3:30 PM");
 * - without `tz`, in the event's own zone (else UTC), and that zone is said ("8 PM to 8:30 PM UTC").
 */
export function eventWhen(ev: CalendarEvent, tz?: string): string {
  if (!ev.start) return '';
  const wall = isWallClock(ev);
  const zone = wall ? 'UTC' : tz || ev.tzid || 'UTC';
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: zone }).format(ev.start);
  if (ev.allDay) return `${day}, all day`;
  const time = (t: number): string => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone }).format(t).replace(':00', '');
  const mins = durationMinutes(ev);
  const zoneName = wall || tz ? '' : ` ${shortZone(zone)}`;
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

export interface SpokenOptions {
  attachments?: { filename: string; mimeType: string }[];
  calendar?: CalendarEvent | null;
  /**
   * The event came as an .ics file (its part has no iTIP `method` parameter — an attached invite.ics, a
   * booking's calendar file), not as an invitation: a note, then the body as usual.
   */
  calendarAttached?: boolean;
  tz?: string;
  fromName?: string;
  fromEmail?: string;
  toName?: string;
  subject?: string;
}

export function spokenBlocks(doc: MailDoc, opts: SpokenOptions = {}): { blocks: SpokenBlock[]; images: number } {
  if (doc.reaction) return { blocks: [{ kind: 'paragraph', text: `Reacted with ${doc.reaction}.` }], images: 0 };
  const out: SpokenBlock[] = [];
  let images = 0;
  const ev = opts.calendar;
  if (ev && ev.method !== 'REPLY') {
    const who = ev.organizer?.name || ev.organizer?.email?.split('@')[0];
    const verb = ev.method === 'CANCEL' ? 'Canceled' : ev.sequence > 0 ? 'Updated invitation' : 'Invitation';
    // U+202F / U+00A0 before AM/PM (some ICU builds): one plain space, so every runtime hashes the same text
    const parts = [`${verb}: ${ev.summary}`, eventWhen(ev, opts.tz).replace(/[\u202f\u00a0]/g, ' '), ev.location && !/^https?:/i.test(ev.location) ? ev.location : ev.joinUrl ? 'online' : ''].filter(Boolean);
    out.push({ kind: 'note', text: `${parts.join(', ')}.${who ? ` From ${who}.` : ''}${ev.recurrence ? ` ${ev.recurrence}.` : ''}` });
    const desc = (ev.description || '')
      .split(/\n+/)
      .map((l) => l.trim())
      .filter((l) => l && !BOILERPLATE_LINE.test(l) && !/https?:\/\//.test(l) && !(l.length <= 60 && /^\+?\d[\d\s,#*-]{6,}$/.test(l)) && !contactOnly(l))
      .slice(0, 6);
    const body = bodyBlocks(doc, opts);
    // A real invitation's body repeats the event (Google / Outlook write its When, Where, Guests and
    // description again): the note and the description are what is read. Anything else — a published event
    // (bookings, tickets), an .ics attached to a note, a body that says more than the event — is read after
    // the note, with the description lines the body does not already hold.
    if (!opts.calendarAttached && INVITATION_METHODS.has(ev.method || '') && bodyCovered(body.blocks, ev, opts.tz)) {
      for (const p of desc) out.push({ kind: 'paragraph', text: p });
    } else {
      const said = normWords(body.blocks.map((b) => b.text).join(' '));
      for (const p of desc) if (!said.includes(normWords(p))) out.push({ kind: 'paragraph', text: p });
      out.push(...body.blocks);
      images = body.images;
    }
  } else {
    const body = bodyBlocks(doc, opts);
    out.push(...body.blocks);
    images = body.images;
  }
  const tidied = tidy(out);
  // Mail that is only pictures: its preview text (the preheader) is the one line that says what it is.
  // (Only when nothing else has words — alt texts that say what the pictures are win.)
  if (doc.preheader && !tidied.some((b) => b.kind !== 'note') && doc.preheader.length <= 200) tidied.unshift({ kind: 'paragraph', text: doc.preheader });
  return { blocks: tidied, images };
}

/** iTIP methods of an invitation (an update is a REQUEST with a higher SEQUENCE). */
const INVITATION_METHODS = new Set(['REQUEST', 'CANCEL', 'ADD']);

export const normWords = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** An invitation's own vocabulary: dates, zones, the card's labels, RSVP rows, function words. */
const INVITE_WORDS = new Set(
  (
    'january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec ' +
    'monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun today tomorrow ' +
    'time zone eastern central mountain pacific atlantic alaska hawaii standard daylight gmt utc est edt cst cdt mst mdt pst pdt bst cet cest ' +
    'when where who what location place room guests guest organizer organiser attendees attendee optional required calendar event events meeting ' +
    'invitation invitations invited invite invites updated update changed canceled cancelled cancellation removed rescheduled ' +
    'join view details more options reply rsvp yes maybe accept accepted decline declined tentative going all day ' +
    'the and for with from has have been this that you your are was will its'
  ).split(' '),
);

const wordsOf = (t: string): string[] => t.slice(0, 20_000).toLowerCase().match(/\p{L}{3,}/gu) || [];

/** An invitation's body says nothing the event does not (its When / Where / Guests / description, the invite's own words). */
function bodyCovered(body: SpokenBlock[], ev: CalendarEvent, tz?: string): boolean {
  const known = new Set(wordsOf([ev.summary, ev.description, ev.location, ev.organizer?.name, ev.organizer?.email, ev.recurrence, ev.tzid, tz, ...ev.attendees.flatMap((a) => [a.name, a.email])].filter(Boolean).join(' ')));
  let total = 0;
  let novel = 0;
  for (const b of body)
    for (const w of wordsOf(b.text)) {
      total++;
      if (!known.has(w) && !INVITE_WORDS.has(w)) novel++;
    }
  return novel <= 3 || novel <= total * 0.2;
}

/** The sender's own blocks (body and forwards) as spoken, and the pictures that have no words. */
function bodyBlocks(doc: MailDoc, opts: SpokenOptions): { blocks: SpokenBlock[]; images: number } {
  const subject = normWords((opts.subject || '').replace(/^\s*((re|fwd?|fw|aw|tr|wg)\s*:\s*)+/i, ''));
  let subjectSkipped = false;
  const sender = (opts.fromName || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
  const isSenderAlt = (alt: string): boolean => {
    const a = alt.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
    return !!sender && !!a && (a === sender || sender.includes(a) || a.includes(sender)) && a.length <= sender.length + 12;
  };
  const out: SpokenBlock[] = [];
  let images = 0;
  const buttons = doc.blocks.filter((b) => b.kind === 'button' && SPOKEN_ZONES.has(b.zone)).length;
  let lastHeading = '';
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i];
    if (!SPOKEN_ZONES.has(b.zone)) continue;
    switch (b.kind) {
      case 'paragraph': {
        // punctuation-only lines ("·", "|") are layout; a line that is only contact details (an
        // address, "Name <address>", a phone number) is something to look at, not to hear
        const t = b.text.replace(/\bmailto:/gi, '');
        if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(t)) break;
        // a line that is only contact details, the reader's own name and postal address (a receipt's
        // "Ship to"), a field with no value: not said — and neither is the label it was the value of
        // ("Apple Account:" would otherwise run into whatever comes next)
        if (contactOnly(t) || isOwnDetails(t, opts.toName) || NO_VALUE.test(t.trim())) {
          const prev = out[out.length - 1];
          if (prev?.kind === 'paragraph' && prev.source === doc.blocks[i - 1] && /^[^.!?:\n]{1,40}:$/.test(prev.text.trim())) out.pop();
          break;
        }
        out.push({ kind: 'paragraph', text: doc.style === 'designed' ? teaser(t, b, doc.blocks[i + 1]) : t, source: b });
        warnLinks(b, out, opts.fromEmail);
        break;
      }
      case 'heading':
        lastHeading = b.text;
        // The first heading that repeats the subject: the card already shows it and the intro says it.
        if (!subjectSkipped && subject && sameTitle(normWords(b.text), subject)) {
          subjectSkipped = true;
          break;
        }
        if (b.text.trim()) out.push({ kind: 'heading', text: b.text, source: b });
        break;
      case 'list_item':
        if (b.text.trim()) out.push({ kind: 'list_item', text: b.text, source: b });
        warnLinks(b, out, opts.fromEmail);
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
  return { blocks: out, images };
}

/**
 * A link whose visible text names a different site than where it goes (the classic phish): a listener
 * never sees the amber underline, so the warning is said, right after the sentence that holds the link.
 */
function warnLinks(b: MailBlock, out: SpokenBlock[], fromEmail?: string): void {
  const sender = registrableDomain((fromEmail || '').split('@')[1] || '');
  for (const l of (b.links || []).slice(0, 12)) {
    const info = linkInfo(l.text, l.href);
    if (!info.suspicious) continue;
    // the sender's own click tracker (treasury.gov mail through fsclick.fiscal.treasury.gov) is not a phish
    if (sender && registrableDomain(info.realHost) === sender) continue;
    const shown = (/^(?:https?:\/\/)?(?:www\.)?([^/\s?#]+)/i.exec(l.text.trim())?.[1] || l.text.trim()).slice(0, 60);
    out.push({ kind: 'note', text: `Careful: the link that says ${shown} actually goes to ${info.realHost}.`, source: b });
    return;
  }
}

/** "Total Refund: N/A" — a field whose value says there is none. (A label alone is joined to its value by tidy().) */
const NO_VALUE = /^[\p{L}][\p{L}\p{N} #./&'()-]{0,40}:\s*(n\/a|none|—|–|-|null|undefined|tbd)\.?$/iu;
const STREET = /^\d{1,6}\s+[\p{L}\p{N}.'-]+(?:\s[\p{L}\p{N}.'-]+){0,4}\s(st|street|ave|avenue|rd|road|blvd|boulevard|ln|lane|dr|drive|way|ct|court|pl|place|sq|square|pkwy|parkway|hwy|highway|ter|terrace|cir|circle)\.?(\s+(apt|unit|suite|ste|#)\s*[\w-]+)?$/iu;
const UNIT = /^(apt|apartment|unit|suite|ste|#)\.?\s*[\w-]{1,8}$/i;
const CITY_ZIP = /^[\p{L} .'-]{2,40},?\s+[A-Z]{2}\s+\d{5}(-\d{4})?$/iu;

/** A line of the reader's own name or postal address: shown in the original, never read out. */
function isOwnDetails(t0: string, toName?: string): boolean {
  const t = t0.trim();
  if (t.length > 80) return false;
  if (STREET.test(t) || UNIT.test(t) || CITY_ZIP.test(t) || /^(united states( of america)?|usa)$/i.test(t)) return true;
  const name = (toName || '').toLowerCase().replace(/[^\p{L} ]/gu, '').trim();
  if (!name || name.split(/\s+/).length < 2) return false;
  const low = t.toLowerCase().replace(/[^\p{L} ]/gu, ' ').replace(/\s+/g, ' ').trim();
  return low === name || (low.startsWith(`${name} `) && low.length <= name.length + 30);
}

/**
 * A digest's teaser cut off ("…He's a big vo...", then "Read more"): end it at its last full sentence, or
 * drop the fragment. Called for designed mail only, and it trims only a real teaser — the paragraph carries
 * a link or is followed by one, or the fragment is not a whole word. "Not sure about catering yet..." in a
 * note is how people write, and is read as written.
 */
function teaser(t: string, b: MailBlock, next: MailBlock | undefined): string {
  const tail = t.slice(-40);
  const m = /\s(\S{1,15})(\.{3}|…)\s*$/.exec(tail);
  // a fragment that ends a sentence ("…for over a decade....") is a whole sentence
  if (!m || /[.!?]$/.test(m[1])) return t;
  if (!(b.links?.length || linkLike(next) || partialWord(m[1]) || DANGLING.has(m[1].toLowerCase()))) return t;
  const body = t.slice(0, t.length - (tail.length - m.index));
  const lastStop = Math.max(body.lastIndexOf('. '), body.lastIndexOf('! '), body.lastIndexOf('? '));
  if (lastStop > body.length * 0.4) return body.slice(0, lastStop + 1);
  return `${body.trimEnd()}…`;
}

/** What follows a teaser: a button, a linked image, a short line that is a link, or navigation ("Read more", "2 comments"). */
function linkLike(b: MailBlock | undefined): boolean {
  return !!b && (b.kind === 'button' || !!b.href || b.zone === 'nav' || (!!b.links?.length && b.text.length <= 60));
}

/** Short words a sentence can end on before "..." (anything else of 1–3 letters is a word cut short: "a big vo..."). */
const SHORT_WORDS = new Set('a i an as at be by do go he hi if in is it me my no of oh ok on or so to up us we yes yet you too two one now new how who why all any and are but can did for get got had has her him his its let may not our out own say see she the try use was way'.split(' '));

/** Words no sentence ends on: "Print and attach the label to the..." in a digest is cut off mid-sentence. */
const DANGLING = new Set('the a an to of and or but nor with for in on at by from into onto about over under than as what which whose that this these those your our their his her its my is are was were will would can could should has have had'.split(' '));

function partialWord(w: string): boolean {
  return /^\p{L}{1,3}$/u.test(w) && !SHORT_WORDS.has(w.toLowerCase());
}

/** Near-equal titles ("Your Peacock sign-in" vs "A new device signed in to Peacock"): most words shared. */
export function sameTitle(a: string, b: string): boolean {
  if (a === b) return true;
  const wa = new Set(a.split(' ').filter((w) => w.length > 2));
  const wb = new Set(b.split(' ').filter((w) => w.length > 2));
  if (wa.size < 2 || wb.size < 2) return false;
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  return both / Math.min(wa.size, wb.size) >= 0.8;
}

const LABEL_WORDS = /^(when|where|location|date|time|date and time|organizer|organiser|order (id|number|#|no\.?)|order|invoice( number| #)?|reference|confirmation( number| code)?|document|file|folder|status|total|amount|due|from|account|plan|item|items|tracking( number)?|carrier|delivery|address|phone|guests|join|meeting id|passcode)\s*:?$/i;
const STATUS = /^(ordered|order placed|placed|confirmed|order confirmed|preparing|processing|packed|shipped|in transit|on the way|out for delivery|arriving( \w+)?|delivered|picked up|ready|completed?)$/i;

/** What an assistant would not say: stray labels, tracker steps, repeats. */
function tidy(blocks: SpokenBlock[]): SpokenBlock[] {
  const key = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // a progress tracker ("Ordered · Shipped · Out for delivery · Delivered") read as steps says the wrong thing
  const drop = new Set<number>();
  for (let i = 0; i < blocks.length; ) {
    let j = i;
    while (j < blocks.length && blocks[j].kind === 'paragraph' && blocks[j].text.length <= 30 && STATUS.test(blocks[j].text.trim().replace(/[.!]$/, ''))) j++;
    // …but the line that says when ("Arriving Tuesday", "Arriving today") is the news: kept
    if (j - i >= 3) for (let k = i; k < j; k++) if (!/^arriving \S/i.test(blocks[k].text.trim())) drop.add(k);
    i = Math.max(j, i + 1);
  }
  // short labels repeated through a digest ("FRONTIERS IN PHYSICS" before every section): once
  const seen = new Map<string, number>();
  for (const b of blocks) if ((b.kind === 'heading' || b.kind === 'paragraph') && b.text.length <= 60) seen.set(key(b.text), (seen.get(key(b.text)) ?? 0) + 1);
  const said = new Set<string>();
  const out: SpokenBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    if (drop.has(i)) continue;
    const b = blocks[i];
    const k = key(b.text);
    const prev = out[out.length - 1];
    // the same line twice in a row (responsive duplicates) — never list items ("1. Yes / 2. Yes"), never empty keys
    if (prev && k && key(prev.text) === k && b.kind !== 'list_item' && prev.kind !== 'list_item') continue;
    if (k && b.kind !== 'list_item' && (seen.get(k) ?? 0) >= 3 && b.text.length <= 60) {
      if (said.has(k)) continue;
      said.add(k);
    }
    // "Image: Burr grinder." followed by the text "Burr grinder"
    const next = blocks[i + 1];
    if (b.kind === 'image' && next && key(b.text.replace(/^Image:\s*/, '')) === key(next.text)) continue;
    // "When" / "Order ID:" + value → one line; a label with nothing after it is not said
    const label = (b.kind === 'heading' || b.kind === 'paragraph') && b.text.length <= 30 && (LABEL_WORDS.test(b.text.trim()) || /^[\p{L}][\p{L}\p{N} #./&'-]{0,24}:$/u.test(b.text.trim()));
    if (label) {
      if (next && next.kind === 'paragraph' && next.text.length <= 200 && !LABEL_WORDS.test(next.text.trim())) {
        out.push({ ...next, kind: 'paragraph', text: `${b.text.trim().replace(/:$/, '')}: ${next.text.trim()}` });
        i++;
        continue;
      }
      if (!next || next.kind === 'heading' || next.kind === 'note' || (next.kind !== 'list_item' && LABEL_WORDS.test(next.text.trim()))) continue;
    }
    out.push(b);
  }
  return out;
}
