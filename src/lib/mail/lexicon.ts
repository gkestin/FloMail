/**
 * The words and markers that zone an email (docs/RENDERING.md §5): quote attributions in the
 * languages mail actually arrives in, forward separators, mail-app signatures, sign-offs, legal
 * disclaimers, list/marketing footers. Pure data + tiny predicates; shared by the HTML and the
 * plain-text zoners so both decide the same way.
 */

/**
 * English "On <when>, <who> wrote:" (Gmail, Apple Mail, Outlook mobile, Thunderbird). Judged by
 * onAttribution: prose starts with "On …" too ("On Tuesday the board said", "On the call the client said:").
 */
const ON_WROTE_RE = /^on\b(.{4,300})\b(wrote|writes|said)\s*(:?)\s*$/i;
/** A date or a time: a digit, an English weekday or month name, or an abbreviated one ("Tue,", "Nov."). */
const DATE_TOKEN_RE = /\d|\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|june|july|august|september|october|november|december|(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)[.,])/i;
const ADDRESS_RE = /[\w.+-]@[\w-]+\.\w/;

/** "On <date> … wrote" — and "said" only as "On <date>, Name <address> said:" (a few mail apps write that). */
function onAttribution(middle: string, verb: string, colon: string): boolean {
  if (!DATE_TOKEN_RE.test(middle)) return false;
  return verb.toLowerCase() !== 'said' || (colon === ':' && ADDRESS_RE.test(middle));
}

/** Translations and other orders of "On … wrote:" ("Le … a écrit :", "Am … schrieb …:", "X wrote on …:"). Tested on one line of text. */
export const ATTRIBUTION_RES: RegExp[] = [
  /^.{0,200}\b(wrote|writes) on .{4,120}:\s*$/i,
  /^(le|el|il|em|op|am|den|dne|w dniu|on|в|у)\b.{4,300}\b(a écrit|escribió|ha scritto|escreveu|schreef|schrieb|skrev|napsal|napisał|написал\(а\)|написал|написала|kirjoitti|írta|yazdı|scrise)\s*:?\s*$/i,
  /^.{4,200}\s(a écrit|escribió|ha scritto|escreveu|schreef|schrieb|skrev)\s*:\s*$/i,
  /^(am|le|el|il|em|op|den)\b.{4,120}\b(schrieb|a écrit|escribió|ha scritto|escreveu|schreef|skrev)\b.{1,160}:\s*$/i,
  /^.{2,200}(於|在).{2,100}(寫道|写道)[:：]?\s*$/,
  /^.{2,200}(님이 작성|wrote)[:：]?\s*$/,
  /^\d{4}年\d{1,2}月\d{1,2}日.{0,80}(書きました|wrote)[:：]?\s*$/,
];

/** "On Tue, Nov 3, 2026 at 9:00 AM Dana <d@x> wrote:" and its translations: the line that introduces quoted history. */
export function isAttribution(line: string): boolean {
  const t = line.trim();
  if (t.length < 8 || t.length > 400) return false;
  // an English "On … wrote / said" line is judged by its own rule only (the looser patterns below would take prose)
  const on = ON_WROTE_RE.exec(t);
  if (on) return onAttribution(on[1], on[2], on[3]);
  return ATTRIBUTION_RES.some((re) => re.test(t));
}

/** Lines that begin a forwarded message. */
export const FORWARD_RES: RegExp[] = [
  /^-{2,}\s*(forwarded message|weitergeleitete nachricht|message transféré|mensaje reenviado|messaggio inoltrato|mensagem encaminhada|doorgestuurd bericht|vidarebefordrat meddelande|转发的邮件|轉寄的郵件)\s*-{2,}$/i,
  /^begin forwarded message:?$/i,
  /^anfang der weitergeleiteten nachricht:?$/i,
  /^début du message réexpédié\s*:?$/i,
  /^-{2,}\s*original message\s*-{2,}$/i,
  /^-{2,}\s*(ursprüngliche nachricht|message d'origine|mensaje original|messaggio originale)\s*-{2,}$/i,
];

export function isForwardLine(line: string): boolean {
  const t = line.trim();
  return FORWARD_RES.some((re) => re.test(t));
}

/** "-----Original Message-----" is a reply history (Outlook), not a forward. */
export function isOriginalMessageLine(line: string): boolean {
  return /^-{2,}\s*(original message|ursprüngliche nachricht|message d'origine|mensaje original|messaggio originale)\s*-{2,}$/i.test(line.trim());
}

/**
 * The names of a quoted / forwarded message's header lines ("From:", "Gesendet:", "Objet:" …), by field —
 * the one list every header test uses (lower case; match with the `i` flag). HEADER_KEY_ALT has each as a
 * regex alternation ("from|von|de|…").
 */
export const HEADER_KEYS = {
  from: ['from', 'von', 'de', 'da', 'van', 'från', 'od', 'от'],
  sent: ['sent', 'date', 'gesendet', 'envoyé', 'enviado', 'inviato', 'datum', 'fecha', 'data', 'verzonden'],
  to: ['to', 'an', 'à', 'para', 'a', 'aan', 'till', 'do'],
  cc: ['cc', 'bcc'],
  subject: ['subject', 'betreff', 'objet', 'asunto', 'oggetto', 'assunto', 'onderwerp', 'ämne'],
  replyTo: ['reply-to'],
} as const satisfies Record<string, readonly string[]>;

export type HeaderField = keyof typeof HEADER_KEYS;

export const HEADER_KEY_ALT: Record<HeaderField | 'all', string> = {
  from: HEADER_KEYS.from.join('|'),
  sent: HEADER_KEYS.sent.join('|'),
  to: HEADER_KEYS.to.join('|'),
  cc: HEADER_KEYS.cc.join('|'),
  subject: HEADER_KEYS.subject.join('|'),
  replyTo: HEADER_KEYS.replyTo.join('|'),
  all: Object.values(HEADER_KEYS).flat().join('|'),
};

/** The field a header name ("Gesendet", "objet") is for, or null. */
export function headerField(name: string): HeaderField | null {
  const key = name.trim().toLowerCase();
  for (const field of Object.keys(HEADER_KEYS) as HeaderField[]) if ((HEADER_KEYS[field] as readonly string[]).includes(key)) return field;
  return null;
}

/** Header lines of a forwarded / quoted message block. */
export const HEADER_LINE_RE = new RegExp(`^\\s*\\*?(${HEADER_KEY_ALT.all})\\s*:\\*?\\s*(.*)$`, 'i');

/** A "From:" line (any language). */
export const FROM_LINE_RE = new RegExp(`^\\s*\\*?(${HEADER_KEY_ALT.from})\\s*:`, 'i');
/** A "Sent:" / "Date:" line (any language). */
export const SENT_LINE_RE = new RegExp(`^\\s*\\*?(${HEADER_KEY_ALT.sent})\\s*:`, 'i');
const SENT_INLINE_RE = new RegExp(`\\b(${HEADER_KEY_ALT.sent})\\s*:`, 'i');

/** A "From:" line with a "Sent:/Date:" line within the next three (Outlook / Apple header clusters). */
export function isHeaderCluster(lines: string[], i: number): boolean {
  if (!FROM_LINE_RE.test(lines[i] || '')) return false;
  for (let k = i + 1; k <= i + 4 && k < lines.length; k++) if (SENT_LINE_RE.test(lines[k] || '')) return true;
  // Inline cluster: "From: X Sent: Y To: Z" on one line.
  return SENT_INLINE_RE.test(lines[i] || '');
}

/** Outlook's plain separator line before a header cluster. */
export const UNDERSCORE_SEPARATOR_RE = /^_{20,}$/;

/** Mail-app signatures ("Sent from my iPhone"). */
export const MUA_RES: RegExp[] = [
  /^sent from my (iphone|ipad|ipod|mobile|android|samsung|galaxy|blackberry|pixel|phone|smartphone|htc|huawei|xiaomi|oneplus|motorola|lg|sony|nokia|windows phone|mac|apple watch)\b.*$/i,
  /^sent from (yahoo mail|aol mail|mail for windows|outlook|gmail|proton mail|protonmail|my verizon|my t-mobile|samsung mobile|the all-new aol app|zoho mail|spark|superhuman|edison mail|airmail|blue mail|bluemail|newton|fastmail)\b.*$/i,
  /^sent (via|with|using) (superhuman|spark|front|hey|proton mail|protonmail|newton|mixmax|boomerang|edison|airmail|shortwave|canary|mimestream|missive)\b.*$/i,
  /^get (outlook|the outlook app|yahoo mail|aol)\b.*(for|on) (ios|android|iphone|mobile)\b.*$/i,
  /^(von meinem|envoyé de mon|enviado desde mi|inviato da|verzonden vanaf mijn|enviado do meu|skickat från min|wysłane z mojego) .{2,40}(gesendet)?$/i,
  /^sent from (my )?(phone|mobile device|tablet)\.?$/i,
  /^(typed|written|dictated) on (my )?(iphone|phone|mobile)\b.*$/i,
  /^please excuse (any )?(typos|brevity)\b.*$/i,
  /^sent with \[?proton mail\]? secure email\.?$/i,
];

export function isMuaLine(line: string): boolean {
  const t = line.trim();
  if (t.length > 120) return false;
  return MUA_RES.some((re) => re.test(t));
}

/** Sign-offs that end the author's text ("Thanks,", "Best regards,"). */
const SIGNOFF_RE =
  /^(thanks( so much| again| a lot| very much| in advance)?|thank you( so much| again| very much)?|many thanks|thx|ty|best( regards| wishes)?|all the best|warm(est)? (regards|wishes)|kind(est)? regards|regards|cheers|sincerely( yours)?|yours( truly| sincerely)?|respectfully|take care|talk soon|see you( soon| then)?|love|xo+|hugs|with (gratitude|thanks|appreciation)|gratefully|appreciatively|cordially|v\/r|very respectfully|bests?|ciao|merci|danke|saludos|un saludo|atentamente|cordialement|bien à vous|bises|grazie|mit freundlichen grüßen|viele grüße|lg|mfg|groeten|met vriendelijke groet|hälsningar|pozdrawiam|abraços|obrigad[oa])\s*[,.!—–-]*\s*$/i;

export function isSignoff(line: string): boolean {
  const t = line.trim();
  return t.length <= 40 && SIGNOFF_RE.test(t);
}

/** Contact-ish content typical of signatures (Carvalho & Cohen / talon features). */
export function signatureScore(line: string): number {
  const t = line.trim().slice(0, 1000);
  if (!t) return 0;
  let s = 0;
  if (/(\+?\d[\d\s().-]{7,}\d)/.test(t)) s += 2; // phone
  if (/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/.test(t)) s += 2; // email
  if (/\b(https?:\/\/|www\.)\S+|\b[\w-]+\.(com|org|net|edu|io|co|ai|gov)(\/\S*)?\b/i.test(t)) s += 1; // url
  if (/\b(tel|phone|mobile|cell|fax|office|direct|main|t|m|p|f|e|w)\s*[:.|]/i.test(t)) s += 2;
  if (/\b(ceo|cto|cfo|coo|vp|svp|evp|director|manager|president|founder|co-founder|partner|professor|prof\.|lecturer|dean|chair|associate|assistant|head of|lead|engineer|consultant|analyst|coordinator|specialist|officer|counsel|attorney|esq\.?|ph\.?d\.?|m\.?d\.?|mba|department|dept\.?|university|college|school|institute|inc\.?|llc|ltd\.?|gmbh|corp\.?|company|group|foundation|laboratory|lab|center|centre)\b/i.test(t)) s += 1;
  if (/\b\d{1,5}\s+\w+(\s\w+){0,6}\s(street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|lane|ln\.?|drive|dr\.?|plaza|suite|ste\.?|floor|fl\.?)\b/i.test(t)) s += 2; // address
  if (/\b[A-Z]{2}\s\d{5}(-\d{4})?\b/.test(t)) s += 1; // US zip
  if (/^[|•·\-–—\s]*$/.test(t)) s += 1; // ornaments
  if (/\s[|•·]\s/.test(t)) s += 1;
  if (/^(he\/him|she\/her|they\/them)/i.test(t) || /\((he|she|they)\/(him|her|them)\)/i.test(t)) s += 2;
  return s;
}

/** Legal / confidentiality boilerplate. */
const DISCLAIMER_RES: RegExp[] = [
  /\b(this|the) (e-?mail|message|communication|transmission)( and any (attachments?|files?)( transmitted with it)?)?( is| are| may (be|contain))? .{0,80}\b(confidential|privileged|proprietary)/i,
  /\bintended (solely |only )?for the (use of the )?(individual|person|addressee|named|intended)/i,
  /\bif you (are not|have received this|received this) .{0,60}(intended recipient|in error|by mistake)/i,
  /\b(unauthori[sz]ed|any) (review|use|disclosure|dissemination|distribution|copying)\b.{0,60}\b(prohibited|strictly)/i,
  /\bplease (notify|contact) the sender .{0,40}(immediately|and (delete|destroy))/i,
  /\bplease consider the environment before printing/i,
  /\b(caution|warning|external)\s*[:!-]\s*this (e-?mail|message) (originated|came|was sent) from outside/i,
  /\bdo not click links or open attachments unless you recognize the sender/i,
  /\bthis (e-?mail|message) (has been|was) scanned (for viruses|by)/i,
  /\bnot (intended|to be construed) as (an offer|investment advice|legal advice|a solicitation)/i,
  /\bstatements? in this (e-?mail|message) .{0,40}(forward-looking|not necessarily)/i,
];

export function isDisclaimer(text: string): boolean {
  const t = text.trim();
  if (t.length < 40) return false;
  let hits = 0;
  for (const re of DISCLAIMER_RES) if (re.test(t)) hits++;
  return hits >= 2 || (hits >= 1 && t.length < 600 && /confidential|privileged|intended recipient|originated from outside|before printing/i.test(t));
}

/** External-sender / security banners at the top of corporate mail. */
export function isBanner(text: string): boolean {
  const t = text.trim();
  if (t.length > 400) return false;
  return /^(\[?external\]?|caution|warning|external email|external sender|notice)\b.{0,20}[:!-]?.{0,300}(outside|external|not from|unless you recognize|phishing|use caution)/i.test(t) || /^you don'?t often get email from .{3,80}learn why this is important/i.test(t);
}

/** Marketing / transactional footers. Each hit is evidence; a footer block usually has 1–3. */
const FOOTER_RES: RegExp[] = [
  /\bunsubscribe\b|\bopt[- ]?out\b|\bmanage (your )?(email )?(preferences|subscriptions?|notifications?|settings)\b|\bupdate (your )?(email )?preferences\b|\bemail preferences\b|\bsubscription (preferences|settings)\b|\bnotification settings\b/i,
  /\byou('re| are) receiving this( e-?mail| message)?\b|\byou('re| are) receiving [\w\s-]{0,40}(e-?mails?|notifications?|messages?|updates)\b|\bthis (e-?mail|message) was (intended|meant) for\b|\byou('ve| have)? ?(received|got) this( [\w-]+){0,3} (e-?mail|message|announcement|notice|notification)\b|\bmandatory service announcement\b|\bthis is a (service|transactional|account|system|an automated|automated|automatic|auto-generated|system-generated)(-related)? (e-?mail|message|announcement|notification)\b|\b(change|update|manage) how you receive (these|our|this|marketing) (e-?mails?|messages?|newsletters?)\b|\bwill (occasionally |periodically )?send you (service|account)[- ]related\b|\bthis (e-?mail|message) was sent (to|by)\b|\bsent to [\w.+-]+@[\w.-]+\b|\bbecause you (signed up|subscribed|are (a |an )?(member|subscriber|customer|user)|opted in|registered)\b/i,
  /©|\(c\)\s*\d{4}|\bcopyright\b|\ball rights reserved\b/i,
  /\bprivacy (policy|notice|statement)\b|\bterms (of (service|use)|and conditions)\b|\bcookie policy\b/i,
  /\bview (this|it|the)? ?(e-?mail|message|newsletter)? ?(in|on) (your|a|the)? ?(web )?browser\b|\bview (it )?online\b|\bview as (a )?web ?page\b|\bhaving trouble (viewing|reading)\b|\bcan'?t see (this|the images)\b/i,
  /\bdo not reply\b|\bdon'?t reply\b|\bnot monitored\b|\bno-?reply\b|\bplease do not respond\b/i,
  /\bforward (this|to a friend)\b|\badd us to your address book\b|\bwhitelist\b|\bsafe sender/i,
  /\b\d{1,6}\s+[\w.]+(\s[\w.]+){0,4},?\s+(street|st|avenue|ave|road|rd|boulevard|blvd|way|lane|ln|drive|dr|plaza|place|pl|suite|ste|floor|fl|parkway|pkwy|court|ct|square|sq)\b\.?(,|\s)/i,
  /\bpo box \d+\b|\bp\.o\. box\b/i,
  /\bto (stop|view this discussion|unsubscribe from this group)\b|\byou received this message because you are subscribed\b/i,
  // list software footers (Mailman: "X mailing list -- x@lists… / To unsubscribe send an email to x-leave@…")
  /\bmailing list\s*(--|-|:)\s*[\w.+-]{1,64}@|\bto unsubscribe,? send an? e-?mail to\b|\b[\w.+]{1,64}-(leave|unsubscribe|request)@[\w-]{1,63}\./i,
  /\breply to this email directly\b|\bview it on (github|gitlab)\b|\byou are receiving this because\b/i,
  /\bmember fdic\b|\bequal housing\b|\bnmls\b/i,
  /^\s*(powered by|sent (with|via|using)|email marketing (powered )?by)\b.{0,40}$/i,
  /\b(registered )?trademarks? of\b|\bor its affiliates\b|\bsubject to (sales tax|change|availability)\b|\brestrictions apply\b|\bvoid where prohibited\b|\bsee (full )?(terms|details)\b|\boffer (is )?valid\b|\bdon'?t want to receive\b|\bif you (no longer )?wish to (stop )?receiv/i,
];

export function footerScore(text0: string): number {
  // footers are short; a long paragraph is judged by its head and tail
  const text = text0.length > 4000 ? `${text0.slice(0, 2000)}\n${text0.slice(-2000)}` : text0;
  let n = 0;
  for (const re of FOOTER_RES) if (re.test(text)) n++;
  return n;
}

export function isViewOnline(text: string): boolean {
  const t = text.trim();
  return t.length < 200 && /\bview (this|it|the)? ?(e-?mail|message|newsletter)? ?(in|on) (your|a|the)? ?(web )?browser\b|\bview (it |this )?online\b|\bview as (a )?web ?page\b|\bhaving trouble (viewing|reading)\b|\bweb version\b|\bopen in browser\b|\b(forwarded|was) this( e-?mail| newsletter)?( forwarded)?( to you)?\?.{0,40}subscribe\b|\b(read|open|view) (it )?in (the )?app\b|\bview in (your )?browser\b/i.test(t);
}

const SOCIAL_HOST_RE = /(^|\.)(facebook|fb|instagram|twitter|x|linkedin|youtube|youtu|tiktok|pinterest|threads|snapchat|whatsapp|discord|reddit|tumblr|vimeo|medium|bsky|mastodon|telegram|spotify|soundcloud|twitch|github)\.(com|net|me|app|social|be|gg|org)$/i;
const SOCIAL_WORD_RE = /^(facebook|instagram|twitter|x|linkedin|youtube|tiktok|pinterest|threads|snapchat|whatsapp|discord|reddit|tumblr|vimeo|medium|bluesky|mastodon|telegram|spotify|github|twitch|x \(formerly twitter\)|twitter \/ x|follow us( on \w+)?|like us on facebook|social|icon|fb|ig|yt|li|tw)$/i;

export function isSocialHost(host: string): boolean {
  return SOCIAL_HOST_RE.test(host.toLowerCase());
}

export function isSocialWord(alt: string): boolean {
  return SOCIAL_WORD_RE.test(alt.trim());
}

/** Image alt text that says nothing ("image", "logo", a file name, a size). */
export function isMeaninglessAlt(alt: string): boolean {
  const t = alt.trim().slice(0, 300);
  if (t.length < 3) return true;
  if (/^(image|img|photo|picture|pic|graphic|banner|logo|icon|spacer|pixel|divider|line|separator|bullet|arrow|button|header|footer|hero|placeholder|blank|shim|transparent|tracking|view|click here|undefined|null|\*|-|—)(\s*\d+)?$/i.test(t)) return true;
  if (/\.(png|jpe?g|gif|webp|svg|bmp|tiff?)$/i.test(t)) return true;
  // file_name_like — linear: no '_' inside the repeated class (\w contains '_', which made this exponential)
  if (t.length <= 200 && /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+){2,}$/.test(t)) return true;
  // kebab-case asset names ("doordash-food-and-retail-image", "spring-sale-hero"), "hero_img", "IMG_1234"
  if (t.length <= 200 && /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/.test(t)) return true;
  if (/[-_ ](image|img|banner|hero|graphic|header|footer|icon|logo)\d*$/i.test(t) && !/\s/.test(t.replace(/[-_ ](image|img|banner|hero|graphic|header|footer|icon|logo)\d*$/i, ''))) return true;
  if (/^(img|dsc|pxl|photo|screenshot)[-_ ]?\d+/i.test(t)) return true;
  // avatars and badges ("Dana Ruiz's Profile Picture", "profile photo", "badge", "sale")
  if (t.length <= 80 && /(['’]s )?(profile (picture|photo|image)|avatar|headshot)$|^(header )?profile (photo|picture)$|^(badge|sale|new|hot|star|stars|rating)$/i.test(t)) return true;
  // layout descriptions ("Header for shipment tracker", "Footer background", "Spacer image")
  if (t.length <= 50 && /^(header|footer|banner|spacer|divider|separator|background|bg|border|shadow|corner)\b( (image|img|graphic|for|of|line|top|bottom|left|right)\b.*)?$/i.test(t)) return true;
  if (/^\d+\s*x\s*\d+$/i.test(t)) return true;
  if (/^(https?:|www\.)/i.test(t)) return true;
  return false;
}

/** Known open-tracking hosts / paths (seeded from public tracker lists; HEY / Proton model). */
const TRACKER_HOST_RE =
  /(^|\.)(open\.[\w-]+\.\w+|opens?\.[\w.-]+|pixel\.[\w.-]+|track(ing)?\.[\w.-]+|t\.[\w-]+\.(com|net|io)|list-manage\.com|mailchimp\.com|mcusercontent\.com\/open|sendgrid\.net|ct\.sendgrid\.net|mandrillapp\.com|mailgun\.org|mailgun\.net|sparkpostmail\.com|hubspotemail\.net|hubspotlinks\.com|hs-analytics\.net|exacttarget\.com|exct\.net|rs6\.net|mktomail\.com|mkto-\w+\.com|pardot\.com|salesforceiq\.com|yesware\.com|mixmax\.com|streak\.com|mailtrack\.io|getnotify\.com|superhuman\.com|bananatag\.com|sidekick\.hubspot|cirrusinsight\.com|boomeranggmail\.com|gmass\.co|mailsuite\.com|readnotify\.com|emltrk\.com|litmus\.com|emailonacid\.com|returnpath\.net|movable-ink-\w+\.com|movableink\.com|liveclicker\.net|nativeforms\.com|klclick\d?\.com|klaviyo\.com\/open|customer\.io|e\.customeriomail\.com|track\.customer\.io|intercom-mail\.com|convertkit-mail\d?\.com|substackcdn\.com\/open|email\.mg\.substack\.com|beehiiv\.com\/open|ablink\.\w+\.\w+|awstrack\.me|amazonses\.com)$/i;
const TRACKER_PATH_RE = /\/(open|opens|o|track|tracking|pixel|beacon|wf\/open|e\/o|ss\/o|imp|impression|trk|tr)(\.gif|\.png|\.jpg|\.php|\.aspx)?(\/|\?|$)|[?&](open|track|pixel|beacon)=|\/open\.aspx|\/t\.gif|\/p\.gif|\/1x1\.(gif|png)|\/spacer\.gif/i;

export function isTrackerUrl(url: string): boolean {
  if (url.length > 4000) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.hostname.length > 253) return false; // not a real host name
  if (TRACKER_HOST_RE.test(u.hostname) && TRACKER_PATH_RE.test(u.pathname + u.search)) return true;
  if (/^(open|opens|pixel|track|tracking|trk|beacon)\./i.test(u.hostname)) return true;
  return /\/(wf\/open|e\/o\/|ss\/o\/|open\.aspx|track\/open|o\/[A-Za-z0-9_-]{6,}\.gif)/i.test(u.pathname);
}

/** Raw RFC 822 header lines (bounces paste the original message's headers). */
const RAW_HEADER_RE = /^(received|dkim-signature|arc-[a-z-]+|authentication-results(-original)?|x-[a-z0-9-]+|message-id|return-path|mime-version|content-type|content-transfer-encoding|resent-[a-z]+|references|in-reply-to|thread-(index|topic)|delivered-to|list-[a-z]+|feedback-id|received-spf|x-ms-[a-z-]+)\s*:/i;

export function isRawHeaders(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const hits = lines.filter((l) => RAW_HEADER_RE.test(l)).length;
  if (hits >= 2 && hits >= lines.length * 0.3) return true;
  return /\b(received: from|dkim-signature:|authentication-results:|arc-seal:)/i.test(text) && text.length > 120;
}

/** Meeting dial-in / conferencing / calendar-notification boilerplate (never spoken; the card has the facts). */
const JOIN_RE = /^(join (zoom|teams|the|microsoft teams|google meet|by (phone|telephone|sip))|join with google meet|meeting id|passcode|password|one tap mobile|dial(-| )in|find your local number|international numbers|join by sip|or call|phone conference id|webex|meeting number|access code|tap to join|more phone numbers|reply for [\w.+-]+@|sent by google calendar|invitation from google calendar|view all guest info|forwarding this invitation|learn more about|you are receiving this (email|message) because you are an attendee|to stop receiving future updates|microsoft teams meeting|need help\?|meeting options|\+\d[\d\s-]{7,}\d|\d{1,4}[\s-]\d[\d\s-]{5,}\d|\d[\d\s-]{7,}\d,,)/i; // dial-in lines: "+1 646…", "646 876 9923", "…,,812#" — not a bare 12-digit receipt number

export function isJoinBoilerplate(text: string): boolean {
  const t = text.trim();
  if (t.length > 600) return false;
  return JOIN_RE.test(t) || /^https?:\/\/\S*(zoom\.us|meet\.google|teams\.microsoft|webex)\S*(\s+view map)?$/i.test(t);
}
