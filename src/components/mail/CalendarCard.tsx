'use client';

/**
 * An invitation as a card above the email (Gmail / Outlook style, docs/RENDERING.md §8): title,
 * when (absolute times in the viewer's zone, with the organizer's when it differs; all-day and
 * floating times as written, in no zone — whenText handles both), where / join link, organizer,
 * guests, recurrence, and Updated / Canceled states. Display only — answering an invitation is an
 * action and lives elsewhere.
 */
import type { CalendarEvent } from '@/lib/mail/calendar';
import { whenText } from '@/lib/mail/calendar';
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

export function CalendarCard({ event }: { event: CalendarEvent }) {
  const viewerTz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined;
  const when = whenText(event, viewerTz);
  const theirs = event.tzid && viewerTz && event.tzid !== viewerTz ? whenText(event, event.tzid) : '';
  const canceled = event.method === 'CANCEL' || event.status === 'CANCELLED';
  const guests = event.attendees.length;
  const label = canceled ? 'Canceled event' : event.method === 'REPLY' ? 'Invitation reply' : event.sequence > 0 ? 'Updated invitation' : 'Invitation';
  return (
    <div className="mb-3 rounded-xl p-3" style={{ background: 'rgba(255,255,255,.05)', border: '1px solid rgba(255,255,255,.1)' }} data-testid="fm-calendar">
      <div style={{ fontSize: 12, color: canceled ? '#f87171' : 'rgba(255,255,255,.55)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</div>
      <div style={{ fontSize: 17, fontWeight: 600, color: 'rgba(255,255,255,.95)', margin: '2px 0 6px', textDecoration: canceled ? 'line-through' : undefined }}>{event.summary}</div>
      {when && (
        <div style={{ fontSize: 14, color: 'rgba(255,255,255,.85)' }}>
          {when}
          {theirs && theirs !== when && <span style={{ color: 'rgba(255,255,255,.5)' }}> · your time</span>}
        </div>
      )}
      {theirs && theirs !== when && (
        <div style={{ fontSize: 12, color: 'rgba(255,255,255,.5)' }}>
          {theirs} · {zoneName(event.tzid!)} (organizer)
        </div>
      )}
      {event.recurrence && <div style={{ fontSize: 13, color: 'rgba(255,255,255,.6)' }}>{event.recurrence}</div>}
      {event.location && !/^https?:\/\//i.test(event.location) && <div style={{ fontSize: 14, color: 'rgba(255,255,255,.75)', marginTop: 4 }}>{event.location}</div>}
      <div className="flex items-center gap-3 mt-2" style={{ fontSize: 13, color: 'rgba(255,255,255,.6)' }}>
        {event.organizer && <span>Organizer: {event.organizer.name || event.organizer.email}</span>}
        {guests > 0 && <span>{guests} {guests === 1 ? 'guest' : 'guests'}</span>}
        {event.joinUrl && (
          <button type="button" onClick={() => void openExternal(event.joinUrl!)} className="ml-auto px-3 py-1 rounded-md" style={{ background: 'rgba(124,180,255,.18)', color: '#a9cdff' }}>
            Join
          </button>
        )}
      </div>
    </div>
  );
}
