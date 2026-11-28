/**
 * Text-level zoning over blocks (docs/RENDERING.md §5.3), shared by HTML and plain-text mail:
 * banners, "view in browser", social rows, mail-app lines, the "-- " delimiter, sign-off +
 * signature (talon / Carvalho & Cohen features on the last lines), legal disclaimers and marketing
 * footers. Only blocks still in the author zones (body / forward) are re-zoned; each forwarded
 * message is zoned on its own (its signature and disclaimer are skipped too).
 */
import { footerScore, isBanner, isDisclaimer, isJoinBoilerplate, isMuaLine, isRawHeaders, isSignoff, isSocialHost, isSocialWord, isViewOnline, signatureScore } from './lexicon';
import type { MailBlock, Zone } from './types';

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
    for (const i of run) {
      const b = blocks[i];
      if (b.kind === 'image' && (isSocialHost(hostOf(b.href)) || isSocialWord(b.alt || '')) && (b.width ?? 0) <= 64) setZone(i, 'nav');
      if (b.kind === 'paragraph' && b.text.length < 120) {
        const words = b.text.split(/\s*[|•·,/]\s*|\s+/).filter(Boolean);
        if (words.length >= 2 && words.every((w) => isSocialWord(w) || /^(follow|us|on|and|&)$/i.test(w))) setZone(i, 'nav');
      }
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
    if (opts.second) {
      // Navigation links of designed mail ("MY ACCOUNT", "Read online", "Support"): a paragraph that is one short link.
      for (const i of run) {
        const b = blocks[i];
        if (b.kind !== 'paragraph' || !b.links?.length) continue;
        const linkChars = b.links.reduce((n, l) => n + l.text.replace(/\s+/g, '').length, 0);
        const chars = b.text.replace(/\s+/g, '').length;
        // one short link ("MY ACCOUNT"), or a row of links ("Release · Allow sender · Block sender")
        if ((b.text.length <= 30 && b.links.length === 1 && linkChars >= chars * 0.95) || (b.links.length >= 2 && b.text.length <= 120 && linkChars >= chars * 0.85)) setZone(i, 'nav');
      }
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
        const prose = b.text.length > 200 && /[a-z]{3,}[.!?]\s+[A-Z]/.test(b.text);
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
function findSignoff(blocks: MailBlock[], run: number[]): { at: number; line: number } | null {
  let hit: { at: number; line: number } | null = null;
  for (const i of run.slice(-8)) {
    const b = blocks[i];
    if (b.kind !== 'paragraph' || !AUTHOR.has(b.zone)) continue;
    b.text.split('\n').forEach((l, k) => {
      if (isSignoff(l)) hit = { at: i, line: k };
    });
  }
  return hit;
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
    // Blocks after the sign-off: contact-ish short blocks are the signature; a P.S. or real text stays.
    for (const i of run.slice(from)) {
      const nb = blocks[i];
      if (!AUTHOR.has(nb.zone)) continue;
      if (nb.kind === 'paragraph' && /^p\.?\s?s\.?\b/i.test(nb.text)) break;
      const ls2 = lines(nb);
      const score = ls2.reduce((n, l) => n + signatureScore(l), 0);
      const shortLines = ls2.every((l) => l.length <= 80);
      if (nb.kind === 'image' && (nb.width ?? 999) <= 300) {
        nb.zone = 'signature';
        continue;
      }
      if ((nb.kind === 'paragraph' || nb.kind === 'table') && shortLines && (score >= 2 || looksLikeName(ls2[0] || '', fromName)) && nb.text.length < 400) nb.zone = 'signature';
      else if (nb.kind === 'paragraph' && footerScore(nb.text) >= 1) continue;
      else break;
    }
    return;
  }
  // No sign-off: a trailing block of contact lines (≥ 4 contact features over 2–8 short lines).
  const last = run[run.length - 1];
  const b = blocks[last];
  if (b && b.kind === 'paragraph' && footerScore(b.text) === 0) {
    const ls = lines(b);
    const score = ls.reduce((n, l) => n + signatureScore(l), 0);
    if (ls.length >= 2 && ls.length <= 8 && ls.every((l) => l.length <= 70) && score >= 4 && run.length > 1) b.zone = 'signature';
  }
}

/**
 * Trailing footer: from the end, blocks with footer evidence, and the short sentence-less bits between
 * them (link rows, "Acme Inc."). The region grows upward only while evidence keeps coming: more than 3
 * blocks without new evidence ends it (a receipt's label/value rows above the footer stay content).
 */
function footer(blocks: MailBlock[], run: number[], designed: boolean): void {
  const live = run.filter((i) => AUTHOR.has(blocks[i].zone) || blocks[i].zone === 'signature' || blocks[i].zone === 'nav');
  if (!live.length) return;
  let evidence = 0;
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
    const score = footerScore(b.text) + (designed && b.small ? 1 : 0);
    const isEvidence = (score >= (designed ? 1 : 2) || (score >= 1 && b.text.length <= 400)) && b.kind !== 'heading' && b.kind !== 'table' && b.kind !== 'list_item';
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
    // Before any evidence, only short trailing bits may sit below the footer (a lone logo, "©").
    const small = b.text.length <= (designed ? 100 : 80) && !/[a-z]{3,}[.!?](\s|$)/i.test(b.text);
    if ((b.kind === 'paragraph' && small) || b.kind === 'image' || b.kind === 'separator') {
      pending.push(i);
      if (pending.length > 3) break;
      continue;
    }
    break;
  }
  // Short bits directly above the topmost evidence join the footer only if they are 1–2 lines of a link row.
  if (evidence >= (designed ? 1 : 2)) for (const i of marked) if (AUTHOR.has(blocks[i].zone)) blocks[i].zone = 'footer';
}
