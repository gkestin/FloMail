/**
 * Synthetic render fixtures (docs/RENDERING.md §10): every hard case the renderer and the read
 * plan must get right, as real RFC 822 files. All names, addresses and content are invented.
 *
 *   node scripts/render/fixtures/build.mjs      → scripts/render/fixtures/eml/*.eml
 *
 * Expectations live in expect.json next to this file (what must / must not be spoken, the
 * render mode, which zones collapse). The .eml files are generated, deterministic and committed.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'eml');
fs.mkdirSync(out, { recursive: true });

// ── a tiny MIME writer ───────────────────────────────────────────────────────
let boundarySeq = 0;
const b64 = (buf) => Buffer.from(buf).toString('base64').replace(/.{76}/g, '$&\r\n');
function qp(text, charset = 'utf-8') {
  const bytes = charset === 'utf-8' ? Buffer.from(text, 'utf8') : Buffer.from(text, 'latin1');
  let line = '';
  const lines = [];
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0x0a) {
      lines.push(line);
      line = '';
      continue;
    }
    if (c === 0x0d) continue;
    const ch = (c >= 33 && c <= 126 && c !== 61) || c === 32 ? String.fromCharCode(c) : `=${c.toString(16).toUpperCase().padStart(2, '0')}`;
    if (line.length + ch.length > 75) {
      lines.push(`${line}=`);
      line = '';
    }
    line += ch;
  }
  lines.push(line);
  return lines.map((l) => l.replace(/ $/, '=20')).join('\r\n');
}
/** A leaf part. enc: 'qp' | 'b64' | '7bit' | '8bit'. */
function leaf(type, body, { enc = 'qp', charset = 'utf-8', headers = {}, filename, inline, cid, method } = {}) {
  const ct = [type];
  if (type.startsWith('text/')) ct.push(`charset="${charset}"`);
  if (method) ct.push(`method=${method}`);
  if (filename && !type.startsWith('text/')) ct.push(`name="${filename}"`);
  const h = { 'Content-Type': ct.join('; '), 'Content-Transfer-Encoding': enc === 'b64' ? 'base64' : enc === 'qp' ? 'quoted-printable' : enc, ...headers };
  if (filename) h['Content-Disposition'] = `${inline ? 'inline' : 'attachment'}; filename="${filename}"`;
  if (cid) h['Content-ID'] = `<${cid}>`;
  let encoded;
  if (enc === 'b64') encoded = b64(typeof body === 'string' ? Buffer.from(body, charset === 'utf-8' ? 'utf8' : 'latin1') : body);
  else if (enc === 'qp') encoded = qp(body, charset);
  else encoded = String(body).replace(/\r?\n/g, '\r\n');
  return { headers: h, body: encoded };
}
function multi(subtype, parts, extra = {}) {
  const boundary = `----=_fm_${subtype}_${++boundarySeq}`;
  const body = parts.map((p) => `--${boundary}\r\n${serializeHeaders(p.headers)}\r\n\r\n${p.body}`).join('\r\n') + `\r\n--${boundary}--`;
  return { headers: { 'Content-Type': `multipart/${subtype}; boundary="${boundary}"`, ...extra }, body };
}
function serializeHeaders(h) {
  return Object.entries(h)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n');
}
function message(headers, part) {
  const h = { 'MIME-Version': '1.0', ...headers, ...part.headers };
  return `${serializeHeaders(h)}\r\n\r\n${part.body}\r\n`;
}
const rfc2047 = (s) => `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
// 1×1 transparent GIF and a "photo" big enough to judge a thumbnail by — real bytes so cid images decode.
const GIF_1x1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const PDF_TINY = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

/** A truecolour PNG from a pixel function (deterministic: same bytes on every build). */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(width, height, pixel) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB, no interlace
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1); // filter byte 0 (none) at the start of each row
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), row + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]);
}
// "Main hall with round tables": a warm wall over a wooden floor, three round tables — 360×240.
const HALL_PNG = png(360, 240, (x, y) => {
  const tables = [90, 180, 270].some((cx) => ((x - cx) / 34) ** 2 + ((y - 178) / 12) ** 2 <= 1);
  if (tables) return [250, 250, 246];
  if (y < 150) {
    const t = y / 150;
    const window = y > 30 && y < 110 && (x % 90) > 30 && (x % 90) < 60;
    return window ? [196, 222, 240] : [Math.round(214 - 30 * t), Math.round(190 - 34 * t), Math.round(160 - 40 * t)];
  }
  const t = (y - 150) / 90;
  return [Math.round(150 - 40 * t + ((x >> 4) % 2) * 8), Math.round(102 - 30 * t), Math.round(62 - 20 * t)];
});

const fixtures = {};
const add = (name, text) => {
  fixtures[name] = text;
};
const base = (from, to, subject, date, id, extra = {}) => ({
  From: from,
  To: to,
  Subject: subject,
  Date: date,
  'Message-ID': `<${id}@fixtures.flomail.test>`,
  ...extra,
});

// 01 — plain text, hard-wrapped, "-- " signature, iPhone footer.
add(
  '01-plain-personal',
  message(
    base('Maya Chen <maya.chen@example.org>', 'Greg Kestin <greg@example.com>', 'Lunch Thursday?', 'Tue, 24 Nov 2026 09:14:00 -0500', 'plain1'),
    leaf(
      'text/plain',
      `Hi Greg,

Are you free for lunch on Thursday? I was thinking 12:30 at the Thai place on
Mass Ave, the one near the bookstore. I can book a table for 3 if Dana wants
to join us.

Also, the budget numbers came back: $4,250.00 for Q1, up 12% from last year.

Thanks,
Maya

--
Maya Chen | Program Director
Example Foundation
+1 (617) 555-0142 | maya.chen@example.org

Sent from my iPhone`,
    ),
  ),
);

// 02 — Gmail reply chain: gmail_quote + gmail_attr + nested blockquotes + gmail_signature.
add(
  '02-gmail-reply-chain',
  message(
    base('Dana Ortiz <dana@example.net>', 'Greg Kestin <greg@example.com>', 'Re: Re: Workshop agenda', 'Wed, 25 Nov 2026 16:02:11 -0800', 'gmail2', { 'In-Reply-To': '<g1@x>', References: '<g0@x> <g1@x>' }),
    multi('alternative', [
      leaf('text/plain', `Sounds good. I'll send the slides by Friday.\n\nDana\n\nOn Wed, Nov 25, 2026 at 3:40 PM Greg Kestin <greg@example.com> wrote:\n> Can you take the second session?\n>\n> On Tue, Nov 24, 2026 at 9:00 AM Dana Ortiz <dana@example.net> wrote:\n>> Here is the draft agenda.\n`),
      leaf(
        'text/html',
        `<div dir="ltr">Sounds good. I'll send the slides by <b>Friday</b>.<div><br></div><div>Dana</div><div><br></div><div><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div dir="ltr"><div>Dana Ortiz</div><div>Senior Research Fellow, Example Institute</div><div><a href="https://example.net/dana">example.net/dana</a> · 555-0199</div></div></div></div></div><br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Wed, Nov 25, 2026 at 3:40 PM Greg Kestin &lt;<a href="mailto:greg@example.com">greg@example.com</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">Can you take the second session?</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Tue, Nov 24, 2026 at 9:00 AM Dana Ortiz &lt;<a href="mailto:dana@example.net">dana@example.net</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">Here is the draft agenda.<ol><li>Welcome</li><li>Session one</li><li>Session two</li></ol></div></blockquote></div></blockquote></div>`,
      ),
    ]),
  ),
);

// 03 — Outlook desktop reply: WordSection1, MsoNormal, o:p, conditional comments, divRplyFwdMsg, disclaimer.
add(
  '03-outlook-reply',
  message(
    base('"Patel, Ravi" <ravi.patel@corp.example>', 'Greg Kestin <greg@example.com>', 'RE: Contract renewal', 'Thu, 26 Nov 2026 14:30:00 +0000', 'outlook3', { 'X-Mailer': 'Microsoft Outlook 16.0', 'Thread-Index': 'AdtA' }),
    multi('alternative', [
      leaf('text/plain', `Hi Greg,\n\nApproved. Please countersign by December 4.\n\nRegards,\nRavi\n\nFrom: Greg Kestin <greg@example.com>\nSent: Wednesday, November 25, 2026 10:11 AM\nTo: Patel, Ravi <ravi.patel@corp.example>\nSubject: Contract renewal\n\nRavi, attached is the renewal.\n`),
      leaf(
        'text/html',
        `<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns:m="http://schemas.microsoft.com/office/2004/12/omml" xmlns="http://www.w3.org/TR/REC-html40"><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><meta name="Generator" content="Microsoft Word 15 (filtered medium)"><!--[if !mso]><style>v\\:* {behavior:url(#default#VML);} o\\:* {behavior:url(#default#VML);}</style><![endif]--><style><!--
/* Font Definitions */
@font-face {font-family:"Cambria Math"; panose-1:2 4 5 3 5 4 6 3 2 4;}
@font-face {font-family:Aptos;}
p.MsoNormal, li.MsoNormal, div.MsoNormal {margin:0cm; font-size:12.0pt; font-family:"Aptos",sans-serif;}
a:link, span.MsoHyperlink {mso-style-priority:99; color:#467886; text-decoration:underline;}
span.EmailStyle20 {mso-style-type:personal-reply; font-family:"Aptos",sans-serif; color:windowtext;}
.MsoChpDefault {mso-style-type:export-only; font-size:10.0pt;}
@page WordSection1 {size:612.0pt 792.0pt; margin:72.0pt 72.0pt 72.0pt 72.0pt;}
div.WordSection1 {page:WordSection1;}
--></style><!--[if gte mso 9]><xml><o:shapedefaults v:ext="edit" spidmax="1026" /></xml><![endif]--></head><body lang="EN-US" link="#467886" vlink="#96607D" style="word-wrap:break-word"><div class="WordSection1"><p class="MsoNormal"><span style="font-size:11.0pt">Hi Greg,<o:p></o:p></span></p><p class="MsoNormal"><span style="font-size:11.0pt"><o:p>&nbsp;</o:p></span></p><p class="MsoNormal"><span style="font-size:11.0pt">Approved. Please countersign by December 4.<o:p></o:p></span></p><p class="MsoNormal"><span style="font-size:11.0pt"><o:p>&nbsp;</o:p></span></p><p class="MsoNormal"><span style="font-size:11.0pt">Regards,<o:p></o:p></span></p><p class="MsoNormal"><span style="font-size:11.0pt">Ravi<o:p></o:p></span></p><p class="MsoNormal"><b><span style="font-size:9.0pt;color:#7F7F7F">Ravi Patel</span></b><span style="font-size:9.0pt;color:#7F7F7F"> | VP Procurement | Corp Example Inc.<br>T +1 212 555 0100 | 1 Example Plaza, New York, NY 10001<o:p></o:p></span></p><p class="MsoNormal"><span style="font-size:11.0pt"><o:p>&nbsp;</o:p></span></p><div id="mail-editor-reference-message-container"><div style="border:none;border-top:solid #B5C4DF 1.0pt;padding:3.0pt 0cm 0cm 0cm"><p class="MsoNormal" style="margin-bottom:12.0pt"><b><span style="font-size:12.0pt;color:black">From: </span></b><span style="font-size:12.0pt;color:black">Greg Kestin &lt;greg@example.com&gt;<br><b>Sent: </b>Wednesday, November 25, 2026 10:11 AM<br><b>To: </b>Patel, Ravi &lt;ravi.patel@corp.example&gt;<br><b>Cc: </b>Legal Team &lt;legal@corp.example&gt;; Ana Lima &lt;ana@corp.example&gt;<br><b>Subject: </b>Contract renewal<o:p></o:p></span></p></div><p class="MsoNormal">Ravi, attached is the renewal.<o:p></o:p></p></div><p class="MsoNormal"><span style="font-size:7.5pt;color:gray">CONFIDENTIALITY NOTICE: This e-mail message, including any attachments, is for the sole use of the intended recipient(s) and may contain confidential and privileged information. Any unauthorized review, use, disclosure or distribution is prohibited. If you are not the intended recipient, please contact the sender by reply e-mail and destroy all copies of the original message.<o:p></o:p></span></p></div></body></html>`,
      ),
    ]),
  ),
);

// 04 — Apple Mail forward with cid inline photo (multipart/related) and a PDF attachment.
add(
  '04-apple-forward-cid',
  message(
    base('Sam Rivera <sam@example.org>', 'Greg Kestin <greg@example.com>', 'Fwd: Venue photos', 'Fri, 27 Nov 2026 08:05:00 -0600', 'apple4', { 'X-Mailer': 'Apple Mail (2.3826)' }),
    multi('mixed', [
      multi('related', [
        leaf(
          'text/html',
          `<html><head><meta http-equiv="content-type" content="text/html; charset=utf-8"></head><body style="overflow-wrap: break-word; -webkit-nbsp-mode: space; line-break: after-white-space;">See below — what do you think of the main hall?<br id="lineBreakAtBeginningOfMessage"><div><br><blockquote type="cite"><div>Begin forwarded message:</div><br class="Apple-interchange-newline"><div style="margin-top: 0px; margin-right: 0px; margin-bottom: 0px; margin-left: 0px;"><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif; color:rgba(0, 0, 0, 1.0);"><b>From: </b></span><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif;">Lena Fischer &lt;lena@venue.example&gt;<br></span></div><div style="margin-top: 0px; margin-right: 0px; margin-bottom: 0px; margin-left: 0px;"><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif; color:rgba(0, 0, 0, 1.0);"><b>Subject: </b></span><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif;"><b>Venue photos</b><br></span></div><div style="margin-top: 0px; margin-right: 0px; margin-bottom: 0px; margin-left: 0px;"><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif; color:rgba(0, 0, 0, 1.0);"><b>Date: </b></span><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif;">November 3, 2026 at 4:12:09 PM CST<br></span></div><div style="margin-top: 0px; margin-right: 0px; margin-bottom: 0px; margin-left: 0px;"><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif; color:rgba(0, 0, 0, 1.0);"><b>To: </b></span><span style="font-family: -webkit-system-font, Helvetica Neue, Helvetica, sans-serif;">Sam Rivera &lt;sam@example.org&gt;, Events &lt;events@example.org&gt;<br></span></div><br><div><div>Hi Sam,</div><div><br></div><div>Here is the main hall set up for 120 guests.</div><div><img src="cid:hall-photo@venue.example" alt="Main hall with round tables" width="480"></div><div>The rate is €2.400 per day, including AV.</div><div><br></div><div>Best,<br>Lena</div></div></div></blockquote></div><br><div>Sent from my iPhone</div></body></html>`,
        ),
        leaf('image/png', HALL_PNG, { enc: 'b64', filename: 'hall.png', inline: true, cid: 'hall-photo@venue.example' }),
      ]),
      leaf('application/pdf', PDF_TINY, { enc: 'b64', filename: 'Venue rates 2027.pdf' }),
    ]),
  ),
);

// 05 — Gmail-style forward block in HTML.
add(
  '05-gmail-forward',
  message(
    base('Greg Kestin <greg@example.com>', 'Jordan Pike <jordan@example.edu>', 'Fwd: Demo day schedule', 'Sat, 28 Nov 2026 10:00:00 -0500', 'gfwd5'),
    multi('alternative', [
      leaf('text/plain', `FYI — see the schedule below.\n\n---------- Forwarded message ---------\nFrom: Registrar <registrar@example.edu>\nDate: Mon, Nov 23, 2026 at 11:02 AM\nSubject: Demo day schedule\nTo: <greg@example.com>\n\nDemo day runs 9 to 5 in Hall B.\n`),
      leaf(
        'text/html',
        `<div dir="ltr">FYI — see the schedule below.<br><br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">---------- Forwarded message ---------<br>From: <strong class="gmail_sendername" dir="auto">Registrar</strong> <span dir="auto">&lt;<a href="mailto:registrar@example.edu">registrar@example.edu</a>&gt;</span><br>Date: Mon, Nov 23, 2026 at 11:02 AM<br>Subject: Demo day schedule<br>To: &lt;<a href="mailto:greg@example.com">greg@example.com</a>&gt;<br>Cc: Jordan Pike &lt;<a href="mailto:jordan@example.edu">jordan@example.edu</a>&gt;, Ana Lima &lt;<a href="mailto:ana@example.edu">ana@example.edu</a>&gt;<br></div><br><br><div dir="ltr"><p>Demo day runs 9 to 5 in Hall B.</p><table border="1" cellpadding="4" style="border-collapse:collapse"><thead><tr><th>Time</th><th>Team</th><th>Room</th></tr></thead><tbody><tr><td>9:00 AM</td><td>Alpha</td><td>B101</td></tr><tr><td>10:30 AM</td><td>Beta</td><td>B102</td></tr><tr><td>1:00 PM</td><td>Gamma</td><td>B101</td></tr><tr><td>2:30 PM</td><td>Delta</td><td>B103</td></tr><tr><td>4:00 PM</td><td>Epsilon</td><td>B102</td></tr></tbody></table><p>Registrar's Office</p></div></div></div>`,
      ),
    ]),
  ),
);

// 06 — Designed newsletter: 600px layout tables, preheader, view-in-browser, VML button, social row,
// footer, tracking pixel, media queries, dark-mode meta.
const NEWSLETTER = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html xmlns="http://www.w3.org/1999/xhtml"><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>The Weekly Bean</title><style type="text/css">
body{margin:0;padding:0;background:#f3efe9;}
.wrapper{width:100%;background:#f3efe9;}
.container{width:600px;}
h1{font-family:Georgia,serif;font-size:30px;color:#2b1d12;margin:0 0 12px;}
.btn a{background:#b4532a;color:#ffffff;padding:12px 24px;border-radius:4px;text-decoration:none;display:inline-block;font-family:Arial,sans-serif;}
@media only screen and (max-width:620px){ .container{width:100% !important;} .stack{display:block !important;width:100% !important;} .hide-mobile{display:none !important;} }
</style></head><body style="margin:0;padding:0;background-color:#f3efe9;">
<div style="display:none;font-size:1px;color:#f3efe9;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;">New single-origin beans are in — plus 20% off grinders this week only.&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;</div>
<table role="presentation" class="wrapper" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3efe9"><tr><td align="center">
<table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0">
<tr><td align="right" style="padding:8px 16px;font-family:Arial,sans-serif;font-size:11px;color:#8a7a6a;">Having trouble viewing this email? <a href="https://click.beanmail.example/view?u=abc123&amp;id=9f" style="color:#8a7a6a;">View it in your browser</a></td></tr>
<tr><td align="center" style="padding:24px 0;"><a href="https://click.beanmail.example/c/1?u=abc123"><img src="https://img.beanmail.example/logo.png" width="180" height="48" alt="The Weekly Bean" style="display:block;border:0;"></a></td></tr>
<tr><td><img src="https://img.beanmail.example/hero-ethiopia.jpg" width="600" alt="Freshly roasted Ethiopian beans in a burlap sack" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></td></tr>
<tr><td bgcolor="#ffffff" style="padding:32px 40px;font-family:Arial,sans-serif;font-size:16px;line-height:24px;color:#3d2e22;">
<h1>New arrivals: Yirgacheffe and Huila</h1>
<p style="margin:0 0 16px;">Our two new single-origin coffees landed this week. The Yirgacheffe is bright and floral; the Huila is chocolatey with a hint of cherry.</p>
<p style="margin:0 0 24px;">Order before Sunday and take 20% off any grinder with code GRIND20.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="btn" align="center" bgcolor="#b4532a" style="border-radius:4px;"><!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="https://click.beanmail.example/c/2?u=abc123" style="height:44px;v-text-anchor:middle;width:200px;" arcsize="10%" fillcolor="#b4532a"><center style="color:#ffffff;">Shop new arrivals</center></v:roundrect><![endif]--><!--[if !mso]><!--><a href="https://click.beanmail.example/c/2?u=abc123" style="background:#b4532a;color:#ffffff;padding:12px 24px;border-radius:4px;text-decoration:none;display:inline-block;font-family:Arial,sans-serif;">Shop new arrivals</a><!--<![endif]--></td></tr></table>
</td></tr>
<tr><td bgcolor="#ffffff" style="padding:0 40px 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="stack" width="50%" valign="top" style="padding-right:12px;font-family:Arial,sans-serif;font-size:14px;line-height:21px;color:#3d2e22;"><img src="https://img.beanmail.example/grinder.jpg" width="248" alt="Burr grinder" style="display:block;width:100%;height:auto;"><h2 style="font-family:Georgia,serif;font-size:20px;margin:12px 0 8px;">Grind fresh</h2><p style="margin:0;">Burr grinders give an even grind for better extraction.</p></td>
<td class="stack" width="50%" valign="top" style="padding-left:12px;font-family:Arial,sans-serif;font-size:14px;line-height:21px;color:#3d2e22;"><img src="https://img.beanmail.example/kettle.jpg" width="248" alt="" style="display:block;width:100%;height:auto;"><h2 style="font-family:Georgia,serif;font-size:20px;margin:12px 0 8px;">Pour-over basics</h2><p style="margin:0;">Water just off the boil, a slow spiral pour, and three minutes.</p></td>
</tr></table></td></tr>
<tr><td align="center" style="padding:24px;"><a href="https://click.beanmail.example/c/3"><img src="https://img.beanmail.example/ig.png" width="24" height="24" alt="Instagram"></a>&nbsp;<a href="https://click.beanmail.example/c/4"><img src="https://img.beanmail.example/fb.png" width="24" height="24" alt="Facebook"></a>&nbsp;<a href="https://click.beanmail.example/c/5"><img src="https://img.beanmail.example/x.png" width="24" height="24" alt="X"></a></td></tr>
<tr><td align="center" style="padding:0 24px 32px;font-family:Arial,sans-serif;font-size:11px;line-height:16px;color:#8a7a6a;">You are receiving this email because you signed up at weeklybean.example.<br>The Weekly Bean, 42 Roastery Lane, Portland, OR 97201<br><a href="https://click.beanmail.example/unsub?u=abc123" style="color:#8a7a6a;">Unsubscribe</a> · <a href="https://click.beanmail.example/prefs?u=abc123" style="color:#8a7a6a;">Update preferences</a> · <a href="https://weeklybean.example/privacy" style="color:#8a7a6a;">Privacy policy</a><br>© 2026 The Weekly Bean. All rights reserved.</td></tr>
</table></td></tr></table>
<img src="https://open.beanmail.example/o/abc123.gif" width="1" height="1" alt="" style="display:block;height:1px;width:1px;border:0;">
</body></html>`;
add(
  '06-newsletter-layout',
  message(
    base('The Weekly Bean <hello@weeklybean.example>', 'greg@example.com', 'New arrivals: Yirgacheffe and Huila ☕', 'Thu, 26 Nov 2026 07:00:00 +0000', 'news6', {
      'List-Unsubscribe': '<https://click.beanmail.example/unsub?u=abc123>, <mailto:unsub@beanmail.example>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Subject': rfc2047('New arrivals: Yirgacheffe and Huila ☕'),
    }),
    multi('alternative', [leaf('text/plain', 'The Weekly Bean\n\nNew arrivals: Yirgacheffe and Huila\n\nOur two new single-origin coffees landed this week.\n\nShop: https://click.beanmail.example/c/2?u=abc123\n\nUnsubscribe: https://click.beanmail.example/unsub?u=abc123'), leaf('text/html', NEWSLETTER)]),
  ),
);

// 07 — dark-on-dark: dark text with no background (relies on white), plus a designed dark section.
add(
  '07-dark-text-no-bg',
  message(
    base('Product Updates <updates@toolco.example>', 'greg@example.com', 'Your November product update', 'Wed, 25 Nov 2026 12:00:00 +0000', 'dark7'),
    leaf(
      'text/html',
      `<html><body><div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;font-size:15px;line-height:1.5"><p style="color:#222222">Hi there,</p><p style="color:#333">Three things shipped this month:</p><ul style="color:#111"><li><font color="#000000">Shared folders</font> — invite up to 10 people.</li><li><span style="color:rgb(40,40,40)">Offline mode</span> for the iOS app.</li><li style="color:#c0392b">A fix for the sync bug some of you reported.</li></ul><table width="100%" cellpadding="16" style="background-color:#111827;border-radius:8px"><tr><td style="color:#f9fafb;font-size:14px">Tip: press <b style="color:#93c5fd">⌘K</b> to open the command bar anywhere.</td></tr></table><p style="color:#555555;font-size:12px">— The ToolCo team</p></div></body></html>`,
    ),
  ),
);

// 08 — Receipt with a real data table, order number, total.
add(
  '08-receipt-data-table',
  message(
    base('Example Outfitters <orders@outfitters.example>', 'greg@example.com', 'Your order #A-10293 has shipped', 'Tue, 24 Nov 2026 18:22:00 +0000', 'rcpt8'),
    leaf(
      'text/html',
      `<table role="presentation" width="100%" style="background:#ffffff"><tr><td align="center"><table role="presentation" width="560" style="font-family:Arial,sans-serif;color:#222"><tr><td><h1 style="font-size:22px">Your order has shipped</h1><p>Order <b>#A-10293</b> · placed November 21, 2026</p><p>Tracking number: 1Z999AA10123456784 (UPS). Estimated delivery: Monday, November 30.</p><table width="100%" cellpadding="6" style="border-collapse:collapse;font-size:14px"><thead><tr style="border-bottom:1px solid #ddd"><th align="left">Item</th><th align="center">Qty</th><th align="right">Price</th></tr></thead><tbody><tr><td>Merino wool socks</td><td align="center">2</td><td align="right">$36.00</td></tr><tr><td>Trail running cap</td><td align="center">1</td><td align="right">$28.00</td></tr><tr><td>Water bottle, 750 ml</td><td align="center">1</td><td align="right">$19.50</td></tr></tbody><tfoot><tr><td colspan="2" align="right">Subtotal</td><td align="right">$83.50</td></tr><tr><td colspan="2" align="right">Shipping</td><td align="right">$0.00</td></tr><tr><td colspan="2" align="right"><b>Total</b></td><td align="right"><b>$83.50</b></td></tr></tfoot></table><p style="font-size:12px;color:#777">Questions? Reply to this email or visit our help center. Example Outfitters, 500 Market St, San Francisco, CA 94105.</p></td></tr></table></td></tr></table>`,
    ),
  ),
);

// 09 — Calendar invite: text + html + text/calendar (METHOD:REQUEST) + .ics attachment.
const ICS = `BEGIN:VCALENDAR\r\nPRODID:-//Example Calendar//EN\r\nVERSION:2.0\r\nCALSCALE:GREGORIAN\r\nMETHOD:REQUEST\r\nBEGIN:VTIMEZONE\r\nTZID:America/New_York\r\nBEGIN:STANDARD\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nTZNAME:EST\r\nDTSTART:19701101T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nDTSTART;TZID=America/New_York:20261201T150000\r\nDTEND;TZID=America/New_York:20261201T153000\r\nDTSTAMP:20261127T150000Z\r\nORGANIZER;CN=Dana Ortiz:mailto:dana@example.net\r\nUID:fixture-9-invite@example.net\r\nATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Greg Kestin:mailto:greg@example.com\r\nATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Dana Ortiz:mailto:dana@example.net\r\nSUMMARY:Grant proposal check-in\r\nLOCATION:Room 204\\, Science Center\r\nDESCRIPTION:Quick check-in on the budget section.\\n\\nJoin by phone: +1 617-555-0177\r\nSEQUENCE:0\r\nSTATUS:CONFIRMED\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
add(
  '09-calendar-invite',
  message(
    base('Dana Ortiz <dana@example.net>', 'greg@example.com', 'Invitation: Grant proposal check-in @ Tue Dec 1, 2026 3pm - 3:30pm (EST) (greg@example.com)', 'Fri, 27 Nov 2026 10:00:00 -0500', 'ics9'),
    multi('mixed', [
      multi('alternative', [
        leaf('text/plain', 'Grant proposal check-in\nTuesday Dec 1, 2026 ⋅ 3pm – 3:30pm\nEastern Time - New York\n\nLocation\nRoom 204, Science Center\n\nQuick check-in on the budget section.\n\nJoin by phone: +1 617-555-0177\n\nReply for greg@example.com\nYes: https://calendar.example/rsvp?st=1&token=abc\nNo: https://calendar.example/rsvp?st=2&token=abc\nMaybe: https://calendar.example/rsvp?st=3&token=abc\n\nInvitation from Example Calendar\nYou are receiving this email because you are an attendee on the event.'),
        leaf(
          'text/html',
          `<div style="font-family:Roboto,Arial,sans-serif"><table role="presentation" width="100%"><tr><td><h2 style="font-size:20px;font-weight:400">Grant proposal check-in</h2><table role="presentation"><tr><td style="color:#70757a;width:80px">When</td><td>Tuesday Dec 1, 2026 ⋅ 3pm – 3:30pm (Eastern Time - New York)</td></tr><tr><td style="color:#70757a">Location</td><td>Room 204, Science Center</td></tr><tr><td style="color:#70757a">Guests</td><td><a href="mailto:dana@example.net">Dana Ortiz</a> - organizer<br><a href="mailto:greg@example.com">Greg Kestin</a></td></tr></table><p>Quick check-in on the budget section.</p><p>Join by phone: +1 617-555-0177</p><div>Reply for greg@example.com <a href="https://calendar.example/rsvp?st=1&amp;token=abc">Yes</a> <a href="https://calendar.example/rsvp?st=2&amp;token=abc">No</a> <a href="https://calendar.example/rsvp?st=3&amp;token=abc">Maybe</a> <a href="https://calendar.example/event?eid=abc">More options</a></div><p style="font-size:11px;color:#70757a">Invitation from Example Calendar<br>You are receiving this email because you are an attendee on the event. To stop receiving future updates for this event, decline this event.</p></td></tr></table></div>`,
        ),
        leaf('text/calendar', ICS, { enc: '7bit', method: 'REQUEST' }),
      ]),
      leaf('application/ics', ICS, { enc: 'b64', filename: 'invite.ics' }),
    ]),
  ),
);

// 10 — RTL (Hebrew) with mixed numbers and English.
add(
  '10-rtl-hebrew',
  message(
    base('Noa Levi <noa@example.co.il>', 'greg@example.com', rfc2047('פגישה ביום שלישי'), 'Mon, 23 Nov 2026 11:30:00 +0200', 'rtl10'),
    leaf('text/html', `<div dir="rtl" style="font-family:Arial">שלום גרג,<br><br>הפגישה נקבעה ליום שלישי בשעה 14:00 בחדר 3.<br>אנא אשר את ההשתתפות עד יום ראשון.<br><br>תודה,<br>נועה</div>`, { enc: 'b64' }),
  ),
);

// 11 — Broken and hostile HTML: unclosed tags, script, handlers, javascript: URLs, form, iframe,
// svg onload, meta refresh, base, position:fixed overlay, CSS expression/@import.
add(
  '11-broken-hostile',
  message(
    base('Weird Sender <weird@hostile.example>', 'greg@example.com', 'Totally normal message', 'Sun, 22 Nov 2026 03:00:00 +0000', 'bad11'),
    leaf(
      'text/html',
      `<html><head><meta http-equiv="refresh" content="0;url=https://evil.example/"><base href="https://evil.example/"><style>@import url(https://evil.example/track.css); body{background:url(https://evil.example/bg.gif?u=1)} .x{width:expression(alert(1))} .overlay{position:fixed;top:0;left:0;width:100%;height:100%;z-index:99999}</style><script>alert('xss')</script></head><body onload="alert(1)"><div class="overlay"><a href="https://evil.example/login">Session expired — sign in again</a></div><p>Hello <b>there<p>The paragraph above never closed.<div><table><tr><td>cell one<td>cell two</table></div><p><a href="javascript:alert(1)">click me</a> and <a href="  JaVaScRiPt:alert(2)">me</a></p><img src="x" onerror="alert(3)"><svg onload="alert(4)"><circle r="5"/></svg><iframe src="https://evil.example/frame"></iframe><form action="https://evil.example/steal"><input name="password" type="password"><button>Log in</button></form><object data="https://evil.example/x.swf"></object><p style="background-image:url('javascript:alert(5)')">Styled</p><math><mtext><table><mglyph><style><img src=x onerror=alert(6)></style></mglyph></table></mtext></math><p>End of message.</p></body></html>`,
    ),
  ),
);

// 12 — windows-1252 quoted-printable plain text + format=flowed + quote levels.
add(
  '12-cp1252-flowed',
  message(
    base('=?iso-8859-1?Q?Ren=E9e_Dubois?= <renee@example.fr>', 'greg@example.com', '=?windows-1252?Q?Re:_Caf=E9_=96_pr=E9vu_=E0_10h?=', 'Sat, 21 Nov 2026 10:00:00 +0100', 'cp12'),
    {
      headers: { 'Content-Type': 'text/plain; charset="windows-1252"; format=flowed; delsp=no', 'Content-Transfer-Encoding': 'quoted-printable' },
      body: qp(
        'Bonjour Greg,\n\nC\x92est parfait \x96 le caf\xe9 \xe0 10h me va tr\xe8s bien. Le prix est de 12\x80 par \nperson, avec \x93croissants\x94 inclus.\n\n\xc0 bient\xf4t,\nRen\xe9e\n\nLe 20/11/2026 \xe0 18:02, Greg Kestin a \xe9crit :\n> Ren\xe9e, on se retrouve au caf\xe9 samedi ?\n>> Pierre a dit oui.\n',
        'latin1',
      ),
    },
  ),
);

// 13 — Phishing-style mismatched link + a bare URL + a long tracking link.
add(
  '13-link-mismatch',
  message(
    base('Account Team <no-reply@bank-secure.example>', 'greg@example.com', 'Action required: verify your account', 'Fri, 20 Nov 2026 22:00:00 +0000', 'phish13'),
    leaf('text/html', `<p>Dear customer,</p><p>We noticed unusual activity. Please verify your account at <a href="https://evil.example/login?x=1">https://www.mybank.example/verify</a> within 24 hours.</p><p>Or copy this address into your browser: https://www.mybank.example/help</p><p>Read our <a href="https://click.tracker.example/ls/click?upn=aGVsbG8gd29ybGQgdGhpcyBpcyBhIHZlcnkgbG9uZyB0cmFja2luZyB0b2tlbg">security tips</a>.</p>`),
  ),
);

// 14 — Outlook mobile + Yahoo quoted + "Get Outlook for iOS".
add(
  '14-outlook-mobile-yahoo',
  message(
    base('Chris Moore <chris.moore@example.com>', 'greg@example.com', 'Re: Saturday hike', 'Thu, 19 Nov 2026 07:45:00 -0800', 'olm14'),
    leaf(
      'text/html',
      `<html><head></head><body><div dir="ltr"><div dir="ltr">Count me in! I'll bring snacks.</div></div><div id="ms-outlook-mobile-signature"><div><br></div>Get <a href="https://aka.ms/o0ukef">Outlook for iOS</a></div><hr style="display:inline-block;width:98%" tabindex="-1"><div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt" color="#000000"><b>From:</b> Pat Kim &lt;pat@example.com&gt;<br><b>Sent:</b> Wednesday, November 18, 2026 9:12:44 PM<br><b>To:</b> Chris Moore &lt;chris.moore@example.com&gt;; Greg Kestin &lt;greg@example.com&gt;<br><b>Subject:</b> Saturday hike</font><div>&nbsp;</div></div><div class="yahoo_quoted"><div>Who's in for Blue Hills on Saturday at 8?</div></div></body></html>`,
    ),
  ),
);

// 15 — Short Gmail HTML personal mail with a link and an emoji (the most common case).
add(
  '15-gmail-short-html',
  message(
    base('Ana Lima <ana.lima@example.com>', 'greg@example.com', 'Slides', 'Wed, 25 Nov 2026 20:41:00 -0500', 'gsh15'),
    multi('alternative', [
      leaf('text/plain', 'Here are the slides from today: https://docs.example.com/d/1AbC\n\nThanks again 🙏\nAna\n'),
      leaf('text/html', `<div dir="ltr">Here are the slides from today: <a href="https://docs.example.com/d/1AbC">https://docs.example.com/d/1AbC</a><div><br></div><div>Thanks again 🙏</div><div>Ana</div></div>`),
    ]),
  ),
);

// 16 — Images-only promo (all content in images with alt text) + hidden preheader.
add(
  '16-images-only-promo',
  message(
    base('MegaStore <deals@megastore.example>', 'greg@example.com', 'Black Friday: up to 60% off', 'Fri, 27 Nov 2026 05:00:00 +0000', 'img16', { 'List-Unsubscribe': '<https://megastore.example/u/1>' }),
    leaf(
      'text/html',
      `<div style="display:none;max-height:0;overflow:hidden">Doors open at midnight. Up to 60% off TVs, laptops and more.</div><center><table width="640" cellpadding="0" cellspacing="0" role="presentation"><tr><td><a href="https://megastore.example/bf"><img src="https://cdn.megastore.example/bf-hero.jpg" width="640" height="800" alt="Black Friday — up to 60% off everything" style="display:block"></a></td></tr><tr><td><a href="https://megastore.example/tv"><img src="https://cdn.megastore.example/bf-tv.jpg" width="640" height="400" alt="TVs from $199" style="display:block"></a></td></tr><tr><td><a href="https://megastore.example/laptops"><img src="https://cdn.megastore.example/bf-laptop.jpg" width="640" height="400" alt="Laptops from $349" style="display:block"></a></td></tr><tr><td align="center" style="font-size:10px;color:#999;padding:10px">MegaStore Inc. · 1 Commerce Way · <a href="https://megastore.example/u/1">Unsubscribe</a></td></tr></table></center><img src="https://t.megastore.example/open?id=77" width="1" height="1" style="display:none">`,
    ),
  ),
);

// 17 — Mailing list (Google Groups) footer.
add(
  '17-mailing-list-footer',
  message(
    base('Lee Wong <lee@example.edu>', 'physics-teachers@googlegroups.example', 'Lab safety goggles — recommendations?', 'Thu, 19 Nov 2026 15:10:00 -0500', 'list17', { 'List-Id': '<physics-teachers.googlegroups.example>' }),
    leaf(
      'text/plain',
      `Does anyone have a brand of goggles that doesn't fog up? Our current ones are useless after ten minutes.\n\nLee\n\n-- \nYou received this message because you are subscribed to the Google Groups "Physics Teachers" group.\nTo unsubscribe from this group and stop receiving emails from it, send an email to physics-teachers+unsubscribe@googlegroups.example.\nTo view this discussion visit https://groups.example.com/d/msgid/physics-teachers/abc123.\n`,
    ),
  ),
);

// 18 — Verification code (numbers must be read digit by digit) + legal footer.
add(
  '18-verification-code',
  message(
    base('Example Bank <alerts@bank.example>', 'greg@example.com', 'Your sign-in code', 'Sat, 28 Nov 2026 12:00:00 +0000', 'code18'),
    leaf('text/html', `<table role="presentation" width="100%"><tr><td align="center"><table role="presentation" width="480" style="font-family:Arial"><tr><td><p>Your one-time sign-in code is:</p><p style="font-size:32px;letter-spacing:6px;font-weight:bold">482917</p><p>It expires in 10 minutes. If you didn't try to sign in, call us at 1-800-555-0123.</p><p style="font-size:11px;color:#888">Example Bank, N.A. Member FDIC. Equal Housing Lender. Please do not reply to this email; this mailbox is not monitored.</p></td></tr></table></td></tr></table>`),
  ),
);

// 19 — Plain-text only marketing with long URLs and an ASCII separator.
add(
  '19-plain-marketing-urls',
  message(
    base('Conference Team <info@conf.example>', 'greg@example.com', 'Last chance: early-bird registration', 'Mon, 23 Nov 2026 14:00:00 +0000', 'ptm19'),
    leaf('text/plain', `EARLY-BIRD REGISTRATION CLOSES FRIDAY\n======================================\n\nJoin 2,000 educators in Chicago, March 12-14, 2027.\n\nRegister now: https://conf.example/register?utm_source=email&utm_medium=newsletter&utm_campaign=earlybird2027\n\n* 60+ sessions\n* Hands-on workshops\n* Networking reception on March 13\n\n------------------------------------------------------------\nYou're receiving this because you attended in 2026.\nUnsubscribe: https://conf.example/u?e=greg%40example.com\nConf Org, 100 Lake Shore Dr, Chicago, IL 60601\n`),
  ),
);

// 20 — A forwarded message attached as message/rfc822 (Outlook-style "forward as attachment").
add(
  '20-forward-as-attachment',
  message(
    base('Ravi Patel <ravi.patel@corp.example>', 'greg@example.com', 'FW: Signed agreement', 'Wed, 25 Nov 2026 09:00:00 +0000', 'rfc20'),
    multi('mixed', [
      leaf('text/plain', 'Greg, see the attached message from Legal.\n\nRavi'),
      {
        headers: { 'Content-Type': 'message/rfc822; name="Signed agreement.eml"', 'Content-Disposition': 'attachment; filename="Signed agreement.eml"' },
        body: message(base('Legal Team <legal@corp.example>', 'Ravi Patel <ravi.patel@corp.example>', 'Signed agreement', 'Tue, 24 Nov 2026 17:00:00 +0000', 'inner20'), leaf('text/plain', 'Ravi, the countersigned agreement is attached for your records.\n\nLegal')).replace(/\r\n$/, ''),
      },
    ]),
  ),
);

// 21 — A Gmail emoji reaction: text and HTML for other apps, plus Gmail's machine part with the emoji.
add(
  '21-gmail-reaction',
  message(
    { ...base('Dana Ruiz <dana.ruiz@example.org>', 'greg@example.com', 'Re: Lunch Thursday?', 'Thu, 26 Nov 2026 12:05:00 +0000', 'rx21'), 'In-Reply-To': '<pp01@fixtures.flomail.test>' },
    multi('alternative', [
      leaf('text/plain', '👍\n\nDana Ruiz reacted via Gmail <https://www.google.com/gmail/about/?utm_source=gmail-in-product&utm_medium=et&utm_campaign=emojireactionemail#app>'),
      leaf('text/vnd.google.email-reaction+json', '{\n  "emoji": "👍",\n  "version": 1\n}'),
      leaf('text/html', '<html><body><p style="font-size:50px;margin:15px 0">👍</p><span style="color:#5e5e5e">Dana Ruiz reacted via <a href="https://www.google.com/gmail/about/?utm_source=gmail-in-product&amp;utm_medium=et&amp;utm_campaign=emojireactionemail#app" style="color:#5e5e5e">Gmail</a></span></body></html>'),
    ]),
  ),
);

// 22 — Designed mail with PARTIAL dark-mode styles (DoorDash-style): its dark media query turns the
// panel navy but leaves the body copy dark. On our white paper card, under a dark OS, none of the dark
// rules may apply; the "Dark" (sender) theme applies them.
add(
  '22-partial-dark-styles',
  message(
    base('Snackbox <hello@snackbox.example>', 'greg@example.com', 'Come back for 50% off', 'Thu, 26 Nov 2026 14:00:00 +0000', 'pd22', { 'List-Unsubscribe': '<https://snackbox.example/u>' }),
    leaf('text/html', `<!doctype html><html><head><meta name="color-scheme" content="light dark"><style>
.panel{background:#bfe3ff;padding:24px}
.copy{color:#1d1d1f;font-family:Arial,sans-serif;font-size:16px;line-height:22px}
@media (prefers-color-scheme: dark){ .panel{background:#0b1f3a !important} .headline{color:#ff3b30 !important} }
@media only screen and (max-width:600px){ .panel{padding:16px !important} }
</style></head><body style="margin:0"><table role="presentation" width="100%"><tr><td align="center"><table role="presentation" width="600" class="panel" data-test="panel"><tr><td>
<h1 class="headline" style="font-family:Arial;color:#e0201b">COME BACK FOR 50% OFF</h1>
<p class="copy" data-test="copy">Use code SNACK50 on your next three orders. Valid until December 9.</p>
<p class="copy"><a href="https://snackbox.example/order" style="background:#e0201b;color:#fff;padding:10px 18px;border-radius:20px;text-decoration:none">Order now</a></p>
</td></tr></table>
<p style="font-size:11px;color:#777">You are receiving this because you have a Snackbox account. <a href="https://snackbox.example/u">Unsubscribe</a>. Snackbox Inc., 1 Market St, San Francisco, CA 94105.</p>
</td></tr></table></body></html>`),
  ),
);

// 23 — A mismatched link above a remote image that is slow to load: the frame's load event waits for the
// image, but the link must already go through the check (e2e-render stalls the image to prove it).
add(
  '23-link-before-slow-image',
  message(
    base('Parcel Desk <notice@parcel-desk.example>', 'greg@example.com', 'Your parcel is waiting', 'Sat, 28 Nov 2026 09:30:00 +0000', 'slow23'),
    leaf('text/html', `<p>Hello,</p><p>Your parcel could not be delivered. Reschedule at <a href="https://evil.example/reschedule">www.parcel-desk.example/reschedule</a> today.</p><p><img src="https://img.parcel-desk.example/slow-map.png" width="320" height="180" alt="Map of the depot"></p><p>Thank you.</p>`),
  ),
);

// 24 — A delivery-failure report (Outlook NDR style): a 548 px notice, then an 880 px "Message hops" data
// table whose cells hold long unbreakable tokens. The table scrolls on its own; the notice is not zoomed.
const HOP = (n, from, to) => `<tr><td>${n}</td><td>11/26/2026 9:0${n}:12 AM</td><td>${from}</td><td>${to}</td><td>Microsoft SMTP Server (version=TLS1_2, cipher=TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384)</td><td>${n} sec</td></tr>`;
add(
  '24-bounce-wide-table',
  message(
    base('Mail Delivery System <postmaster@outlook.example>', 'greg@example.com', 'Undeliverable: Agenda for Thursday', 'Thu, 26 Nov 2026 09:05:00 +0000', 'ndr24'),
    leaf('text/html', `<html><head><style>.ndr{font-family:'Segoe UI',Arial,sans-serif;font-size:16px;color:#333}.hops th{background:#f2f2f2;text-align:left}</style></head><body>
<div class="ndr" style="width:548px"><p style="font-size:21px;color:#c00" data-test="ndr-title">Your message to dana@unknown.example couldn't be delivered.</p>
<p>dana wasn't found at unknown.example.</p><p style="font-size:21px">More info for email admins</p><p>Status code: 550 5.1.10. The recipient's address doesn't exist.</p></div>
<p><b>Message hops</b></p>
<table class="hops" width="880" border="1" cellspacing="0" cellpadding="4" data-test="hops"><tr bgcolor="#f2f2f2"><th>HOP</th><th>TIME (UTC)</th><th>FROM</th><th>TO</th><th>WITH</th><th>RELAY TIME</th></tr>
${HOP(1, 'AB1PR00MB0001.namprd00.prod.outlook.example', 'AB1PR00MB0001.namprd00.prod.outlook.example')}${HOP(2, 'AB1PR00MB0001.namprd00.prod.outlook.example', 'CD2PR00MB0002.namprd00.prod.outlook.example')}${HOP(3, 'CD2PR00MB0002.namprd00.prod.outlook.example', 'EF3PR00MB0003.namprd00.prod.outlook.example')}</table>
<p><b>Original message headers:</b></p>
<pre style="white-space:pre">Received: from AB1PR00MB0001.namprd00.prod.outlook.example (2001:db8::12) by CD2PR00MB0002.namprd00.prod.outlook.example with HTTPS; Thu, 26 Nov 2026 09:04:58 +0000
ARC-Seal: i=1; a=rsa-sha256; s=arcselector0000; d=microsoft.example; cv=none; b=Q2xh3nVbYkR8fNw0pL6tGm9sZcJ4uEaHd1oKqX7yWiTrBvFgAeMs5Ip2Cn
Authentication-Results: dkim=none (message not signed) header.d=none;dmarc=none action=none header.from=example.com;
Content-Type: text/plain; charset="us-ascii"
Message-ID: &lt;agenda-thursday-0426@example.com&gt;
Subject: Agenda for Thursday</pre>
</body></html>`),
  ),
);

for (const [name, text] of Object.entries(fixtures)) fs.writeFileSync(path.join(out, `${name}.eml`), text);
console.log(`wrote ${Object.keys(fixtures).length} fixtures to ${path.relative(process.cwd(), out)}`);
