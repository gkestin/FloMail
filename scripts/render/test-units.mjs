/**
 * Table-driven unit cases for the mail pipeline's heuristics (final pre-merge review, findings #1 #4 #5
 * #7 #9 #11 #12 #17), negatives included. Pure Node (jiti), no browser.
 *
 *   node scripts/render/test-units.mjs [filter]
 */
import { createJiti } from 'jiti';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const jiti = createJiti(import.meta.url, { alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') } });
const load = (rel) => jiti.import(path.join(root, rel));
const only = process.argv[2];

let passed = 0;
const failures = [];
async function test(name, fn) {
  if (only && !name.includes(only)) return;
  try {
    await fn();
    passed++;
    console.log(`PASS - ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL - ${name}\n    ${String(e?.stack || e).split('\n').slice(0, 8).join('\n    ')}`);
  }
}

const { emlToGmailMessage } = await load('src/lib/mail/eml.ts');
const { parseGmailMessage } = await load('src/lib/mail/gmail-message.ts');
const { analyzeMessage } = await load('src/lib/mail/analyze.ts');
const { agentText } = await load('src/lib/mail/text.ts');
const { parseCalendar, joinHost } = await load('src/lib/mail/calendar.ts');
const lexicon = await load('src/lib/mail/lexicon.ts');
const { buildReadPlan, paragraphText, introText } = await load('src/lib/agent/read-plan.ts');

// ── helpers ─────────────────────────────────────────────────────────────────
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const H = (name, value) => ({ name, value });
let seq = 0;
const uid = (p) => `${p}-${++seq}`;

/** A Gmail format=full message from parts. */
function gmail(parts, { subject = 'Hello', mimeType = 'multipart/mixed' } = {}) {
  return parseGmailMessage({
    id: uid('m'),
    threadId: 't',
    labelIds: ['INBOX'],
    snippet: '',
    payload: { mimeType, headers: [H('From', 'Ann Lee <ann@example.com>'), H('To', 'Greg Kestin <g@example.com>'), H('Subject', subject), H('Date', 'Mon, 30 Nov 2026 10:00:00 +0000')], body: { size: 0 }, parts },
  });
}
const textPart = (text, partId = '0') => ({ partId, mimeType: 'text/plain', filename: '', headers: [H('Content-Type', 'text/plain; charset=utf-8')], body: { size: text.length, data: b64(text) } });
const htmlPart = (html, partId = '0') => ({ partId, mimeType: 'text/html', filename: '', headers: [H('Content-Type', 'text/html; charset=utf-8')], body: { size: html.length, data: b64(html) } });
const filePart = (partId, mimeType, filename, disposition, attachmentId, extra = []) => ({ partId, mimeType, filename, headers: [H('Content-Type', `${mimeType}; name="${filename}"`), H('Content-Disposition', `${disposition}; filename="${filename}"`), ...extra], body: { size: 50_000, attachmentId } });

/** A plain / HTML message as the analyzer and the read plan take it. */
const mail = (fields) => ({ id: uid('x'), threadId: 't', body: '', subject: 'Hello', from: { name: 'Dana Ortiz', email: 'dana@example.org' }, to: [], date: '', labels: [], ...fields });
const plan = (m, tz = 'America/New_York') => buildReadPlan({ id: 't', messages: [m] }, { tz });
const said = (m, tz) => plan(m, tz).messages[0].blocks.map((b) => b.sentences.join(' '));
const listed = (m) => (m.attachments || []).filter((a) => !a.inline).map((a) => a.filename);

function fixture(name) {
  const raw = fs.readFileSync(path.join(root, 'scripts', 'render', 'fixtures', 'eml', `${name}.eml`));
  const g = emlToGmailMessage(raw, name);
  g.threadId = name;
  return parseGmailMessage(g);
}

// ── #1 attachments sent "inline" are attachments ────────────────────────────
await test('#1 Apple Mail: text + inline PDF + inline photo are listed, counted and read', () => {
  const m = gmail([textPart('Here is the contract and a photo of the site.'), filePart('1', 'application/pdf', 'Contract.pdf', 'inline', 'ATT1'), filePart('2', 'image/jpeg', 'IMG_0001.jpeg', 'inline', 'ATT2')]);
  assert.deepEqual(listed(m), ['Contract.pdf', 'IMG_0001.jpeg']);
  assert.equal(m.hasAttachments, true, 'paperclip');
  const s = said(m);
  assert.ok(s.includes('Attachment: Contract.pdf.'), s.join(' | '));
  assert.ok(s.includes('One image.'), s.join(' | '));
});

await test('#1 HTML alternative + inline PDF: listed, paperclip on', () => {
  const alt = { partId: '0', mimeType: 'multipart/alternative', headers: [], body: { size: 0 }, parts: [textPart('See attached.', '0.0'), htmlPart('<div>See attached.</div>', '0.1')] };
  const m = gmail([alt, filePart('1', 'application/pdf', 'Q3.pdf', 'inline', 'A1')]);
  assert.deepEqual(listed(m), ['Q3.pdf']);
  assert.equal(m.hasAttachments, true);
});

await test('#1 a cid: image the HTML shows stays inline (not listed); one it never shows is listed', () => {
  const related = {
    partId: '0',
    mimeType: 'multipart/related',
    headers: [],
    body: { size: 0 },
    parts: [htmlPart('<p>The hall: <img src="cid:hall@x"></p>', '0.0'), filePart('0.1', 'image/png', 'hall.png', 'inline', 'C1', [H('Content-ID', '<hall@x>')]), filePart('0.2', 'image/png', 'unused.png', 'inline', 'C2', [H('Content-ID', '<unused@x>')])],
  };
  const m = gmail([related]);
  assert.ok((m.attachments || []).some((a) => a.filename === 'hall.png' && a.inline && a.contentId === 'hall@x'), 'shown image kept (forwards) with inline: true');
  assert.deepEqual(listed(m), ['unused.png']);
  assert.equal(m.hasAttachments, true);
  const shownOnly = gmail([{ ...related, parts: related.parts.slice(0, 2) }]);
  assert.equal(shownOnly.hasAttachments, false, 'an image the body shows is not a paperclip');
});

await test('#1 Apple Mail photo between HTML fragments: shown in the body, not listed', () => {
  const m = gmail([htmlPart('<div>Look at this:</div>', '0'), { partId: '1', mimeType: 'image/jpeg', filename: 'IMG_7.jpeg', headers: [H('Content-Type', 'image/jpeg; name="IMG_7.jpeg"'), H('Content-Disposition', 'inline; filename="IMG_7.jpeg"')], body: { size: 9000, attachmentId: 'P1' } }, htmlPart('<div>Nice, right?</div>', '2')]);
  assert.match(m.bodyHtml, /cid:fm-part-1/);
  assert.doesNotMatch(m.bodyHtml, /data-fm-mixed/, '#19: the dead marker is gone');
  assert.deepEqual(listed(m), []);
  assert.ok((m.attachments || []).some((a) => a.filename === 'IMG_7.jpeg' && a.inline));
});

await test('#1 fixture 04: the forwarded cid image is inline, the PDF listed', () => {
  const m = fixture('04-apple-forward-cid');
  assert.deepEqual(listed(m), ['Venue rates 2027.pdf']);
  assert.ok((m.attachments || []).some((a) => a.filename === 'hall.png' && a.inline));
});

// ── #4 teaser() only for real teasers in designed mail ─────────────────────
await test('#4 personal mail ending in "..." is read as written (plain and HTML)', () => {
  const cases = [
    ['Hi Greg,\n\nLet me check with Sarah and get back to you...\n\nDana', 'Let me check with Sarah and get back to you...'],
    ['Hi Greg,\n\nThe venue is booked. Not sure about catering yet...\n\nDana', 'The venue is booked. Not sure about catering yet...'],
    ['Sounds good...', 'Sounds good...'],
    ['Ok, so he is a big vo...', 'Ok, so he is a big vo...'],
  ];
  for (const [body, want] of cases) {
    assert.ok(said(mail({ body, subject: 'Re: plan' })).join(' ').includes(want), `plain: ${body}`);
    const html = body.split('\n\n').map((p) => `<div>${p.replace(/\n/g, '<br>')}</div><div><br></div>`).join('');
    assert.ok(said(mail({ bodyHtml: html, subject: 'Re: plan' })).join(' ').includes(want), `html: ${body}`);
  }
});

const digest = (cells) => mail({ from: { name: 'The Weekly', email: 'news@weekly.example' }, listUnsubscribe: '<https://weekly.example/u>', bodyHtml: `<table width="600" role="presentation">${cells.map((c) => `<tr><td style="padding:12px 24px;font-size:16px">${c}</td></tr>`).join('')}</table>` });
await test('#4 designed mail: a teaser followed by "Read more" or cut mid-word is trimmed; other "..." stays', () => {
  const lead = "Sarah Johnson talks about her journey from Boston to the big stage. He's a big vo...";
  const cases = [
    [[lead, '<a href="https://weekly.example/a">Read more</a>'], 'Sarah Johnson talks about her journey from Boston to the big stage.', true],
    [[lead, 'Second story here with more words.'], 'Sarah Johnson talks about her journey from Boston to the big stage.', true],
    [['Sarah Johnson talks about her journey. <a href="https://weekly.example/a">He is a big volunteer...</a>', 'Second story here.'], 'Sarah Johnson talks about her journey.', true],
    [['Big news this week. More to come soon, stay tuned...', 'Second story here with more words.'], 'Big news this week. More to come soon, stay tuned...', false],
    // followed by navigation (engagement counts, "Read more" without a recorded link): a teaser
    [['Benedict cofounded the company at 17. The company now reports more than 30 million students using the…', '2 reactions · 1 comment', 'Another story with words.'], 'Benedict cofounded the company at 17. The company now reports more than 30 million students using…', true],
    // a fragment that ends its sentence is whole ("…for over a decade....")
    [['Group 1 says reasonable things. In fact, they have been wrong again and again, for over a decade....', '<a href="https://weekly.example/a">Read more</a>'], 'Group 1 says reasonable things. In fact, they have been wrong again and again, for over a decade....', false],
  ];
  for (const [cells, want, trimmed] of cases) {
    const m = digest(['<h1>The Weekly</h1>', ...cells]);
    assert.equal(analyzeMessage(m).style, 'designed');
    const s = said(m);
    assert.ok(s.includes(want), `${cells[0]} → ${s.join(' | ')}`);
    if (trimmed) assert.ok(!s.join(' ').includes('...'), s.join(' | '));
  }
});

// ── #5 a calendar part no longer silences the body ──────────────────────────
const ics = (method, extra = []) => ['BEGIN:VCALENDAR', ...(method ? [`METHOD:${method}`] : []), 'BEGIN:VEVENT', 'SUMMARY:Budget review', 'DTSTART:20261201T150000Z', 'DTEND:20261201T160000Z', 'LOCATION:Room 204', 'ORGANIZER;CN=Ann Lee:mailto:ann@example.com', 'ATTENDEE;CN=Greg Kestin;PARTSTAT=NEEDS-ACTION:mailto:g@example.com', 'DESCRIPTION:Agenda: Q3 numbers.', ...extra, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
const calAlt = (body, cal, method) => ({ partId: '0', mimeType: 'multipart/alternative', headers: [], body: { size: 0 }, parts: [htmlPart(body, '0.0'), { partId: '0.1', mimeType: 'text/calendar', filename: '', headers: [H('Content-Type', `text/calendar; charset=utf-8; method=${method}`)], body: { size: cal.length, data: b64(cal) } }] });
const icsFile = (cal, mimeType = 'text/calendar') => ({ partId: '1', mimeType, filename: 'invite.ics', headers: [H('Content-Type', `${mimeType}; charset=utf-8; name="invite.ics"`), H('Content-Disposition', 'attachment; filename="invite.ics"')], body: { size: cal.length, data: b64(cal), attachmentId: 'ICS1' } });
const GOOGLE_BODY =
  '<table role="presentation"><tr><td><h2>Budget review</h2></td></tr><tr><td><table role="presentation"><tr><td>When</td><td>Tuesday Dec 1, 2026 ⋅ 10am – 11am (Eastern Time - New York)</td></tr><tr><td>Location</td><td>Room 204</td></tr><tr><td>Guests</td><td><a href="mailto:ann@example.com">Ann Lee</a> - organizer<br><a href="mailto:g@example.com">Greg Kestin</a></td></tr></table></td></tr>' +
  '<tr><td><a href="https://calendar.google.com/calendar/event?eid=abc">View all guest info</a></td></tr><tr><td>Agenda: Q3 numbers.</td></tr><tr><td>Reply for g@example.com <a href="https://calendar.google.com/x?rst=1">Yes</a> <a href="https://calendar.google.com/x?rst=2">No</a> <a href="https://calendar.google.com/x?rst=3">Maybe</a> <a href="https://calendar.google.com/x">More options</a></td></tr>' +
  '<tr><td style="font-size:11px">Invitation from Google Calendar</td></tr><tr><td style="font-size:11px">You are receiving this email because you are an attendee on the event. To stop receiving future updates for this event, decline this event.</td></tr><tr><td style="font-size:11px">Forwarding this invitation could allow any recipient to send a response to the organizer, be added to the guest list, invite others regardless of their own invitation status, or modify your RSVP. <a href="https://support.google.com/calendar/answer/37135">Learn more</a></td></tr></table>';
const NOTE = 'Invitation: Budget review, Tuesday, December 1, 10 AM to 11 AM, Room 204. From Ann Lee.';

await test('#5 a real invitation whose body repeats the event: the note and the description only', () => {
  const google = gmail([calAlt(GOOGLE_BODY, ics('REQUEST'), 'REQUEST'), icsFile(ics('REQUEST'), 'application/ics')], { subject: 'Invitation: Budget review @ Tue Dec 1, 2026 10am - 11am (EST) (g@example.com)' });
  assert.deepEqual(said(google), [NOTE, 'Agenda: Q3 numbers.']);
  const updated = gmail([calAlt(GOOGLE_BODY.replace('Budget review</h2>', 'Budget review</h2><p>This event has been updated</p><p>Changed: time</p>'), ics('REQUEST', ['SEQUENCE:2']), 'REQUEST')]);
  assert.deepEqual(said(updated), [NOTE.replace('Invitation:', 'Updated invitation:'), 'Agenda: Q3 numbers.']);
  const canceled = gmail([calAlt(`<p>This event has been canceled and removed from your calendar.</p>${GOOGLE_BODY}`, ics('CANCEL'), 'CANCEL')]);
  assert.deepEqual(said(canceled), [NOTE.replace('Invitation:', 'Canceled:'), 'Agenda: Q3 numbers.']);
});

await test('#5 fixture 09 (calendar invite) still reads only the invitation and its description', () => {
  assert.deepEqual(said(fixture('09-calendar-invite')), ['Invitation: Grant proposal check-in, Tuesday, December 1, 3 PM to 3:30 PM, Room 204, Science Center. From Dana Ortiz.', 'Quick check-in on the budget section.']);
});

await test('#5 an invitation whose body says more than the event: the body is read after the note', () => {
  const m = gmail([calAlt('<p>Hi Greg, can you also bring the signed vendor contract and the hiring plan? Thanks, Ann</p>', ics('REQUEST'), 'REQUEST')], { subject: 'Budget review' });
  const s = said(m);
  assert.equal(s[0], NOTE);
  assert.ok(s.some((x) => x.includes('signed vendor contract')), s.join(' | '));
});

await test('#5 an attached .ics (PUBLISH, or REQUEST without an iTIP method) is a note plus the body', () => {
  const body = 'Hi Greg,\n\nHere is the invite for Tuesday. Also, can you send me the slides by Monday? The board wants them early.\n\nAnn';
  for (const method of ['PUBLISH', 'REQUEST', '']) {
    const m = gmail([textPart(body), icsFile(ics(method))], { subject: 'Tuesday' });
    const s = said(m);
    assert.ok(/^Invitation: Budget review/.test(s[0]), `${method}: ${s.join(' | ')}`);
    assert.ok(s.some((x) => x.includes('can you send me the slides by Monday?')), `${method}: ${s.join(' | ')}`);
    assert.ok(s.includes('Agenda: Q3 numbers.'), 'the description the body does not hold is read too');
    assert.ok(!s.some((x) => /invite\.ics/.test(x)), 'the .ics itself is not read as an attachment');
  }
});

await test('#5 a booking confirmation with an .ics: its body is read (the reader views render the same blocks)', () => {
  const cal = ['BEGIN:VCALENDAR', 'METHOD:PUBLISH', 'BEGIN:VEVENT', 'SUMMARY:Flight BA 214 Boston to London', 'DTSTART:20261212T230000Z', 'DTEND:20261213T060000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const m = gmail([htmlPart('<p>Your booking is confirmed. Booking reference: QX7P2L.</p><p>Seat 32A has been assigned. Online check-in opens 24 hours before departure.</p>'), icsFile(cal)], { subject: 'Your booking' });
  const s = said(m);
  assert.ok(/^Invitation: Flight BA 214/.test(s[0]), s.join(' | '));
  assert.ok(s.some((x) => x.includes('Seat 32A has been assigned')), s.join(' | '));
});

// ── #7 calendar Join links ─────────────────────────────────────────────────
await test('#7 a conference X-property is a Join link only when https: on a known meeting host', () => {
  const base = (prop) => ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'SUMMARY:Sync', 'DTSTART:20261201T150000Z', prop, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const cases = [
    ['X-GOOGLE-CONFERENCE:javascript:alert(document.cookie)', undefined],
    ['X-GOOGLE-CONFERENCE:https://evil.example/meet', undefined],
    ['X-GOOGLE-CONFERENCE:http://meet.google.com/abc-defg-hij', undefined],
    ['X-GOOGLE-CONFERENCE:https://meet.google.com.evil.example/abc-defg-hij', undefined],
    ['X-GOOGLE-CONFERENCE:https://user:pw@meet.google.com/abc-defg-hij', undefined],
    ['X-GOOGLE-CONFERENCE:data:text/html,<script>alert(1)</script>', undefined],
    ['X-MICROSOFT-SKYPETEAMSMEETINGURL:https://evil.example/?u=https://teams.microsoft.com/l/meetup-join/x', undefined],
    ['X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij', 'https://meet.google.com/abc-defg-hij'],
    ['X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/19%3ameeting_x', 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x'],
  ];
  for (const [prop, want] of cases) assert.equal(parseCalendar(base(prop)).joinUrl, want, prop);
  // a rejected X-property falls back to a known link in the location
  assert.equal(parseCalendar(base('X-GOOGLE-CONFERENCE:https://evil.example/meet\r\nLOCATION:https://us02web.zoom.us/j/123')).joinUrl, 'https://us02web.zoom.us/j/123');
  assert.equal(joinHost('https://us02web.zoom.us/j/123'), 'us02web.zoom.us');
  assert.equal(joinHost('not a url'), '');
});

// ── #9 intro text: no run-on headings or list items ─────────────────────────
await test('#9 paragraphText ends each piece as a sentence; the offsets are where each sentence starts', () => {
  const p = plan(mail({ subject: 'Shipping update', bodyHtml: '<h2>Your order has shipped</h2><p>It arrives Tuesday.</p><ul><li>Blue mug</li><li>Coffee filters</li></ul><p>Thanks for shopping with us.</p>' }));
  assert.equal(paragraphText(p), 'Your order has shipped. It arrives Tuesday. Blue mug, Coffee filters. Thanks for shopping with us.');
  const cases = [
    [[{ kind: 'paragraph', sentences: ['Hi Greg,'] }, { kind: 'paragraph', sentences: ['The numbers are in.'] }], 'Hi Greg, The numbers are in.'],
    [[{ kind: 'paragraph', sentences: ['Hi Greg', 'Are you free Thursday?'] }], 'Hi Greg. Are you free Thursday?'],
    [[{ kind: 'paragraph', sentences: ['a long sentence the splitter cut at a space', 'and went on'] }], 'a long sentence the splitter cut at a space and went on'],
    [[{ kind: 'heading', sentences: ['Agenda'] }, { kind: 'list_item', sentences: ['Budget'] }, { kind: 'list_item', sentences: ['Hiring'] }, { kind: 'table', sentences: ['A table, 2 rows by 2 columns.'] }, { kind: 'paragraph', sentences: ['See you "then"'] }, { kind: 'paragraph', sentences: ['Ana'] }], 'Agenda. Budget, Hiring. See you "then". Ana'],
    [[{ kind: 'paragraph', sentences: ['Done (finally).'] }, { kind: 'heading', sentences: ['Next'] }], 'Done (finally). Next'],
    [[{ kind: 'attachment', sentences: ['2 images.'] }], ''],
  ];
  for (const [blocks, want] of cases) {
    const { text, starts } = introText(blocks);
    assert.equal(text, want);
    const flat = blocks.filter((b) => ['paragraph', 'heading', 'list_item'].includes(b.kind)).flatMap((b) => b.sentences);
    assert.equal(starts.length, flat.length);
    flat.forEach((s, i) => assert.equal(text.slice(starts[i], starts[i] + s.length), s, `start of «${s}» in «${text}»`));
  }
});

// ── #11 attributions need a date; "said" needs a colon and an address ───────
await test('#11 attribution lines: real ones (several languages) yes, prose no', () => {
  const yes = [
    'On Tue, Nov 3, 2026 at 4:12 PM Lena Fischer <lena@x.example> wrote:',
    'On Nov 3, 2026, at 16:12, Lena <lena@x.example> wrote:',
    'On Tue, Nov 3, 2026 at 4:12 PM, Lena Fischer wrote:',
    'On 11/3/26 4:12 PM, Lena Fischer wrote:',
    'On Tuesday, November 3, Lena Fischer wrote:',
    'On Nov 3, 2026, at 16:12, Lena <lena@x.example> said:',
    'Le mar. 3 nov. 2026 à 16:12, Lena Fischer <lena@x.example> a écrit :',
    'Le 20/11/2026 à 18:02, Greg Kestin a écrit :',
    'Am 20.11.2026 um 18:02 schrieb Greg Kestin:',
    'Am Di., 3. Nov. 2026 um 16:12 Uhr schrieb Lena Fischer <lena@x.example>:',
    'El mar, 3 nov 2026 a las 16:12, Lena Fischer (<lena@x.example>) escribió:',
    'Il giorno mar 3 nov 2026 alle ore 16:12 Lena Fischer <lena@x.example> ha scritto:',
    'Em ter., 3 de nov. de 2026 às 16:12, Lena Fischer <lena@x.example> escreveu:',
    'Op di 3 nov 2026 om 16:12 schreef Lena Fischer <lena@x.example>:',
    'Den tis 3 nov. 2026 kl 16:12 skrev Lena Fischer <lena@x.example>:',
    'W dniu wt., 3.11.2026 o 16:12 Lena Fischer <lena@x.example> napisał:',
    '2026년 11월 3일 (화) 오후 4:12, Lena Fischer <lena@x.example>님이 작성:',
    'Lena Fischer wrote on Tue, Nov 3, 2026 at 4:12 PM:',
  ];
  const no = ['On Tuesday the board said', 'On the call yesterday the client said:', 'On Tuesday we wrote the grant.', 'On the call yesterday the client wrote:', 'On Nov 3 the board said:', 'On Monday, Lena said:', 'On reflection, the committee writes'];
  for (const l of yes) assert.equal(lexicon.isAttribution(l), true, l);
  for (const l of no) assert.equal(lexicon.isAttribution(l), false, l);
});

await test('#11 prose that starts "On …" stays the message; real reply chains still collapse', () => {
  const plain = mail({ body: 'Hi team,\n\nOn Tuesday the board said\n\nwe need to cut travel costs by ten percent this quarter. Please send me your ideas by Friday.\n\nThanks,\nDana', subject: 'Costs' });
  assert.ok(said(plain).join(' ').includes('cut travel costs'), 'plain text');
  const html = mail({ bodyHtml: '<div>Hi team,</div><div><br></div><div>On the call yesterday the client said:</div><blockquote>We will sign the contract next week.</blockquote><div>So let us prepare the paperwork.</div>', subject: 'Contract' });
  const zones = analyzeMessage(html).blocks.filter((b) => b.zone === 'quote');
  assert.equal(zones.length, 0, 'a blockquote without an attribution is a quotation in the text');
  assert.ok(said(html).join(' ').includes('We will sign the contract next week.'));
  const chain = mail({ body: 'Works for me.\n\nOn Tue, Nov 3, 2026 at 4:12 PM Lena Fischer <lena@x.example> wrote:\n> Can we meet Thursday?\n> Lena', subject: 'Re: meet' });
  assert.deepEqual(said(chain), ['Works for me.']);
  for (const [name, needle] of [['02-gmail-reply-chain', 'Can you take the second session'], ['03-outlook-reply', 'attached is the renewal'], ['14-outlook-mobile-yahoo', 'Blue Hills']]) {
    const m = fixture(name);
    assert.equal(analyzeMessage(m).blocks.find((b) => b.text.includes(needle))?.zone, 'quote', name);
    assert.ok(!said(m).join(' ').includes(needle), `${name}: quoted history is not read`);
  }
});

// ── #12 one list of header names ────────────────────────────────────────────
await test('#12 header names: one list; every language of From / Sent forms a header cluster', () => {
  for (const k of ['gesendet', 'envoyé', 'enviado', 'verzonden', 'inviato', 'datum', 'fecha']) assert.ok(lexicon.HEADER_KEYS.sent.includes(k), k);
  assert.equal(lexicon.headerField('Verzonden'), 'sent');
  assert.equal(lexicon.headerField('Objet'), 'subject');
  assert.equal(lexicon.headerField('Nonsense'), null);
  assert.ok(lexicon.isHeaderCluster(['Van: Lena Fischer', 'Verzonden: dinsdag 3 november 2026 16:12', 'Aan: Greg'], 0));
  assert.ok(lexicon.isHeaderCluster(['De : Lena Fischer', 'Envoyé : mardi 3 novembre 2026 16:12'], 0));
  assert.ok(lexicon.isHeaderCluster(['From: Lena Fischer Sent: Tuesday, November 3, 2026 4:12 PM To: Greg'], 0));
  assert.ok(!lexicon.isHeaderCluster(['From: the desk of the director', 'Please read the note below.'], 0));
  assert.match('Verzonden: 3 november', lexicon.SENT_LINE_RE);
  assert.match('Från: Lena', lexicon.FROM_LINE_RE);
  assert.match('Onderwerp: Zaal', lexicon.HEADER_LINE_RE);
});

// ── #17 link annotation for the model ──────────────────────────────────────
await test('#17 agent text: each link annotated at its own occurrence; "$&" in sender text is literal', () => {
  const cases = [
    ['<p>Pay <a href="https://pay.example/x">$&amp; more</a> today.</p>', 'Pay $& more (pay.example) today.'],
    ['<p>Pay <a href="https://pay.example/x">$\' and $`</a> now.</p>', "Pay $' and $` (pay.example) now."],
    ['<p>See <a href="https://a.example/">here</a> and <a href="https://b.example/">here</a>.</p>', 'See here (a.example) and here (b.example).'],
    ['<p>Verify at <a href="https://evil.example/login">paypal.com</a> today; paypal.com never asks.</p>', 'Verify at paypal.com (→ evil.example — NOT the site its text names) today; paypal.com never asks.'],
    ['<p>Docs at <a href="https://docs.example.com/x">https://docs.example.com/x</a> and <a href="https://shop.example/">the shop</a>.</p>', 'Docs at https://docs.example.com/x and the shop (shop.example).'],
    ['<p>The plan renews thereafter. Details are <a href="https://help.example/x">there</a>.</p>', 'The plan renews thereafter. Details are there (help.example).'],
  ];
  for (const [html, want] of cases) assert.equal(agentText(mail({ bodyHtml: html })), want);
});

// ── #7 defence in depth: openExternal opens web, mail, phone and SMS links only (last: it fakes `window`) ──
await test('#7 openExternal refuses javascript:, data:, file: and other schemes', async () => {
  const opened = [];
  const hadWindow = 'window' in globalThis;
  const warn = console.warn;
  globalThis.window = { open: (u) => opened.push(u), location: { href: 'https://app.example/inbox', origin: 'https://app.example' } };
  console.warn = () => {};
  try {
    const { openExternal } = await load('src/lib/native.ts');
    for (const u of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x', 'file:///etc/passwd', 'blob:https://app.example/1', 'https://zoom.us/j/1', 'http://example.com/', 'mailto:a@b.example', 'tel:+15550100', 'sms:+15550100', '/api/auth/google?x=1']) await openExternal(u);
  } finally {
    console.warn = warn;
    if (!hadWindow) delete globalThis.window;
  }
  assert.deepEqual(opened, ['https://zoom.us/j/1', 'http://example.com/', 'mailto:a@b.example', 'tel:+15550100', 'sms:+15550100', '/api/auth/google?x=1']);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) console.log(`failed: ${failures.join('; ')}`);
process.exit(failures.length ? 1 : 0);
