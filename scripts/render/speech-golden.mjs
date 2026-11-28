/**
 * Golden cases for what the voice says (docs/RENDERING.md §6.4): `toSpeech` → `normalizeForSpeech` in
 * src/lib/voice/text.ts, which voices every spoken segment — email read plans AND the agent's own replies —
 * plus the sentence splitter's abbreviations. Display text is never changed; only speech is.
 *
 *   node scripts/render/speech-golden.mjs [filter]
 *
 * Exits non-zero on any failure and prints a compact want/got diff.
 */
import { createJiti } from 'jiti';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const jiti = createJiti(import.meta.url, { alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') } });
const { toSpeech, splitSentences } = await jiti.import(path.join(root, 'src/lib/voice/text.ts'));
const only = process.argv[2];

/** [input, expected speech, group] */
const CASES = [
  // ── day and month abbreviations: only capitalised, only before a date ──
  ['He sat, then stood up.', 'He sat, then stood up.', 'dates'],
  ['We lay in the sun, reading.', 'We lay in the sun, reading.', 'dates'],
  ['The guests wed, and then left.', 'The guests wed, and then left.', 'dates'],
  ['Sat, then he stood.', 'Sat, then he stood.', 'dates'],
  ['Meet me Sun, Dec 7 at 3pm.', 'Meet me Sunday, December 7 at 3 PM.', 'dates'],
  ['Tue, 3 Nov works', 'Tuesday, 3 November works', 'dates'],
  ['Mon 12/1 is fine', 'Monday 12/1 is fine', 'dates'],
  ['Mon, Nov 23 works.', 'Monday, November 23 works.', 'dates'],
  ['Thurs, Nov 6', 'Thursday, November 6', 'dates'],
  ['Open Mon-Fri 9am-5pm.', 'Open Monday to Friday 9 AM-5 PM.', 'dates'],
  ['Sat 10am-2pm', 'Saturday 10 AM-2 PM', 'dates'],
  ['We met on mar 3', 'We met on mar 3', 'dates'],
  ['You may 5 times', 'You may 5 times', 'dates'],
  ['Released in Aug 2025.', 'Released in August 2025.', 'dates'],
  ['Mar 3 at 9 a.m.', 'March 3 at 9 AM.', 'dates'],
  ['Due 3 Nov.', 'Due 3 November.', 'dates'],
  ['The Sun-Times reported', 'The Sun-Times reported', 'dates'],
  ['AIRING WED NOV 25 at 9/8c on PBS', 'Airing Wednesday November 25 at 9/8c on PBS', 'dates'],
  ['Offer ends 3/14/27.', 'Offer ends March 14, 2027.', 'dates'],
  ['On 03/04/2027, we met', 'On March 4, 2027, we met', 'dates'],
  ['Mix 3/4 cup', 'Mix 3/4 cup', 'dates'],
  ['Open 24/7/365', 'Open 24/7/365', 'dates'],
  ['Due 2/30/2027', 'Due 2/30/2027', 'dates'],
  ['Sent December 02', 'Sent December 2', 'dates'],
  ['Dec 02 works', 'December 2 works', 'dates'],
  ['On 02 December we met', 'On 2 December we met', 'dates'],

  // ── identifiers: codes in full and grouped; "ending in" only for long tracking-like numbers ──
  ['Your confirmation code is ABC1234567.', 'Your confirmation code is A B C, 1 2 3, 4 5 6 7.', 'ids'],
  ['Booking reference: K9X2Q7LM4P', 'Booking reference: K 9 X, 2 Q 7, L M 4 P', 'ids'],
  ['Your booking reference is QX7HD29KLM.', 'Your booking reference is Q X 7, H D 2, 9 K L M.', 'ids'],
  ['Your PNR is QXKJPL.', 'Your PNR is Q X K J P L.', 'ids'],
  ['record locator: XKJ7PL', 'record locator: X K J, 7 P L', 'ids'],
  ['Use code SAVEBIG2026 at checkout.', 'Use code S A V E B I G, 2 0 2 6 at checkout.', 'ids'],
  ['USE CODE BLACKFRIDAY40 AT CHECKOUT.', 'Use code B L A C K, F R I D A Y, 4 0 at checkout.', 'ids'],
  ['The code for this trip is QX7HD29KLM.', 'The code for this trip is Q X 7, H D 2, 9 K L M.', 'ids'],
  ['Use code WELCOME at checkout', 'Use code WELCOME at checkout', 'ids'],
  ['Order #A1B2C3D4E5 shipped', 'Order number A 1 B, 2 C 3, D 4 E 5 shipped', 'ids'],
  ['Order #A1B2C3D4E5F6 shipped', 'Order number A 1 B 2, C 3 D 4, E 5 F 6 shipped', 'ids'],
  ['Order Number: 220493905', 'Order Number: 2 2 0, 4 9 3, 9 0 5', 'ids'],
  ['Order 113-5851909-3508264', 'Order ending in 8 2 6 4', 'ids'],
  ['Order number: #62813459-9537785', 'Order number: ending in 7 7 8 5', 'ids'],
  ['Ticket #4521 updated', 'Ticket number 4 5 2 1 updated', 'ids'],
  ['Order #123 shipped', 'Order #123 shipped', 'ids'],
  ['Confirmation #: ABC123', 'Confirmation number: A B C, 1 2 3', 'ids'],
  ['Ref. 12345 attached', 'Ref. 1 2 3 4 5 attached', 'ids'],
  ['Invoice INV-2025-000123 attached', 'Invoice ending in 0 1 2 3 attached', 'ids'],
  ['Invoice INV-20251 attached', 'Invoice I N V, 2 0, 2 5 1 attached', 'ids'],
  ['Tracking 1Z999AA10123456784 (UPS).', 'Tracking ending in 6 7 8 4 (UPS).', 'ids'],
  ['Tracking #1Z999AA10123456784', 'Tracking number ending in 6 7 8 4', 'ids'],
  ['Account number 123456789012', 'Account number ending in 9 0 1 2', 'ids'],
  ['ID 3F2504E04F8911D39A0C0305E82C3301 logged', 'ID ending in 3 3 0 1 logged', 'ids'],
  ['Booking reference: PENDING', 'Booking reference: PENDING', 'ids'],
  ['Order no longer valid', 'Order no longer valid', 'ids'],
  ['Your order is 1500 dollars', 'Your order is 1500 dollars', 'ids'],
  ['Your code is ready', 'Your code is ready', 'ids'],
  // never mangle words and model numbers
  ['The COVID-19-RELATED closures', 'The COVID-19-RELATED closures', 'ids'],
  ['Use model XPS-15-9530 laptop', 'Use model XPS-15-9530 laptop', 'ids'],
  ['Using D-PBTTT-14 as Hole Transport Layer', 'Using D-PBTTT-14 as Hole Transport Layer', 'ids'],
  ['Wi-Fi 6E router', 'Wi-Fi 6E router', 'ids'],
  ['B2B MP3 4K H1N1 COVID-19 iPhone15', 'B2B MP3 4K H1N1 COVID-19 iPhone15', 'ids'],
  ['PM2.5 levels are high', 'PM2.5 levels are high', 'ids'],

  // ── one-time codes, PINs, phone numbers, plain quantities ──
  ['Your code is 482917.', 'Your code is 4 8 2 9 1 7.', 'codes'],
  ['Code: 482917.', 'Code: 4 8 2 9 1 7.', 'codes'],
  ['My PIN (482917) expires', 'My PIN (4 8 2 9 1 7) expires', 'codes'],
  ['Your PIN is 1234.', 'Your PIN is 1 2 3 4.', 'codes'],
  ['Your code is 482 917', 'Your code is 4 8 2, 9 1 7', 'codes'],
  ['G-482917 is your Google verification code.', 'G, 4 8 2, 9 1 7 is your Google verification code.', 'codes'],
  ['Enter 482917 to sign in', 'Enter 4 8 2 9 1 7 to sign in', 'codes'],
  ['Here it is: 482917', 'Here it is: 4 8 2 9 1 7', 'codes'],
  ['482917', '4 8 2 9 1 7', 'codes'],
  ['We expect 1500000 visitors', 'We expect 1500000 visitors', 'codes'],
  ['He scored 1500000 points', 'He scored 1500000 points', 'codes'],
  ['Call 5551234 now', 'Call 5 5 5, 1 2 3 4 now', 'codes'],
  ['Call me at 617-555-1234.', 'Call me at 617-555-1234.', 'codes'],
  ['ZIP 02138', 'ZIP 02138', 'codes'],
  ['ZIP code 021381234', 'ZIP code 021381234', 'codes'],
  ['Postal code 02138', 'Postal code 02138', 'codes'],
  ['the year 2026', 'the year 2026', 'codes'],
  ['12,500 people', '12,500 people', 'codes'],
  ['In 2026 we had 12,500 people', 'In 2026 we had 12,500 people', 'codes'],
  ['Version 2.5 is out', 'Version 2.5 is out', 'codes'],
  ['Python 3.12.1 released', 'Python 3.12.1 released', 'codes'],
  ['The meeting is 10:00:00 sharp', 'The meeting is 10:00:00 sharp', 'codes'],

  // ── ALL CAPS runs ──
  ['UPS DELIVERY NOTICE FOR YOU', 'UPS delivery notice for you', 'caps'],
  ['IRS TAX REFUND APPROVED', 'IRS tax refund approved', 'caps'],
  ['FBI AND CIA AGENTS', 'FBI and CIA agents', 'caps'],
  ['FBI & CIA AGENTS ARRIVE', 'FBI and CIA agents arrive', 'caps'],
  ['NEW GPU RTX-4090 IN STOCK', 'New GPU RTX-4090 in stock', 'caps'],
  ['Q3 FY2026 RESULTS ARE IN', 'Q3 FY2026 results are in', 'caps'],
  ['BACK TO SCHOOL: SAVE ON ALL OUR NEW GEAR', 'Back to school: save on all our new gear', 'caps'],
  ['GET 40% OFF WITH PAYPAL', 'Get 40% off with paypal', 'caps'],
  ['SAME LOW MONTHLY PREMIUMS', 'Same low monthly premiums', 'caps'],
  ['NBC HITS JUST RIGHT', 'NBC hits just right', 'caps'],
  ['EARLY-BIRD REGISTRATION CLOSES FRIDAY', 'Early-bird registration closes Friday', 'caps'],
  ['SALE ENDS MAY 5', 'Sale ends May 5', 'caps'],
  ['YOU MAY ALSO LIKE THESE', 'You may also like these', 'caps'],
  ['SALE ENDS NOV 30', 'Sale ends November 30', 'caps'],
  ['I AM SO HAPPY FOR YOU', 'I am so happy for you', 'caps'],
  ['MADE IN THE US FOR YOU', 'Made in the US for you', 'caps'],
  ["DON'T MISS OUT ON THIS", "Don't miss out on this", 'caps'],
  ["IBM'S NEW OFFICE OPENS", "IBM's new office opens", 'caps'],
  ['Q&A SESSION STARTS NOW', 'Q&A session starts now', 'caps'],
  ['HURRY! SALE ENDS SOON', 'Hurry! Sale ends soon', 'caps'],
  ['BIG SALE 🔥 TODAY ONLY', 'Big sale today only', 'caps'],
  ['MEET AT 3PM TODAY', 'Meet at 3 PM today', 'caps'],
  ['Hello there, BIG SALE TODAY', 'Hello there, big sale today', 'caps'],
  ['HAPPY HOLIDAYS', 'Happy holidays', 'caps'],
  ['IMPORTANT NOTICE: pay now', 'Important notice: pay now', 'caps'],
  ['The MOTT insulator. QUANTUM MATTER IN MOTT SYSTEMS', 'The MOTT insulator. Quantum matter in MOTT systems', 'caps'],
  ['The NASA and FBI teams', 'The NASA and FBI teams', 'caps'],
  ['The AI ML NLP summit', 'The AI ML NLP summit', 'caps'],
  ['Cambridge, MA, 02138, US', 'Cambridge, MA, 02138, US', 'caps'],
  ['Grades: A B C D', 'Grades: A B C D', 'caps'],
  ['AT&T and T-Mobile', 'AT&T and T-Mobile', 'caps'],
  ['YOUR CODE IS 482917', 'Your code is 4 8 2 9 1 7', 'caps'],

  // ── times ──
  ['Meet at 3pm or 12pm.', 'Meet at 3 PM or noon.', 'times'],
  ['Meet at 7 am.', 'Meet at 7 AM.', 'times'],
  ['7am-9pm', '7 AM-9 PM', 'times'],
  ['between 2-4pm', 'between 2-4 PM', 'times'],
  ['at 12:00 am', 'at midnight', 'times'],
  ['Sent 12pm', 'Sent noon', 'times'],
  ['Room 7 am I right', 'Room 7 am I right', 'times'],
  ['Meet at 10:30', 'Meet at 10:30', 'times'],

  // ── money ──
  ['It costs $4,250.00 total', 'It costs $4,250 total', 'money'],
  ['It costs $19.99', 'It costs $19.99', 'money'],
  ['Raised $1,000,000 and $2.5M.', 'Raised 1 million dollars and 2.5 million dollars.', 'money'],
  ['Raise $1.2M by Friday', 'Raise 1.2 million dollars by Friday', 'money'],
  ['Pay $5 more', 'Pay $5 more', 'money'],
  ['Total $83.00 today.', 'Total $83 today.', 'money'],

  // ── links, addresses, IPs ──
  ['verify your account at https://accounts.mybank.example/verify?x=1 within 24 hours', 'verify your account at a link to mybank.example within 24 hours', 'links'],
  ['**Klarna**: see https://klarna.example/offer for details.', 'Klarna: see a link to klarna.example for details.', 'links'],
  ['See https://bit.ly/abc for details', 'See a link for details', 'links'],
  ['https://a.example.com https://b.example.com', "there's a link", 'links'],
  ['Read more. https://x.example.com/a', "Read more. There's a link", 'links'],
  ['Mirror: https://a.example.com, https://b.example.org', 'Mirror: two links', 'links'],
  ['Email dana@example.org please', 'Email dana at example dot org please', 'links'],
  ['greg_kestin@example.com is fine', 'greg kestin at example dot com is fine', 'links'],
  ['Reply to no-reply+8f3a9c2b1d@mail.example.com now', 'Reply to an address at example.com now', 'links'],
  ['Write to 8f3a9c2b1d4e5f60@bounce.example.com', 'Write to an address at example.com', 'links'],
  ['Sign-in from 203.0.113.7 in Ohio', 'Sign-in from an IP address in Ohio', 'links'],
  ['Your IP address: 203.0.113.7.', 'Your IP address.', 'links'],
  ['Login from 2001:db8::1 detected', 'Login from an IP address detected', 'links'],

  // ── symbols, emoji, punctuation ──
  ['w/ Dana & Sam, e.g. today', 'with Dana and Sam, for example today', 'symbols'],
  ['Score 4/5 ★★★★☆', 'Score 4/5', 'symbols'],
  ['I think so!!!', 'I think so!', 'symbols'],
  ['Reacted with 👍.', 'Reacted with thumbs up.', 'symbols'],
  ['👍', 'thumbs up', 'symbols'],
  ['Thanks again 🙏', 'Thanks again', 'symbols'],
  ['Suite 3a, Main St.', 'Suite 3a, Main St.', 'symbols'],
];

/** [input, expected sentences] — the splitter must not cut after an abbreviation before a number. */
const SPLITS = [
  ['Effective Oct. 11, 2026 the office moves. Bring your badge.', ['Effective Oct. 11, 2026 the office moves.', 'Bring your badge.']],
  ['Meet in Rm. 204 at noon. Thanks!', ['Meet in Rm. 204 at noon.', 'Thanks!']],
  ['Visit the U.S. embassy today.', ['Visit the U.S. embassy today.']],
  ['We left in Oct. Then we came back.', ['We left in Oct.', 'Then we came back.']],
  ['Dr. Smith wrote, e.g. this. Reply soon.', ['Dr. Smith wrote, e.g. this.', 'Reply soon.']],
];

let failed = 0;
let passed = 0;
for (const [input, want, group] of CASES) {
  if (only && !`${group} ${input}`.includes(only)) continue;
  const got = toSpeech(input);
  if (got === want) passed++;
  else {
    failed++;
    console.log(`✗ [${group}] ${JSON.stringify(input)}\n    want: ${JSON.stringify(want)}\n    got:  ${JSON.stringify(got)}`);
  }
}
for (const [input, want] of SPLITS) {
  if (only && !`split ${input}`.includes(only)) continue;
  const got = splitSentences(input).map((x) => x.trim());
  if (JSON.stringify(got) === JSON.stringify(want)) passed++;
  else {
    failed++;
    console.log(`✗ [split] ${JSON.stringify(input)}\n    want: ${JSON.stringify(want)}\n    got:  ${JSON.stringify(got)}`);
  }
}
console.log(`\nspeech golden: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
