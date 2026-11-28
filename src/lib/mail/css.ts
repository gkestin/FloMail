/**
 * Just enough CSS understanding for zoning and rendering (docs/RENDERING.md §4.3, §7.3):
 *  - which simple selectors the email's own <style> hides or shows — at desktop and at phone width
 *    (responsive mail hides the desktop variant and reveals a mobile one with !important);
 *  - whether the sender opted into dark mode (prefers-color-scheme rules / color-scheme meta);
 *  - a CSS sanitizer for the visual render (no @import, no remote fonts, no fixed/sticky, no
 *    expression()/behavior/-moz-binding, url() only for images).
 * No full cascade: only display rules on simple selectors (.a, tag.a, #id, [class~=a]).
 */
import { attr, classList, type PElement } from './html-tree';

export interface DisplayRules {
  /** Simple selectors with display:none outside media queries. */
  hide: SimpleSelector[];
  /** At phone width (max-width ≥ 400px media): hidden / shown (display other than none). */
  mobileHide: SimpleSelector[];
  mobileShow: SimpleSelector[];
}

interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
}

export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--|-->/g, '');
}

/** Top-level statements: { prelude, body } where body is the text inside the braces. */
export function splitBlocks(css: string): { prelude: string; body: string }[] {
  const out: { prelude: string; body: string }[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const semi = css.indexOf(';', i);
    if (semi >= 0 && semi < open && /^\s*@/.test(css.slice(i, semi))) {
      // @import / @charset statement
      out.push({ prelude: css.slice(i, semi).trim(), body: '' });
      i = semi + 1;
      continue;
    }
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    out.push({ prelude: css.slice(i, open).trim(), body: css.slice(open + 1, j - 1) });
    i = j;
  }
  return out;
}

function parseSimple(sel: string): SimpleSelector | null {
  const s = sel.trim();
  if (!s || /[\s>+~:]/.test(s.replace(/\[class~=["']?[\w-]+["']?\]/g, ''))) return null; // compound only
  const m = /^([a-z][a-z0-9]*|\*)?((?:[.#][\w-]+|\[class~=["']?[\w-]+["']?\])*)$/i.exec(s);
  if (!m) return null;
  const tag = m[1] && m[1] !== '*' ? m[1].toLowerCase() : undefined;
  const classes: string[] = [];
  let id: string | undefined;
  for (const part of m[2].match(/[.#][\w-]+|\[class~=["']?[\w-]+["']?\]/g) || []) {
    if (part.startsWith('.')) classes.push(part.slice(1));
    else if (part.startsWith('#')) id = part.slice(1);
    else classes.push(part.replace(/^\[class~=["']?|["']?\]$/g, ''));
  }
  if (!tag && !id && !classes.length) return null;
  return { tag, id, classes };
}

function displayOf(decls: string): string | null {
  const m = /(?:^|;)\s*display\s*:\s*([a-z-]+)/i.exec(decls);
  return m ? m[1].toLowerCase() : null;
}

function isPhoneMedia(prelude: string): boolean {
  if (!/^@media/i.test(prelude)) return false;
  if (/print/i.test(prelude) && !/screen|all/i.test(prelude)) return false;
  const max = /max-(?:device-)?width\s*:\s*(\d+)/i.exec(prelude);
  if (max) return parseInt(max[1], 10) >= 400;
  return false;
}

export function displayRules(cssTexts: string[]): DisplayRules {
  const rules: DisplayRules = { hide: [], mobileHide: [], mobileShow: [] };
  for (const raw of cssTexts) {
    for (const block of splitBlocks(stripComments(raw))) {
      if (/^@media/i.test(block.prelude)) {
        if (!isPhoneMedia(block.prelude)) continue;
        for (const inner of splitBlocks(block.body)) {
          const d = displayOf(inner.body);
          if (!d) continue;
          for (const sel of inner.prelude.split(',')) {
            const ss = parseSimple(sel);
            if (!ss) continue;
            (d === 'none' ? rules.mobileHide : rules.mobileShow).push(ss);
          }
        }
        continue;
      }
      if (block.prelude.startsWith('@')) continue;
      if (displayOf(block.body) !== 'none') continue;
      for (const sel of block.prelude.split(',')) {
        const ss = parseSimple(sel);
        if (ss) rules.hide.push(ss);
      }
    }
  }
  return rules;
}

export function matches(el: PElement, sel: SimpleSelector): boolean {
  if (sel.tag && el.tagName !== sel.tag) return false;
  if (sel.id && attr(el, 'id') !== sel.id) return false;
  if (sel.classes.length) {
    const cl = classList(el);
    for (const c of sel.classes) if (!cl.includes(c)) return false;
  }
  return true;
}

export function anyMatch(el: PElement, sels: SimpleSelector[]): boolean {
  for (const s of sels) if (matches(el, s)) return true;
  return false;
}

/** The sender styled for dark mode: prefers-color-scheme rules, or a color-scheme that includes dark. */
export function hasDarkSupport(cssTexts: string[], colorSchemeMeta: string | undefined): boolean {
  const meta = (colorSchemeMeta || '').toLowerCase();
  if (/\bonly\b/.test(meta) && !/dark/.test(meta)) return false;
  const css = cssTexts.join('\n');
  const media = /@media[^{]*prefers-color-scheme\s*:\s*dark/i.test(css);
  const root = /color-scheme\s*:\s*[^;}]*dark/i.test(css);
  return (media && /dark/.test(meta)) || (media && !meta) || (/dark/.test(meta) && (media || root));
}

// ── sanitizing CSS for the visual render ─────────────────────────────────────

const BAD_VALUE = /expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import|url\s*\(\s*["']?\s*(?:javascript|vbscript|data:text)/i;

/** Rewrites one declaration's value (colour adaptation, image URLs); return null to drop it. */
export type DeclTransform = (prop: string, value: string) => string | null;

/** A declaration list (style attribute or rule body) made safe: fixed/sticky → static, no script URLs. */
export function sanitizeDeclarations(decls: string, transform?: DeclTransform): string {
  const out: string[] = [];
  for (const d of decls.split(';')) {
    const i = d.indexOf(':');
    if (i <= 0) continue;
    const prop = d.slice(0, i).trim().toLowerCase();
    let value = d.slice(i + 1).trim();
    if (!prop || !value) continue;
    if (BAD_VALUE.test(value) || BAD_VALUE.test(prop)) continue;
    if (prop === 'position' && /fixed|sticky/i.test(value)) value = 'static';
    if (prop === 'behavior' || prop === '-moz-binding' || prop.startsWith('-ms-filter')) continue;
    if (prop === 'z-index' && Math.abs(parseInt(value, 10)) > 10) value = '1';
    if (/^(cursor|pointer-events|content)$/.test(prop) && /url\s*\(/i.test(value)) continue;
    if (transform) {
      const v = transform(prop, value);
      if (v === null) continue;
      value = v;
    }
    out.push(`${prop}:${value}`);
  }
  return out.join(';');
}

/**
 * A <style> sheet made safe for the frame: comments and @import/@charset/@namespace/@font-face with
 * remote sources dropped, every rule body sanitized, @media kept (it is what makes mail responsive).
 * Selectors are left alone — each email is in its own frame, so they cannot reach the app.
 */
export function sanitizeStylesheet(css: string, transform?: DeclTransform, depth = 0): string {
  if (depth > 3) return '';
  const out: string[] = [];
  for (const block of splitBlocks(stripComments(css))) {
    const p = block.prelude;
    if (/^@(import|charset|namespace)/i.test(p)) continue;
    if (/^@font-face/i.test(p)) continue; // remote fonts are a tracking channel and rarely matter
    if (/^@(media|supports)/i.test(p)) {
      out.push(`${p}{${sanitizeStylesheet(block.body, transform, depth + 1)}}`);
      continue;
    }
    if (p.startsWith('@')) continue; // @keyframes, @page, @document …
    if (BAD_VALUE.test(p)) continue;
    out.push(`${p}{${sanitizeDeclarations(block.body, transform)}}`);
  }
  return out.join('\n');
}
