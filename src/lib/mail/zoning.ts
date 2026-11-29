/**
 * Text-level zoning over blocks (docs/RENDERING.md §5.3), shared by HTML and plain-text mail:
 * banners, "view in browser", social rows, mail-app lines, the "-- " delimiter, sign-off +
 * signature (talon / Carvalho & Cohen features on the last lines), legal disclaimers and marketing
 * footers. Only blocks still in the author zones (body / forward) are re-zoned; each forwarded
 * message is zoned on its own (its signature and disclaimer are skipped too).
 */
import { footerScore, isBanner, isDisclaimer, isJoinBoilerplate, isMuaLine, isRawHeaders, isSignoff, isSocialHost, isSocialWord, isViewOnline, signatureScore } from './lexicon';
import type { MailBlock, Zone } from './types';

/** A signature's own field labels ("Office:", "Cell:", "E-mail:"), which a receipt's labels are not. */
const CONTACT_LABEL = /^(?:tel|telephone|phone|ph|office|direct|work|main|cell|cellphone|mobile|mob|fax|e-?mail|web|website|www|skype|t|m|e|w|f|p|o|c)\.?\s*:$/i;

export interface ZoningOptions {
  fromName?: string;
  /** Newsletters / receipts: footers are stronger, the first small image is a logo. */
  designed: boolean;
  /** Second pass after the style is known (only the designed-mail rules run). */
  second?: boolean;
}

const AUTHOR: ReadonlySet<Zone> = new Set<Zone>(['body', 'forward']);

function hostOf(href?: string): string {
  if (!href) return '';
  try {
    return new URL(href).hostname;
  } catch {
    return '';
  }
}

function lines(b: MailBlock): string[] {
  return b.text.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** Runs of consecutive author blocks with the same zone (body, then each forward). */
function runs(blocks: MailBlock[]): number[][] {
  const out: number[][] = [];
  let cur: number[] = [];
  let zone: Zone | null = null;
  blocks.forEach((b, i) => {
    if (!AUTHOR.has(b.zone)) {
      if (cur.length) out.push(cur);
      cur = [];
      zone = null;
      return;
    }
    if (zone !== null && b.zone !== zone) {
      out.push(cur);
      cur = [];
    }
    zone = b.zone;
    cur.push(i);
  });
  if (cur.length) out.push(cur);
  return out;
}

function nameTokens(name?: string): string[] {
  return (name || '')
    .toLowerCase()
    .replace(/[^\p{L}\s'-]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function looksLikeName(line: string, fromName?: string): boolean {
  const t = line.trim();
  if (!t || t.length > 40) return false;
  const tokens = nameTokens(fromName);
  const low = t.toLowerCase();
  if (tokens.some((k) => low.includes(k))) return true;
  // "Maya", "M.", "-Dana", "— R"
  return /^[-–—~]?\s*[\p{Lu}][\p{L}.'-]*(\s[\p{Lu}][\p{L}.'-]*){0,3}$/u.test(t) && t.split(/\s+/).length <= 4;
}

function split(blocks: MailBlock[], i: number, at: number): void {
  // Splits blocks[i] after line `at` (0-based): the rest becomes a new block right after it.
  const b = blocks[i];
  const ls = b.text.split('\n');
  const head = ls.slice(0, at + 1).join('\n').trim();
  const tail = ls.slice(at + 1).join('\n').trim();
  if (!head || !tail) return;
  blocks.splice(i, 1, { ...b, text: head, links: b.links?.filter((l) => head.includes(l.text)) }, { ...b, text: tail, links: b.links?.filter((l) => tail.includes(l.text)), strong: undefined });
}

export function zoneTextBlocks(input: MailBlock[], opts: ZoningOptions): MailBlock[] {
  const blocks = input.map((b) => ({ ...b }));
  const setZone = (i: number, z: Zone): void => {
    blocks[i].zone = z;
  };

  if (!opts.second) {
    // Mail-app lines inside paragraphs: split them out first.
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!AUTHOR.has(b.zone) || b.kind !== 'paragraph') continue;
      const ls = b.text.split('\n');
      const k = ls.findIndex((l) => isMuaLine(l));
      if (k > 0) {
        split(blocks, i, k - 1);
        continue;
      }
      if (k === 0 && ls.length > 1) split(blocks, i, 0);
    }
  }

  if (!opts.second) splitSignoffs(blocks, opts.fromName);

  for (const run of runs(blocks)) {
    const zone = blocks[run[0]].zone;
    // top of the run: banners, "view in browser"
    for (const i of run.slice(0, 4)) {
      const b = blocks[i];
      if (b.kind === 'paragraph' && isBanner(b.text)) setZone(i, 'banner');
      else if ((b.kind === 'paragraph' || b.kind === 'button') && isViewOnline(b.text)) setZone(i, 'nav');
    }
    if (opts.designed) {
      // A logo: the first image before any text, small or alt-ed as a logo.
      const firstText = run.findIndex((i) => blocks[i].kind !== 'image' && blocks[i].zone === zone && blocks[i].text.trim());
      for (const i of run.slice(0, firstText < 0 ? run.length : firstText)) {
        const b = blocks[i];
        if (b.kind === 'image' && ((b.width ?? 999) <= 320 || /logo/i.test(b.alt || '') || /logo/i.test(b.src || ''))) setZone(i, 'nav');
      }
    }
    // social rows: icons linking to social networks, or a line of network names
    const socialOnly = (b: MailBlock | undefined): boolean => b?.kind === 'paragraph' && b.text.length < 30 && isSocialWord(b.text.trim());
    for (const [k, i] of run.entries()) {
      const b = blocks[i];
      const alt = (b.alt || '').trim();
      const socialAlt = isSocialWord(alt) || (alt.length <= 48 && /^(visit|follow|find|join|like|connect with|watch)\b/i.test(alt) && alt.split(/\s+/).some((w) => isSocialWord(w)));
      if (b.kind === 'image' && (isSocialHost(hostOf(b.href)) || socialAlt) && (b.width ?? 0) <= 120) setZone(i, 'nav');
      if (b.kind === 'paragraph' && b.text.length < 120) {
        const words = b.text.split(/\s*[|•·,/]\s*|\s+/).filter(Boolean);
        if (words.length >= 2 && words.every((w) => isSocialWord(w) || /^(follow|us|on|and|&)$/i.test(w))) setZone(i, 'nav');
        // one network per cell ("Facebook" / "Twitter" / "YouTube" stacked): a run of two or more
        else if (socialOnly(b) && (socialOnly(blocks[run[k - 1]]) || socialOnly(blocks[run[k + 1]]))) setZone(i, 'nav');
      }
    }
    // "Follow Acme" / "Connect with us" right above a social row is part of it
    for (const [k, i] of run.entries()) {
      const b = blocks[i];
      const next = blocks[run[k + 1]];
      if (b.kind === 'paragraph' && b.text.length <= 40 && /^(follow|connect with|stay connected|find us|join us)\b/i.test(b.text.trim()) && next?.zone === 'nav') setZone(i, 'nav');
    }
    // bounces' raw headers; meeting join / dial-in boilerplate; an invitation's guest list
    for (const [k, i] of run.entries()) {
      const b = blocks[i];
      if ((b.kind === 'paragraph' || b.kind === 'code') && isRawHeaders(b.text)) setZone(i, 'technical');
      else if (b.kind === 'paragraph' && isJoinBoilerplate(b.text)) setZone(i, 'nav');
      else if (b.kind === 'heading' && /^(guests|attendees|who|invitees|participants)$/i.test(b.text.trim())) {
        setZone(i, 'nav');
        const next = run[k + 1];
        if (next !== undefined && blocks[next].kind === 'paragraph') setZone(next, 'nav');
      }
    }
    // UI chrome and engagement counts: "Read more", "Get tickets", "12 likes · 3 comments", "+5" — in
    // designed mail wherever they stand, in personal mail only when the line is itself a link
    for (const i of run) {
      const b = blocks[i];
      if (b.kind !== 'paragraph' || !AUTHOR.has(b.zone) || b.text.length > 60) continue;
      const t = b.text.trim();
      const isLink = !!b.links?.length && b.links.reduce((n, l) => n + l.text.length, 0) >= t.length * 0.9;
      if ((opts.second || opts.designed || isLink) && (CHROME.test(t) || COUNTS.test(t) || (isLink && ARROW_LINK.test(t)))) setZone(i, 'nav');
    }
    if (opts.second) {
      // icon rows: three or more linked images in a row with one- or two-word labels ("TICKETS · STREAM · GIFT CARDS")
      for (let k = 0; k < run.length; ) {
        let j = k;
        while (j < run.length && blocks[run[j]].kind === 'image' && !!blocks[run[j]].href && (blocks[run[j]].alt || '').trim().split(/\s+/).length <= 3) j++;
        if (j - k >= 3) for (let x = k; x < j; x++) setZone(run[x], 'nav');
        k = Math.max(j, k + 1);
      }
      // link clusters near the end ("Download the app · Sign up for · DashPass · Deliver with us · Blog")
      const from = Math.floor(run.length * 0.75);
      for (let k = from; k < run.length; ) {
        let j = k;
        const linky = (b: MailBlock): boolean => b.kind === 'paragraph' && AUTHOR.has(b.zone) && b.text.trim().split(/\s+/).length <= 4 && !!b.links?.length && b.links.reduce((n, l) => n + l.text.length, 0) >= b.text.trim().length * 0.8;
        while (j < run.length && (linky(blocks[run[j]]) || blocks[run[j]].zone === 'nav')) j++;
        if (j - k >= 3) for (let x = k; x < j; x++) if (AUTHOR.has(blocks[run[x]].zone)) setZone(run[x], 'nav');
        k = Math.max(j, k + 1);
      }
    }
    if (opts.second) {
      // Navigation links of designed mail ("MY ACCOUNT", "Read online", "Support"): a paragraph that is one short link.
      // Between the first and last sentences of the message a lone link is content ("…the following
      // shared folder:" / "Budget 2027") unless it reads like navigation.
      const prose = run.filter((i) => blocks[i].kind === 'paragraph' && AUTHOR.has(blocks[i].zone) && blocks[i].text.length > 60 && /[a-z]{2}[.!?]/i.test(blocks[i].text));
      const firstProse = prose.length ? run.indexOf(prose[0]) : -1;
      const lastProse = prose.length ? run.indexOf(prose[prose.length - 1]) : -1;
      for (const [k, i] of run.entries()) {
        const b = blocks[i];
        if (b.kind !== 'paragraph' || !b.links?.length) continue;
        const linkChars = b.links.reduce((n, l) => n + l.text.replace(/\s+/g, '').length, 0);
        const chars = b.text.replace(/\s+/g, '').length;
        const prev = blocks[run[k - 1]];
        if (prev && /:\s*$/.test(prev.text)) continue; // the object of "…the following folder:"
        // one short link ("MY ACCOUNT"), or a row of links ("Release · Allow sender · Block sender")
        // A lone link is navigation only when it reads like a control (≤ 3 words or ALL CAPS), not like a
        // headline in a digest ("Intergroup violence in bursts").
        const control = b.text.trim().split(/\s+/).length <= 3 || (/[A-Z]/.test(b.text) && b.text === b.text.toUpperCase());
        const outside = firstProse < 0 || k < firstProse || k > lastProse;
        // a bold link followed by plain text that describes it ("Hawks at Bruins" / "Saturday · 7 PM, Arena")
        // is an item's title in a listing, not navigation
        const next = blocks[run[k + 1]];
        const nextLinkChars = next?.links?.reduce((n, l) => n + l.text.replace(/\s+/g, '').length, 0) ?? 0;
        const title = !NAV_WORDS.test(b.text.trim()) && !CHROME.test(b.text.trim()) && b.strong && !!next && next.kind === 'paragraph' && AUTHOR.has(next.zone) && nextLinkChars < next.text.replace(/\s+/g, '').length * 0.5;
        const lone = !title && b.text.length <= 30 && control && b.links.length === 1 && linkChars >= chars * 0.95 && (outside || NAV_WORDS.test(b.text.trim()));
        if (lone || (b.links.length >= 2 && b.text.length <= 120 && linkChars >= chars * 0.85)) setZone(i, 'nav');
      }
      finePrint(blocks, run);
      footer(blocks, run, true);
      continue;
    }
    // mail-app lines
    for (const i of run) if (blocks[i].kind === 'paragraph' && lines(blocks[i]).every(isMuaLine)) setZone(i, 'mua');

    // "-- " delimiter: it and everything after it in this run is the signature (mailing-list footers after
    // it are footers).
    const delim = run.find((i) => {
      const ls = blocks[i].text.split('\n');
      return blocks[i].kind === 'paragraph' && (ls[0].trim() === '--' || ls[0].trim() === '-- ' || ls[0] === '—' || ls[0].trim() === '__');
    });
    if (delim !== undefined) {
      // "-- " then a signature: short contact-like lines. "-- " used as a separator before more prose (a talk
      // abstract, a bio) is not a signature: stop at the first long prose block.
      let total = 0;
      for (const i of run.filter((k) => k >= delim)) {
        if (!AUTHOR.has(blocks[i].zone)) continue;
        const b = blocks[i];
        const prose = b.text.length > 200 && /[a-z]{3}[.!?]\s+[A-Z]/.test(b.text);
        total += b.text.length;
        if (i !== delim && (prose || total > 900) && footerScore(b.text) < 2) break;
        setZone(i, footerScore(b.text) >= 2 ? 'footer' : 'signature');
      }
    }

    // sign-off + signature
    const live = run.filter((i) => AUTHOR.has(blocks[i].zone));
    signoff(blocks, live, opts.fromName);

    // disclaimers anywhere in the second half of the run, and footers at its end
    live.forEach((i, n) => {
      const b = blocks[i];
      if (!AUTHOR.has(b.zone)) return;
      if ((b.kind === 'paragraph' || b.kind === 'code') && isDisclaimer(b.text) && (n >= live.length / 2 || n === 0)) setZone(i, n === 0 && isBanner(b.text) ? 'banner' : 'disclaimer');
    });
    footer(blocks, live, opts.designed);
  }
  return blocks;
}

/** The sign-off line of a run: the last "Thanks," / "Best," in its last blocks. */
/** The tail of a run where a sign-off can sit: the last 16 blocks, at most ~1,200 characters of them. */
function tail(blocks: MailBlock[], run: number[]): number[] {
  // a list's footer after the signature (Mailman appends its own part) is not part of the window
  let end = run.length;
  while (end > 1 && footerScore(blocks[run[end - 1]].text) >= 2) end--;
  run = run.slice(0, end);
  let chars = 0;
  let k = run.length;
  while (k > 0 && run.length - k < 16) {
    const n = blocks[run[k - 1]].text.length;
    if (chars + n > 1200 && run.length - k >= 3) break;
    chars += n;
    k--;
  }
  return run.slice(k);
}

/**
 * The last sign-off line ("Best,", "Thanks!") in the tail of a run — never the message's first line
 * ("Thanks!\n\nLooks good to me." is an opening, and what follows it is the message), and only when
 * what follows looks like a signature (a name, contact lines, or nothing much), not more prose.
 */
function findSignoff(blocks: MailBlock[], run: number[]): { at: number; line: number } | null {
  let hit: { at: number; line: number } | null = null;
  const firstAuthor = run.find((i) => AUTHOR.has(blocks[i].zone) && blocks[i].text.trim());
  for (const i of tail(blocks, run)) {
    const b = blocks[i];
    if (b.kind !== 'paragraph' || !AUTHOR.has(b.zone)) continue;
    b.text.split('\n').forEach((l, k) => {
      if (!isSignoff(l)) return;
      if (i === firstAuthor && b.text.split('\n').slice(0, k).every((x) => !x.trim())) return; // the opening line
      hit = { at: i, line: k };
    });
  }
  if (!hit) return null;
  // what follows must not be prose
  const h = hit as { at: number; line: number };
  const after = [...blocks[h.at].text.split('\n').slice(h.line + 1), ...run.slice(run.indexOf(h.at) + 1).flatMap((i) => (AUTHOR.has(blocks[i].zone) ? blocks[i].text.split('\n') : []))];
  // prose right after it means the "sign-off" was mid-message ("Thanks, / The venue works for us. …");
  // a motto or office-hours note at the very end of a long signature is still signature
  const lines2 = after.map((l) => l.trim()).filter(Boolean);
  const named = looksLikeName(lines2[0] || '');
  const head = lines2.slice(named ? 1 : 0, 3);
  // a sign-off is followed by a name; "Thank You." followed straight by a sentence was the message's
  // closing line, and what follows is more of the message (a notice's "Need instructions? Click here:")
  if (!named && head.length && isProseLine(head[0])) return null;
  if (head.filter(isProseLine).length >= 2 || (head.length && isProseLine(head[0]) && lines2.length <= 2) || after.join(' ').length > 1500) return null;
  return h;
}

/**
 * A sentence someone wrote (≥ 6 words, ends like a sentence, no contact features, not "Label: value").
 * A long line that introduces what follows ("Click here for a detailed work instruction:", 8+ words) is
 * prose too — a signature's colon lines are short ("Office hours:", "Book a time with me:").
 */
function isProseLine(l: string): boolean {
  const t = l.trim();
  if (t.length < 25 || signatureScore(t) > 0) return false;
  const words = t.split(/\s+/).length;
  const ends = /[.!?]["')]?$/.test(t) ? 6 : /:$/.test(t) ? 8 : 0;
  if (!ends || words < ends) return false;
  if (/^[\p{L} ]{1,24}:/u.test(t)) return false;
  return !/^p\.?\s?s\.?\b/i.test(t);
}

/** Splits "Best,\nMaya\nMaya Chen | Director\n+1 617…" after the name: the contact lines become their own block. */
function splitSignoffs(blocks: MailBlock[], fromName?: string): void {
  for (let guard = 0; guard < 20; guard++) {
    let changed = false;
    for (const run of runs(blocks)) {
      const hit = findSignoff(blocks, run);
      if (!hit) continue;
      const ls = blocks[hit.at].text.split('\n');
      let keep = hit.line;
      if (ls[keep + 1] !== undefined && looksLikeName(ls[keep + 1], fromName)) keep++;
      if (keep < ls.length - 1) {
        const rest = ls.slice(keep + 1);
        const score = rest.reduce((n, l) => n + signatureScore(l), 0);
        if (score >= 2 || rest.every((l) => l.trim().length <= 60)) {
          split(blocks, hit.at, keep);
          blocks[hit.at + 1].zone = 'signature';
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
  }
}

function signoff(blocks: MailBlock[], run: number[], fromName?: string): void {
  if (!run.length) return;
  const hit = findSignoff(blocks, run);
  if (hit) {
    let from = run.indexOf(hit.at) + 1;
    // "Thanks," alone: the name may be the next block — it stays with the sign-off.
    const ls = blocks[hit.at].text.split('\n');
    const next = blocks[run[from]];
    if (hit.line === ls.length - 1 && next && next.kind === 'paragraph' && next.text.split('\n').length === 1 && looksLikeName(next.text, fromName) && signatureScore(next.text) === 0) from++;
    // After "Warm regards, / Name": the signature runs to the end of the run — title, pronouns, office,
    // phone, hours, a motto, one line per block in Outlook — unless a P.S. or a real paragraph of prose
    // comes back (that stays the author's).
    for (const i of run.slice(from)) {
      const nb = blocks[i];
      if (!AUTHOR.has(nb.zone)) continue;
      if (nb.kind === 'paragraph' && /^p\.?\s?s\.?\b/i.test(nb.text)) break;
      if (nb.kind === 'image') {
        if ((nb.width ?? 999) <= 300) nb.zone = 'signature';
        else break;
        continue;
      }
      if (nb.kind === 'paragraph' && footerScore(nb.text) >= 1 && signatureScore(nb.text) === 0) continue;
      const ls2 = lines(nb);
      const prose = nb.text.length > 220 || (ls2.length === 1 && nb.text.length > 120 && /[a-z]{3}[.!?]\s+[A-Z][a-z]/.test(nb.text));
      if ((nb.kind === 'paragraph' || nb.kind === 'table' || nb.kind === 'list_item') && !prose && ls2.every((l) => l.length <= 140)) nb.zone = 'signature';
      else break;
    }
    return;
  }
  // No sign-off: a trailing run of short contact lines — one block of 2–8 lines, or up to 15 one-line
  // blocks (Outlook) — with enough contact features (phone, address, title, links).
  // (a list's footer after the signature — Mailman appends its own part — is skipped, not a stop)
  let end = run.length;
  while (end > 1 && footerScore(blocks[run[end - 1]].text) >= 2) end--;
  let k = end;
  let score = 0;
  let count = 0;
  while (k > 1 && end - k < 15) {
    const b = blocks[run[k - 1]];
    if (b.kind !== 'paragraph' || !AUTHOR.has(b.zone) || footerScore(b.text) > 0) break;
    const ls = lines(b);
    if (ls.length > 8 || !ls.every((l) => l.length <= 70)) break;
    score += ls.reduce((n, l) => n + signatureScore(l), 0);
    count += ls.length;
    k--;
  }
  // "Order ID: / Document: / Account:" label/value rows are a receipt's details, not someone's signature;
  // "Office: / Cell: / Email:" are a signature's own labels
  const labels = run.slice(k, end).filter((i) => {
    const t = blocks[i].text.trim();
    return /^[^:\n]{1,30}:$/.test(t) && !CONTACT_LABEL.test(t);
  }).length;
  if (labels >= 2) return;
  if (k >= 1 && count >= 2 && score >= Math.max(4, Math.ceil(count / 3))) for (const i of run.slice(k, end)) blocks[i].zone = 'signature';
}

/** The language of an offer's terms. */
const OFFER_TERMS = /\b(offer (is )?(valid|ends|expires|applies|not valid|good)|while supplies last|exclusions? apply|restrictions apply|terms (and conditions )?(apply|of (the )?offer)|see (store|site|app|terms) for details|void where prohibited|not valid (with|on|in)|cannot be combined|can(not|'t) be (combined|redeemed|exchanged)|minimum (order|purchase|spend)|subject to (change|availability|approval)|reserves? the right|non-?refundable|non-?transferable|eligib(le|ility)|must be (\d+|18|21)( years)?|participating (stores|locations|restaurants)|limit (one|1|of)|valid (through|until|thru|only)|at (its|our) (sole )?discretion|no cash value|promo(tion(al)?)? (code|period)|redemption|expires? (on|at)|in (select|participating) (markets|cities|areas))\b/gi;

/**
 * The fine print of offers in designed mail (often pages of it, after the offers): in the second half
 * of the message, a paragraph or list item that starts with a footnote mark ("*", "†", "¶", "4Some…")
 * and speaks the language of terms, or is dense with it, is footer.
 */
function finePrint(blocks: MailBlock[], run: number[]): void {
  for (let k = Math.floor(run.length / 2); k < run.length; k++) {
    const b = blocks[run[k]];
    if ((b.kind !== 'paragraph' && b.kind !== 'list_item') || !AUTHOR.has(b.zone)) continue;
    const t = b.text.trim();
    const hits = (t.slice(0, 4000).match(OFFER_TERMS) || []).length;
    const footnote = /^([*†‡§¶]+|\d{1,2}(?=[A-Z])|\(\d{1,2}\))\s*/.test(t);
    if (hits >= 2 || (hits >= 1 && (footnote || b.small || (t.length > 160 && (t.match(LEGAL_ALL) || []).length >= 2)))) b.zone = 'footer';
  }
}

/** Lone links that are navigation wherever they sit. */
const NAV_WORDS = /^(my |your )?(account|orders?|order status|help|help center|support|customer service|shop|shop now|menu|home|deals|sale|stores?|store locator|view (online|in browser|order|details|more|all)|preferences|settings|sign in|log ?in|log ?out|contact( us)?|faq|blog|careers|about( us)?|unsubscribe|privacy( policy)?|terms|get the app|download|gift cards?|rewards|wishlist|cart|my cart|returns?)\.?$/i;
/** Interface words standing alone. */
/** "Shop groceries →": a short link that points onward. */
const ARROW_LINK = /^[^.!?\n]{2,40}?\s*[→›»➜]$/;
const CHROME = /^(read|see|learn|show|view|find out|discover) (more|all|less|details|now|the (full )?(story|article|post))[.!›»→>]*$|^(share( this)?( with a friend)?|forward to a friend|download (the|our) app|get the app|contact (us|support)|help center|switch( account)?|reply|like|comment|subscribe|follow|open in app|view in app|read in app|continue reading|keep reading|(watch|listen|shop|buy|order|donate|register|book|apply|join|play|stream|claim|redeem|explore|try it|start) now|(get|buy|find) tickets|view (profile|event|details|deal|offer|listing|item|product|in browser)|see (details|offer|deal|event|all \w+)|shop (all|now|the \w+|\w+)|install [\w ]{1,30}|download on the app store|get it on google play|sign up( now| today| free)?|get started|try (it )?(for )?free|start (your )?free trial|support provided by|sponsored by|presented by|advertisement|sponsored|paid post|promoted)[.!›»→>➜]*$/i;
const COUNTS = /^(\+\d+|(?:like|likes|comment|comments|share|repost|reply|replies)\s+\d[\d,.]*[km]?(?:\s*[,·•|]\s*\d[\d,.]*[km]?\s*(?:comments?|replies|reposts?|shares?))*|(\d[\d,.]*[km]?\s*(likes?|comments?|reactions?|reposts?|shares?|views?|replies|days? ago|hours? ago|minutes? ago)\s*[·•|,]?\s*)+(\s*[\p{L} .'-]{0,40})?)$/iu;

/**
 * Trailing footer: from the end, blocks with footer evidence, and the short sentence-less bits between
 * them (link rows, "Acme Inc."). The region grows upward only while evidence keeps coming: more than 3
 * blocks without new evidence ends it (a receipt's label/value rows above the footer stay content).
 */
function footer(blocks: MailBlock[], run: number[], designed: boolean): void {
  const live = run.filter((i) => AUTHOR.has(blocks[i].zone) || blocks[i].zone === 'signature' || blocks[i].zone === 'nav');
  if (!live.length) return;
  // Small print is a footer signal only when it stands out: a digest set entirely in 11 px type is
  // small throughout, and then size says nothing.
  let smallChars = 0;
  let allChars = 0;
  for (const i of live) {
    if (blocks[i].kind !== 'paragraph') continue;
    allChars += blocks[i].text.length;
    if (blocks[i].small) smallChars += blocks[i].text.length;
  }
  const smallIsSignal = designed && smallChars < allChars * 0.5;
  // a footer already found right below this run (an earlier pass, a marked-up footer) counts as evidence
  const below = blocks[run[run.length - 1] + 1];
  let evidence = below && below.zone === 'footer' ? 1 : 0;
  const marked: number[] = [];
  let pending: number[] = [];
  for (let n = live.length - 1; n >= 0; n--) {
    const i = live[n];
    const b = blocks[i];
    if (b.zone === 'nav') {
      pending.push(i);
      continue;
    }
    if (b.zone === 'signature') break;
    const score = footerScore(b.text) + (smallIsSignal && b.small ? 0.5 : 0);
    // In personal mail a sentence that merely mentions "privacy policy" or "unsubscribe" is the author
    // talking; it takes three pieces of evidence there.
    // (in a newsletter, two: "Readers keep asking how to unsubscribe from robocalls…" is an article)
    const sentence = b.text.split('\n').some(isProseLine) && !b.small;
    // …unless it sits right on top of footer evidence already found ("Want to change how you receive
    // these emails? … unsubscribe" above "Powered by Mailchimp")
    const sentenceOk = designed ? score >= 2 || (score >= 1 && evidence > 0 && pending.length === 0 && b.text.length <= 300) : score >= 3;
    const isEvidence = (sentence ? sentenceOk : score >= (designed ? 1 : 2) || (score >= 1 && b.text.length <= 400)) && b.kind !== 'heading' && b.kind !== 'table' && b.kind !== 'list_item';
    if (isEvidence) {
      evidence += score;
      marked.push(...pending, i);
      pending = [];
      continue;
    }
    if (evidence > 0 && b.kind === 'separator') {
      marked.push(...pending, i);
      pending = [];
      break;
    }
    // Before any evidence, only short trailing bits may sit below the footer (a lone logo, "©"). Once the
    // footer has started, a short sentence between two pieces of evidence ("Your invoice can be accessed
    // here.") is held too — it joins only if more evidence follows within 3 blocks.
    const small = (b.text.length <= (designed ? 100 : 80) && !/[a-z]{3}[.!?](\s|$)/i.test(b.text)) || (evidence > 0 && b.text.length <= 160);
    if ((b.kind === 'paragraph' && small) || b.kind === 'image' || b.kind === 'separator') {
      pending.push(i);
      // badges and icon rows (app stores, social) don't count against the gap; text does
      const texts = pending.filter((k) => blocks[k].kind !== 'image').length;
      if (texts > 3 || pending.length > 12) break;
      continue;
    }
    break;
  }
  // Short bits directly above the topmost evidence join the footer only if they are 1–2 lines of a link row.
  if (evidence >= (designed ? 1 : 2)) for (const i of marked) if (AUTHOR.has(blocks[i].zone)) blocks[i].zone = 'footer';
  if (designed) legalTail(blocks, run);
}

/** Strong footer evidence: what only legal and list-management text says. */
const STRONG = /©|\bcopyright\b|\ball rights reserved\b|\btrademarks? (of|are)\b|\bor its affiliates\b|\bmember fdic\b|\bis not a bank\b|\ba subsidiary of\b|\bis a service provider (of|for)\b|\bsubject to credit approval\b|\bunsubscribe\b|\bp\.?o\.? box \d/i;
/** Legal register: offers' fine print, card and bank disclosures, sales tax, eligibility. */
const LEGAL = /\b(llc|inc\.|ltd|n\.a\.|bank|terms|conditions|subject to|eligib\w*|offer (is |valid|ends|expires)|apr\b|credit|issued by|services? provided by|affiliates?|trademarks?|sales tax|restrictions|void where|not valid|may (vary|change|be withdrawn)|at (its|our) (sole )?discretion|privacy|consent|regulat\w+|license[ds]?|disclosure)\b/i;
/** LEGAL for counting (String.match with a global regex restarts at 0 each time: safe to share). */
const LEGAL_ALL = new RegExp(LEGAL.source, 'gi');

/**
 * Designed mail often ends in pages of legal text with a few plain sentences mixed in, which the
 * evidence walk above stops at. From the first strong piece of evidence in the second half of the
 * blocks (or the last 60% of the text),
 * if what follows is mostly legal or footer text and holds no heading, table or button, it is all footer.
 */
function legalTail(blocks: MailBlock[], run: number[]): void {
  const live = run.filter((i) => AUTHOR.has(blocks[i].zone) || blocks[i].zone === 'footer' || blocks[i].zone === 'nav');
  const total = live.reduce((n, i) => n + blocks[i].text.length, 0);
  if (total < 200) return;
  // structureFrom[k]: a heading, table or button of the author's at or after k (one pass, not one per anchor)
  const structureFrom: boolean[] = new Array(live.length + 1).fill(false);
  for (let k = live.length - 1; k >= 0; k--) {
    const x = blocks[live[k]];
    structureFrom[k] = structureFrom[k + 1] || ((x.kind === 'heading' || x.kind === 'table' || x.kind === 'button') && AUTHOR.has(x.zone));
  }
  let seen = 0;
  for (let k = 0; k < live.length; k++) {
    const b = blocks[live[k]];
    const start = seen;
    seen += b.text.length;
    if ((start < total * 0.4 && k < live.length * 0.5) || !AUTHOR.has(b.zone) || structureFrom[k] || !STRONG.test(b.text)) continue;
    // the anchor itself must look like a footer, not an article that mentions "unsubscribe"
    const unsubOnly = !STRONG.test(b.text.replace(/\bunsubscribe\b/gi, ''));
    if (unsubOnly ? !(b.small || footerScore(b.text) >= 2 || b.text.length <= 120) : !(b.text.length <= 400 || b.small || footerScore(b.text) >= 2)) continue;
    const rest = live.slice(k);
    let legal = 0;
    let all = 0;
    for (const i of rest) {
      const x = blocks[i];
      const t = x.text;
      all += t.length;
      const legalWords = (t.slice(0, 4000).match(LEGAL_ALL) || []).length;
      if (x.zone !== 'body' && x.zone !== 'forward') legal += t.length;
      else if (x.small || ((footerScore(t) > 0 || STRONG.test(t)) && t.length <= 300) || legalWords >= 3 || (legalWords >= 1 && t.length <= 120)) legal += t.length;
    }
    if (legal >= all * 0.6) for (const i of rest) if (AUTHOR.has(blocks[i].zone)) blocks[i].zone = 'footer';
    return;
  }
}
