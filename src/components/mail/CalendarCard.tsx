'use client';

/**
 * An invitation as a card above the email (Gmail / Outlook style, docs/RENDERING.md §8): title,
 * when (absolute times in the viewer's zone, with the organizer's when it differs; all-day and
 * floating times as written, in no zone — whenText handles both), where / join link, organizer,
 * guests, recurrence, and Updated / Canceled states. The Join button names the host it opens (calendar.ts
 * accepts only https: links to known meeting hosts). Display only — answering an invitation is an
 * action and lives elsewhere. CalendarSummary is its compact form for the voice card and reading view.
 */
import type { CalendarEvent } from '@/lib/mail/calendar';
import { joinHost, whenText } from '@/lib/mail/calendar';
import { openExternal } from '@/lib/native';

/** "America/New_York" → "Eastern Time" (falls back to the city). */
function zoneName(tz: string): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longGeneric' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName');
    if (part?.value) return part.value;
  } catch {
    /* unknown zone */
  }
  return tz.split('/').pop()?.replace(/_/g, ' ') || tz;
}

/** What both cards show: the kind line, the time in the viewer's zone and (when it differs) the organizer's. */
function cardText(event: CalendarEvent): { label: string; canceled: boolean; when: string; theirs: string } {
  const viewerTz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined;
  const when = whenText(event, viewerTz);
  const other = event.tzid && viewerTz && event.tzid !== viewerTz ? whenText(event, event.tzid) : '';
  const canceled = event.method === 'CANCEL' || event.status === 'CANCELLED';
  const label = canceled ? 'Canceled event' : event.method === 'REPLY' ? 'Invitation reply' : event.sequence > 0 ? 'Updated invitation' : 'Invitation';
  return { label, canceled, when, theirs: other && other !== when ? other : '' };
}

/**
 * The compact card of the voice card and the reading view, shown in place of the spoken "Invitation: …"
 * note (ReaderBlocks; the note stays in the plan and is still what the voice says). Phrasing content only
 * — it sits inside the note's <p> — styled by globals.css (.fm-rcal). Its text is aria-hidden: the note's
 * sentences, kept next to it for screen readers and the highlight, say the same. Join stops the tap from
 * reaching the card behind it.
 */
export function CalendarSummary({ event }: { event: CalendarEvent }) {
  const { label, canceled, when, theirs } = cardText(event);
  const where = event.location && !/^https?:\/\//i.test(event.location) ? event.location : '';
  const who = event.organizer ? `Organizer: ${event.organizer.name || event.organizer.email}` : '';
  return (
    <span className="fm-rcal" data-testid="fm-calendar-compact">
      <span aria-hidden="true">
        <span className="fm-rcal-k" data-canceled={canceled ? '1' : undefined}>
          {label}
        </span>
        <span className="fm-rcal-t" style={canceled ? { textDecoration: 'line-through' } : undefined}>
          {event.summary}
        </span>
        {when && (
          <span className="fm-rcal-w">
            {when}
            {theirs && <span className="fm-rcal-dim"> · your time</span>}
          </span>
        )}
        {theirs && (
          <span className="fm-rcal-m">
            {theirs} · {zoneName(event.tzid!)} (organizer)
          </span>
        )}
        {event.recurrence && <span className="fm-rcal-m">{event.recurrence}</span>}
        {(where || who) && <span className="fm-rcal-m">{[where, who].filter(Boolean).join(' · ')}</span>}
      </span>
      {event.joinUrl && !canceled && (
        <button
          type="button"
          className="fm-rcal-join"
          title={event.joinUrl}
          onClick={(e) => {
            e.stopPropagation(); // the card's body tap opens the reading view
            void openExternal(event.joinUrl!);
          }}
        >
          Join<span style={{ opacity: 0.7, marginLeft: 4 }}>{joinHost(event.joinUrl)}</span>
        </button>
      )}
    </span>
  );
}

export function CalendarCard({ event }: { event: CalendarEvent }) {
  const { label, canceled, when, theirs } = cardText(event);
  const guests = event.attendees.length;
  return (
    <div className="mb-3 rounded-xl p-3" style={{ background: 'rgba(255,255,255,.05)', border: '1px solid rgba(255,255,255,.1)' }} data-testid="fm-calendar">
      <div style={{ fontSize: 12, color: canceled ? '#f87171' : 'rgba(255,255,255,.55)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</div>
      <div style={{ fontSize: 17, fontWeight: 600, color: 'rgba(255,255,255,.95)', margin: '2px 0 6px', textDecoration: canceled ? 'line-through' : undefined }}>{event.summary}</div>
      {when && (
        <div style={{ fontSize: 14, color: 'rgba(255,255,255,.85)' }}>
          {when}
          {theirs && <span style={{ color: 'rgba(255,255,255,.5)' }}> · your time</span>}
        </div>
      )}
      {theirs && (
        <div style={{ fontSize: 12, color: 'rgba(255,255,255,.5)' }}>
          {theirs} · {zoneName(event.tzid!)} (organizer)
        </div>
      )}
      {event.recurrence && <div style={{ fontSize: 13, color: 'rgba(255,255,255,.6)' }}>{event.recurrence}</div>}
      {event.location && !/^https?:\/\//i.test(event.location) && <div style={{ fontSize: 14, color: 'rgba(255,255,255,.75)', marginTop: 4 }}>{event.location}</div>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 mt-2" style={{ fontSize: 13, color: 'rgba(255,255,255,.6)' }}>
        {event.organizer && <span>Organizer: {event.organizer.name || event.organizer.email}</span>}
        {guests > 0 && <span>{guests} {guests === 1 ? 'guest' : 'guests'}</span>}
        {event.joinUrl && (
          <button type="button" title={event.joinUrl} onClick={() => void openExternal(event.joinUrl!)} className="ml-auto px-3 py-1 rounded-md" style={{ background: 'rgba(124,180,255,.18)', color: '#a9cdff' }}>
            Join<span style={{ opacity: 0.7, marginLeft: 4 }}>{joinHost(event.joinUrl)}</span>
          </button>
        )}
      </div>
    </div>
  );
}
