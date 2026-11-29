/**
 * Colour adaptation for conversational mail shown in the dark theme (docs/RENDERING.md §7.3) —
 * Dark Reader's idea in miniature: backgrounds move to the dark pole, text to the light pole,
 * hue and saturation kept, so a red warning stays red and a yellow highlight stays a highlight.
 * Designed mail is never recoloured unless the user asks (the "Dark" toggle).
 */

export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500', purple: '#800080',
  gray: '#808080', grey: '#808080', silver: '#c0c0c0', maroon: '#800000', navy: '#000080', teal: '#008080', olive: '#808000', lime: '#00ff00',
  aqua: '#00ffff', fuchsia: '#ff00ff', darkgray: '#a9a9a9', darkgrey: '#a9a9a9', lightgray: '#d3d3d3', lightgrey: '#d3d3d3', dimgray: '#696969',
  darkblue: '#00008b', darkred: '#8b0000', darkgreen: '#006400', whitesmoke: '#f5f5f5', gainsboro: '#dcdcdc', windowtext: '#000000', window: '#ffffff',
};

export function parseColor(input: string | undefined | null): RGBA | null {
  if (!input) return null;
  if (input.length > 200) return null; // no colour is that long
  const t = input.trim().toLowerCase();
  const s = t.endsWith('!important') ? t.slice(0, -10).trimEnd() : t;
  if (!s || s === 'transparent' || s === 'inherit' || s === 'initial' || s === 'currentcolor' || s === 'none' || s === 'auto') return null;
  const hex = NAMED[s] ?? s;
  let m = /^#?([0-9a-f]{3,4})$/.exec(hex);
  if (m) {
    const [r, g, b, a] = m[1].split('').map((c) => parseInt(c + c, 16));
    return { r, g, b, a: a === undefined ? 1 : a / 255 };
  }
  m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/.exec(hex);
  if (m && (hex.startsWith('#') || /^[0-9a-f]{6}$/.test(hex))) {
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: m[2] ? parseInt(m[2], 16) / 255 : 1 };
  }
  m = /^rgba?\(\s*([\d.]+)%?[\s,]+([\d.]+)%?[\s,]+([\d.]+)%?(?:[\s,/]+([\d.]+)(%)?)?\s*\)$/.exec(s);
  if (m) return { r: Math.min(255, +m[1]), g: Math.min(255, +m[2]), b: Math.min(255, +m[3]), a: m[4] === undefined ? 1 : m[5] ? +m[4] / 100 : +m[4] };
  m = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:[\s,/]+([\d.]+)(%)?)?\s*\)$/.exec(s);
  if (m) {
    const { r, g, b } = hslToRgb(+m[1] / 360, +m[2] / 100, +m[3] / 100);
    return { r, g, b, a: m[4] === undefined ? 1 : m[5] ? +m[4] / 100 : +m[4] };
  }
  return null;
}

export function toCss(c: RGBA): string {
  const h = (n: number): string => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
  return c.a < 1 ? `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${+c.a.toFixed(3)})` : `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function luminance(c: RGBA): number {
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

export function contrast(a: RGBA, b: RGBA): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function rgbToHsl({ r, g, b }: RGBA): { h: number; s: number; l: number } {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rr) h = (gg - bb) / d + (gg < bb ? 6 : 0);
  else if (max === gg) h = (bb - rr) / d + 2;
  else h = (rr - gg) / d + 4;
  return { h: h / 6, s, l };
}

export function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  if (s === 0) return { r: l * 255, g: l * 255, b: l * 255 };
  const hue = (p: number, q: number, t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return { r: hue(p, q, h + 1 / 3) * 255, g: hue(p, q, h) * 255, b: hue(p, q, h - 1 / 3) * 255 };
}

/** The dark theme's card colour (the surface conversational mail sits on). */
export const DARK_SURFACE: RGBA = { r: 0x13, g: 0x13, b: 0x16, a: 1 };
/** The dark theme's body text. */
export const DARK_TEXT: RGBA = { r: 0xe6, g: 0xe6, b: 0xe8, a: 1 };

const cache = new Map<string, string>();

/** A text colour readable on the dark surface (≥ 4.5:1): dark greys become light greys, hues keep their hue. */
export function adaptText(input: string): string | null {
  const key = `t:${input}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit || null;
  const c = parseColor(input);
  let out = '';
  if (c) {
    if (contrast(c, DARK_SURFACE) >= 4.5) out = toCss(c);
    else {
      const { h, s, l } = rgbToHsl(c);
      // Mirror the lightness around the middle, then lift until it reads.
      let nl = Math.max(1 - l, 0.62);
      let rgb = hslToRgb(h, Math.min(s, 0.85), nl);
      while (contrast({ ...rgb, a: 1 }, DARK_SURFACE) < 4.5 && nl < 0.96) {
        nl += 0.04;
        rgb = hslToRgb(h, Math.min(s, 0.85), nl);
      }
      out = toCss({ ...rgb, a: c.a });
    }
  }
  cache.set(key, out);
  return out || null;
}

/** A background moved to the dark pole: white → the surface, light tints → deep tints, dark stays. */
export function adaptBackground(input: string): string | null {
  const key = `b:${input}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit || null;
  const c = parseColor(input);
  let out = '';
  if (c) {
    const { h, s, l } = rgbToHsl(c);
    if (l <= 0.35) out = toCss(c);
    else if (s < 0.12) out = l > 0.9 ? 'transparent' : toCss({ ...hslToRgb(h, s, Math.max(0.08, 0.32 - (l - 0.35) * 0.4)), a: c.a });
    else out = toCss({ ...hslToRgb(h, Math.min(s, 0.6), Math.max(0.14, Math.min(0.3, 1 - l))), a: c.a });
  }
  cache.set(key, out);
  return out || null;
}

/** Text colour for a block whose background was adapted: readable against that background. */
export function readableOn(bg: string, fg: string | null): string {
  const b = parseColor(bg) ?? DARK_SURFACE;
  const f = parseColor(fg ?? '') ?? DARK_TEXT;
  if (contrast(f, b) >= 4.5) return toCss(f);
  return luminance(b) > 0.4 ? '#111111' : toCss(DARK_TEXT);
}
