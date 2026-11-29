'use client';

/**
 * One HTML email, isolated (docs/RENDERING.md §7): a sandboxed srcdoc iframe — no scripts at all
 * (no allow-scripts), allow-same-origin only so this component can size the frame, wire links and
 * expand quotes from the outside; CSP default-src 'none' inside. The email's own CSS applies to the
 * email only (each message its own document — no cross-message "Kobold letter" CSS).
 *
 * Fit: responsive mail fits by itself (its @media rules see the frame width); fixed-width mail wider
 * than the frame is zoomed down to fit (re-fitted until the zoom converges; floor MIN_ZOOM, then it
 * scrolls sideways; only a residue under MAX_CLIPPED_OVERFLOW px is clipped) — Gmail app style. On a
 * phone, designed mail goes full-bleed (bleedBox) — with its message card when it sits in one
 * (`data-fm-bleed-host`: the card's chrome goes, its calendar card and action bar share the edge).
 *
 * Height: the frame is as tall as its CONTENT, never its own viewport. html and body are pinned to
 * height:auto (the root box then holds the in-flow content, floats and collapsed margins), viewport
 * height units are pinned to pixels (a 100vh block would otherwise grow with every resize), and the
 * frame shrinks again when a quote collapses, the theme changes or the phone rotates. Re-measures are
 * coalesced per animation frame and rate-limited; growth from content positioned past the end is
 * bounded; MAX_FRAME_HEIGHT caps the rest (beyond it the email scrolls inside the frame).
 *
 * Links: the warning (LinkCheck, a sheet anchored to the viewport) is decided at click time from the
 * link's own text and href (linkInfo) — never from attributes in the document, which a sender can write.
 * Broken images become neutral alt boxes.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { EmailMessage, InlineImage } from '@/types';
import type { HtmlAnalysis } from '@/lib/mail/html';
import { linkInfo } from '@/lib/mail/links';
import { BASE64, SAFE_IMAGE_TYPE, base64ToBlob } from '@/lib/mail/bytes';
import { buildSrcdoc, type FrameTheme } from '@/lib/mail/visual';
import { imageProxyUrl, labDirectImages, labImageUrl, useImageTicket } from './image-ticket';
import { openExternal } from '@/lib/native';

export interface EmailFrameProps {
  message: Pick<EmailMessage, 'id' | 'inlineImages' | 'attachments'>;
  analysis: Pick<HtmlAnalysis, 'annotatedHtml' | 'css' | 'style' | 'darkReady' | 'lang' | 'rtl'>;
  /** Load cid: images that Gmail did not inline (attachment fetch). */
  loadAttachment?: (messageId: string, attachmentId: string) => Promise<string | null>;
  /** Remote images straight from senders (the render lab, which has no proxy ticket). */
  directImages?: boolean;
  /** Force a theme (the lab). */
  theme?: FrameTheme;
  /** Initial image policy (user setting "Ask before showing images"). */
  askForImages?: boolean;
  className?: string;
  /** Vertical wheel / swipe inside the frame, for the thread view's expand / collapse. */
  onVerticalScroll?: (deltaY: number) => void;
}

const MIN_ZOOM = 0.45;
/** Re-fits after the first zoom (zooming reflows percentage layouts). */
const FIT_PASSES = 4;
/** Sideways overflow below this (px) is clipped instead of scrolled. */
const MAX_CLIPPED_OVERFLOW = 8;
/** Broken images narrower than this become an empty square (their alt in aria-label): no clipped glyphs. */
const SMALL_ALT_BOX = 40;
/** The tallest the frame gets; beyond it the email scrolls inside the frame. */
const MAX_FRAME_HEIGHT = 40_000;
/** Height changes per second; more wait for one trailing re-measure (a layout oscillating with the frame). */
const RESIZES_PER_SEC = 30;
/** Growth from content positioned past the end of the flow (which can follow the frame's own height), per in-flow change. */
const OVERFLOW_STEPS = 8;
/**
 * A height that flips between grow and shrink this many times within OSCILLATION_MS (a `max-height` /
 * `orientation` media query matching and unmatching with the frame's own height) is settled: the frame
 * keeps the larger height and from then on only grows (until the width changes or a quote is toggled).
 */
const OSCILLATION_FLIPS = 6;
const OSCILLATION_MS = 3000;
/** How long (animation frames, ≈ 20 s) srcdoc documents are watched to wire their clicks before their load event. */
const WIRE_POLL_FRAMES = 1200;
/** A window at least this wide is a desktop: the email's width media queries see DESKTOP_VIEWPORT. */
const DESKTOP_WINDOW = 768;
const DESKTOP_VIEWPORT = 800;
/** A proxied image that failed is tried again this often (the proxy answers 503 when a user's queue is full). */
const PROXY_RETRIES = 2;

/**
 * Whether the visual render would proxy anything — <img src>, the background attribute, CSS url() —
 * as a SUPERSET test over the analyzer's (parse5-serialized) HTML and CSS: a frame with none never
 * waits for, or reloads on, an image-proxy ticket.
 */
const REMOTE_IMAGE = /\b(?:src|background)\s*=\s*["']?\s*https?:|url\(/i;
const VIEWPORT_UNIT_TEST = /\d(?:[dsl]?v(?:h|min|max)|vb)\b/i;
const VIEWPORT_UNIT = /(-?(?:\d+(?:\.\d+)?|\.\d+))([dsl]?v(?:h|min|max)|vb)\b/gi;
/** cid: images fetched as attachments above this size are left out (cid: pointed at a large file). */
const MAX_CID_BYTES = 15 * 1024 * 1024;
/** Fixed-width layout boxes looked at when fitting (tables, images, anything with a width attribute). */
const MAX_FIT_ELEMENTS = 1500;
/** Below this viewport width designed mail goes full-bleed (out of the thread's indentation and card padding). */
const PHONE_MAX = 640;
/** Full-bleed: the gap kept to the screen edge. */
const BLEED_INSET = 8;
const UI_FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;

/**
 * Added to every frame on load: suspicious links get an amber dotted underline (display only — the
 * attribute is the sanitizer hook's own; the click is re-checked anyway), and a broken image becomes a
 * neutral box with its alt text instead of the browser's broken glyph.
 */
function frameExtrasCss(dark: boolean): string {
  return `a[data-fm-suspicious]{text-decoration:underline dotted #f59e0b!important;text-decoration-thickness:2px!important;text-underline-offset:2px}
.fm-alt{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;max-width:100%;min-width:24px;min-height:24px;padding:4px 8px;border-radius:6px;vertical-align:middle;overflow:hidden;text-align:center;word-break:break-word;font:12px/1.35 ${UI_FONT}!important;text-decoration:none!important;${dark ? 'background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.08);color:rgba(230,230,232,.62)!important' : 'background:rgba(0,0,0,.045);border:1px solid rgba(0,0,0,.07);color:rgba(60,60,67,.72)!important'}}
.fm-alt.fm-alt-sq{min-width:0;min-height:0;padding:0;border-radius:4px}`;
}

/** An image's intended size in CSS px from its width / height attribute or inline px style (0 when unknown). */
function intendedSize(img: HTMLImageElement, prop: 'width' | 'height'): number {
  const attr = parseFloat(img.getAttribute(prop) || '');
  if (Number.isFinite(attr) && attr > 0 && !/%/.test(img.getAttribute(prop) || '')) return attr;
  const style = img.style.getPropertyValue(prop);
  return /^\d+(\.\d+)?px$/.test(style) ? parseFloat(style) : 0;
}

/**
 * Full-bleed box for designed mail on a phone: from BLEED_INSET px off the viewport's edges (or a
 * `data-fm-viewport` ancestor — the render lab's phone pane), kept inside any ancestor that clips sideways.
 * Relative to the parent's content box (so the bleed itself never feeds back). Null: no bleed.
 */
function bleedBox(el: HTMLElement): { left: number; width: number } | null {
  const parent = el.parentElement;
  if (!parent) return null;
  const vp = el.closest<HTMLElement>('[data-fm-viewport]');
  const vr = vp ? vp.getBoundingClientRect() : { left: 0, right: document.documentElement.clientWidth, width: document.documentElement.clientWidth };
  if (vr.width <= 0 || vr.width >= PHONE_MAX) return null;
  let lo = vr.left + BLEED_INSET;
  let hi = vr.right - BLEED_INSET;
  for (let a: HTMLElement | null = parent; a && a !== vp && a !== document.body; a = a.parentElement) {
    if (getComputedStyle(a).overflowX === 'visible') continue;
    const r = a.getBoundingClientRect();
    lo = Math.max(lo, r.left + a.clientLeft);
    hi = Math.min(hi, r.left + a.clientLeft + a.clientWidth);
  }
  const ps = getComputedStyle(parent);
  const padL = parseFloat(ps.paddingLeft) || 0;
  const natLeft = parent.getBoundingClientRect().left + parent.clientLeft + padL;
  const natWidth = parent.clientWidth - padL - (parseFloat(ps.paddingRight) || 0);
  if (hi - lo <= natWidth + 1) return null;
  return { left: Math.round(lo - natLeft), width: Math.floor(hi - lo) };
}

export interface LinkCheckState {
  href: string;
  host: string;
  shown: string;
  display: string;
}

const FOCUSABLE = 'a[href],area[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),iframe,[tabindex]:not([tabindex="-1"])';
/** Open modal sheets, innermost last: only the top one handles keys and focus. */
const openSheets: object[] = [];
/** The page's own overflow / padding while a sheet holds its scroll (put back when the last one closes). */
let scrollLock: { html: string; body: string; pad: string } | null = null;

/** Whether the app window is desktop-sized (≥ DESKTOP_WINDOW), following resizes across the threshold. */
function useDesktopWindow(): boolean {
  const query = `(min-width: ${DESKTOP_WINDOW}px)`;
  const [desktop, setDesktop] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(query).matches === true);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = (): void => setDesktop(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return desktop;
}

/**
 * A modal sheet (the link check, the voice card's Original sheet): focus moves in (`initial`, else the
 * sheet's first control), Tab and Shift+Tab cycle inside it, Escape closes it, keys never reach the page's
 * shortcuts behind it (the voice screen's single-key ones), and the page does not scroll. On close focus
 * goes back — `returnFocus`, else whatever had it before. Nested sheets: the innermost one is in charge.
 */
export function useModalSheet(sheet: RefObject<HTMLElement | null>, onClose: () => void, opts: { initial?: RefObject<HTMLElement | null>; returnFocus?: () => void } = {}): void {
  const latest = useRef({ onClose, ...opts });
  useEffect(() => {
    latest.current = { onClose, ...opts };
  });
  useEffect(() => {
    const el = sheet.current;
    if (!el) return;
    const token = {};
    openSheets.push(token);
    const before = document.activeElement as HTMLElement | null;
    const top = (): boolean => openSheets[openSheets.length - 1] === token;
    const controls = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((c) => c.getClientRects().length > 0);
    const focusIn = (to: HTMLElement | null | undefined): void => (to ?? el).focus({ preventScroll: true });
    const enter = (): void => focusIn(latest.current.initial?.current ?? controls()[0]);
    enter();
    if (!scrollLock) {
      const html = document.documentElement;
      const body = document.body;
      const gutter = window.innerWidth - html.clientWidth;
      scrollLock = { html: html.style.overflow, body: body.style.overflow, pad: body.style.paddingRight };
      html.style.overflow = 'hidden';
      body.style.overflow = 'hidden';
      if (gutter > 0) body.style.paddingRight = `${gutter}px`;
    }
    const onKey = (e: KeyboardEvent): void => {
      if (!top()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        latest.current.onClose();
        return;
      }
      const inside = e.target instanceof Node && el.contains(e.target);
      if (e.key === 'Tab') {
        const list = controls();
        const active = document.activeElement;
        const first = list[0];
        const last = list[list.length - 1];
        // wrap at the ends (and from anywhere outside the sheet's controls)
        if (!list.length || !inside || !el.contains(active) || active === (e.shiftKey ? first : last) || active === el) {
          e.preventDefault();
          focusIn(e.shiftKey ? last : first);
        }
        return;
      }
      if (!inside) e.stopPropagation();
    };
    // Keys typed inside the sheet stop at the sheet (window listeners behind it never see them).
    const contain = (e: KeyboardEvent): void => {
      if (top()) e.stopPropagation();
    };
    // Focus that leaves the sheet (tabbing out of an iframe in it, a programmatic focus) comes back.
    const onFocusIn = (e: FocusEvent): void => {
      if (top() && e.target instanceof Node && !el.contains(e.target)) enter();
    };
    window.addEventListener('keydown', onKey, true);
    el.addEventListener('keydown', contain);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      el.removeEventListener('keydown', contain);
      document.removeEventListener('focusin', onFocusIn);
      const i = openSheets.indexOf(token);
      if (i >= 0) openSheets.splice(i, 1);
      if (!openSheets.length && scrollLock) {
        document.documentElement.style.overflow = scrollLock.html;
        document.body.style.overflow = scrollLock.body;
        document.body.style.paddingRight = scrollLock.pad;
        scrollLock = null;
      }
      const back = latest.current.returnFocus;
      if (back) back();
      else if (before && before !== document.body && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [sheet]);
}

/**
 * The link check, anchored to the viewport (a bottom sheet over everything, portalled to <body>) — never
 * below a tall email where nobody sees it. Shows what the link says and where it really goes (on touch
 * there is no hover title). Escape, the backdrop or Cancel close it; focus starts on Cancel, stays in the
 * sheet, and goes back to `returnFocus` (the link's frame) or what had it before. Used by the reader's
 * link chips too.
 */
export function LinkCheck({ check, onCancel, onOpen, returnFocus }: { check: LinkCheckState; onCancel: () => void; onOpen: () => void; returnFocus?: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalSheet(dialogRef, onCancel, { initial: cancelRef, returnFocus });
  return createPortal(
    // Clicks stop here: React bubbles portal events through the tree (the card's body tap, a message header).
    <div
      onClick={(e) => {
        e.stopPropagation();
        onCancel();
      }}
      data-testid="fm-link-check"
      style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center', overscrollBehavior: 'contain' }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Check this link"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{ width: 'min(520px, calc(100% - 16px))', margin: '0 8px max(8px, env(safe-area-inset-bottom))', padding: 18, borderRadius: 16, background: '#1c1c21', border: '1px solid rgba(255,255,255,.1)', boxShadow: '0 12px 40px rgba(0,0,0,.5)', color: 'rgba(255,255,255,.92)', fontFamily: UI_FONT, fontSize: 14, lineHeight: 1.45 }}
      >
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 8, color: '#fbbf24' }}>Check this link</div>
        <div>
          This link says <b style={{ overflowWrap: 'anywhere' }}>{check.shown || 'nothing'}</b> but goes to <b>{check.host}</b>.
        </div>
        <div style={{ marginTop: 8, fontSize: 12, color: 'rgba(255,255,255,.55)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', overflowWrap: 'anywhere', maxHeight: 64, overflow: 'hidden' }}>{check.display}</div>
        <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
          <button ref={cancelRef} type="button" onClick={onCancel} style={{ padding: '8px 14px', borderRadius: 10, background: 'rgba(255,255,255,.1)', color: 'inherit', border: 0, font: 'inherit', cursor: 'pointer' }}>
            Cancel
          </button>
          <button type="button" onClick={onOpen} style={{ padding: '8px 14px', borderRadius: 10, background: 'rgba(239,68,68,.3)', color: 'inherit', border: 0, font: 'inherit', cursor: 'pointer', maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Open {check.host}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

type RGBA = [number, number, number, number];

function rgbOf(c: string): RGBA | null {
  const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
  return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
}
function lum([r, g, b]: RGBA): number {
  const ch = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

/** An inline cid: part Gmail returned with its bytes, as a data: URL — only a plain image type and clean base64. */
function inlineDataUrl(img: InlineImage | undefined): string | null {
  if (!img?.data || !SAFE_IMAGE_TYPE.test(img.mimeType) || !BASE64.test(img.data)) return null;
  return `data:${img.mimeType};base64,${img.data}`;
}

/**
 * Safety net for dark themes (docs/RENDERING.md §7.3): text whose computed colour has < 3:1 contrast with
 * the background it actually sits on (nearest opaque ancestor; skipped over background images) is lifted
 * or lowered until it reads. Senders' own dark styles are often partial (they rely on Apple's or Outlook's
 * own inversion for the rest). All reads first (one style recalc, backdrops shared along the ancestor
 * chain), then all writes.
 */
function fixContrast(doc: Document, surface: RGBA): number {
  const win = doc.defaultView;
  if (!win || !doc.body) return 0;
  const backdrops = new Map<Element, RGBA | null>();
  const backdropOf = (start: Element): RGBA | null => {
    const chain: Element[] = [];
    let found: RGBA | null = null;
    for (let e: Element | null = start; e && e !== doc.documentElement; e = e.parentElement) {
      const known = backdrops.get(e);
      if (known !== undefined) {
        found = known;
        break;
      }
      chain.push(e);
      const s = win.getComputedStyle(e);
      if (s.backgroundImage && s.backgroundImage !== 'none') break;
      const b = rgbOf(s.backgroundColor);
      if (b && b[3] > 0.5) {
        found = b;
        break;
      }
      if (e === doc.body) {
        found = surface;
        break;
      }
    }
    for (const e of chain) backdrops.set(e, found);
    return found;
  };
  const fixes: Array<[HTMLElement, string]> = [];
  const seen = new Set<Element>();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let budget = 3000;
  for (let n = walker.nextNode(); n && budget-- > 0; n = walker.nextNode()) {
    if (!n.nodeValue || !n.nodeValue.trim()) continue;
    const el = n.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    const fg = rgbOf(win.getComputedStyle(el).color);
    if (!fg) continue;
    const bg = backdropOf(el);
    if (!bg) continue;
    const lf = lum(fg);
    const lb = lum(bg);
    if ((Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05) >= 3) continue;
    fixes.push([el as HTMLElement, lb < 0.4 ? '#e6e6e8' : '#1a1a1a']);
  }
  for (const [el, color] of fixes) el.style.setProperty('color', color, 'important');
  return fixes.length;
}

/**
 * vh / vmin / vmax (and the s/l/d variants, vb) inside the frame refer to the frame's own height, which
 * is set from the content: a 100vh block would grow with every resize. Pinned to a reference height (the
 * app's window, clamped) in the frame's CSSOM — sheets (including @media / @supports groups) and inline
 * styles; vmin / vmax keep their width half.
 */
function pinViewportUnits(doc: Document, refHeight: number): void {
  const px = (n: number): string => `${Math.round(n * refHeight) / 100}px`;
  const rewrite = (v: string): string =>
    v.replace(VIEWPORT_UNIT, (_m, num: string, unit: string) => {
      const n = parseFloat(num);
      const u = unit.toLowerCase();
      if (u.endsWith('min')) return `min(${n}vw, ${px(n)})`;
      if (u.endsWith('max')) return `max(${n}vw, ${px(n)})`;
      return px(n);
    });
  const fix = (st: CSSStyleDeclaration): void => {
    for (let i = 0; i < st.length; i++) {
      const p = st[i];
      const v = st.getPropertyValue(p);
      // never inside url() or strings
      if (VIEWPORT_UNIT_TEST.test(v) && !/url\(|["']/i.test(v)) st.setProperty(p, rewrite(v), st.getPropertyPriority(p));
    }
  };
  const walk = (rules: CSSRuleList): void => {
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i] as CSSRule & { style?: CSSStyleDeclaration; cssRules?: CSSRuleList };
      if (r.style) fix(r.style);
      if (r.cssRules) walk(r.cssRules);
    }
  };
  for (let i = 0; i < doc.styleSheets.length; i++) {
    try {
      walk(doc.styleSheets[i].cssRules);
    } catch {
      /* an unreadable sheet */
    }
  }
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>('[style]'))) {
    if (VIEWPORT_UNIT_TEST.test(el.getAttribute('style') || '')) fix(el.style);
  }
}

/** "Dark" / "Original colors" chosen per message, for the session: the most recent REMEMBERED_THEMES messages. */
const REMEMBERED_THEMES = 200;
const remembered = new Map<string, FrameTheme>();
function rememberTheme(id: string, theme: FrameTheme): void {
  remembered.delete(id);
  remembered.set(id, theme);
  if (remembered.size > REMEMBERED_THEMES) remembered.delete(remembered.keys().next().value as string);
}
/** Documents whose link and quote-chip clicks are handled (from the moment they are interactive — no doubled listeners). */
const wired = new WeakSet<Document>();
/** Documents set up by their load event (a second load event for the same document only re-measures). */
const loaded = new WeakSet<Document>();

/**
 * Conversational mail: the app's dark theme. Designed mail: as designed, on paper — what Gmail web does,
 * and never broken. "Dark" then uses the sender's own dark styles when it has them, else recolours.
 * (Senders' dark styles are often partial — they lean on Apple's / Outlook's own inversion — so they are
 * not the default.)
 */
export function themeFor(analysis: Pick<HtmlAnalysis, 'style' | 'darkReady'>): FrameTheme {
  return analysis.style === 'conversational' ? 'native' : 'paper';
}

function darkThemeFor(analysis: Pick<HtmlAnalysis, 'darkReady'>): FrameTheme {
  return analysis.darkReady ? 'sender' : 'recolor';
}

/** What outlives one loaded document: its wiring (re-measure, teardown), the frame height, this message's cid: blob URLs. */
interface FrameLive {
  /** `reflow`: the reader changed the content (a quote opened or closed), so it may shrink again. */
  doc: { measure: () => void; reflow: () => void; dispose: () => void } | null;
  height: number;
  /** `${messageId}\0${contentId}` → blob: URL (in flight or done), reused across srcdoc rebuilds. */
  cids: Map<string, Promise<string | null>>;
  /** Every blob: URL made, revoked on unmount. */
  urls: string[];
}

const INITIAL_HEIGHT = 120;

export function EmailFrame({ message, analysis, loadAttachment, directImages: direct, theme: forced, askForImages, className, onVerticalScroll }: EmailFrameProps) {
  const directImages = direct ?? labDirectImages();
  const ref = useRef<HTMLIFrameElement>(null);
  const outerRef = useRef<HTMLDivElement>(null);
  const live = useRef<FrameLive>({ doc: null, height: INITIAL_HEIGHT, cids: new Map(), urls: [] });
  const [userTheme, setUserTheme] = useState<FrameTheme | null>(() => remembered.get(message.id) ?? null);
  const [showImages, setShowImages] = useState(!askForImages);
  const [confirm, setConfirm] = useState<LinkCheckState | null>(null);
  const [height, setHeight] = useState(INITIAL_HEIGHT);
  /** Remote images that failed to load (shown as alt boxes). */
  const [unavailable, setUnavailable] = useState(0);
  const closeConfirm = useCallback(() => setConfirm(null), []);
  /** The link a check is about: focus goes back to it (in the frame) when the check closes. */
  const checkedLink = useRef<HTMLElement | null>(null);
  const refocusLink = useCallback(() => {
    const frame = ref.current;
    const a = checkedLink.current;
    checkedLink.current = null;
    if (!frame?.isConnected) return;
    frame.focus({ preventScroll: true });
    if (a?.isConnected && a.ownerDocument === frame.contentDocument) a.focus({ preventScroll: true });
  }, []);
  const auto = themeFor(analysis);
  const theme = forced ?? userTheme ?? auto;
  const needsProxy = useMemo(() => !directImages && (REMOTE_IMAGE.test(analysis.annotatedHtml) || analysis.css.some((c) => /url\(/i.test(c))), [directImages, analysis.annotatedHtml, analysis.css]);
  const ticket = useImageTicket(needsProxy);
  const proxyReady = !needsProxy || !!ticket;
  const loadImages = showImages && proxyReady;
  // The ticket only matters to the srcdoc while images load through the proxy (a refresh then rebuilds it).
  const buildTicket = loadImages && needsProxy ? ticket : null;
  const inlineImages = message.inlineImages;

  const desktopWindow = useDesktopWindow();

  const result = useMemo(() => {
    const inline = new Map((inlineImages || []).map((i) => [i.contentId.toLowerCase(), i]));
    return buildSrcdoc(analysis.annotatedHtml, analysis.css, {
      theme,
      images: loadImages ? 'load' : 'block',
      directImages,
      imageUrl: (u) => (directImages ? labImageUrl(u) : imageProxyUrl(u, buildTicket ?? '')),
      cid: (id) => inlineDataUrl(inline.get(id.toLowerCase())),
      lang: analysis.lang,
      rtl: analysis.rtl,
      // img-src names the app's origin explicitly ('self' inside about:srcdoc is not dependable on WebKit).
      imageOrigin: typeof window !== 'undefined' ? window.location.origin : undefined,
      // On a desktop window the sender's width breakpoints are judged as Gmail web judges them — against a
      // desktop-sized window, not our message pane (a 690 px pane would get the phone layout); on phones,
      // against the frame itself.
      viewport: desktopWindow ? DESKTOP_VIEWPORT : undefined,
    });
  }, [analysis.annotatedHtml, analysis.css, analysis.lang, analysis.rtl, theme, loadImages, directImages, buildTicket, inlineImages, desktopWindow]);
  // Each built document carries its own number, so the frame can tell the new document from the one it
  // replaces (both are about:srcdoc) and set it up as soon as it is interactive.
  const builds = useRef(0);
  const build = useMemo(() => ++builds.current, [result.srcdoc]); // eslint-disable-line react-hooks/exhaustive-deps
  const srcdoc = useMemo(() => result.srcdoc.replace('<html', `<html data-fm-build="${build}"`), [result.srcdoc, build]);

  /**
   * Links (<a> and image-map <area>): opened outside, safely; a warning when text and destination disagree,
   * decided here from what the reader sees and where it goes. The "•••" chip toggles the quoted history.
   */
  const wireClicks = useCallback((doc: Document): void => {
    if (wired.has(doc)) return;
    wired.add(doc);
    doc.documentElement?.setAttribute('data-fm-wired', '');
    const openLink = (e: MouseEvent, target: Element | null): void => {
      const a = target?.closest?.('a[href],area[href]');
      if (!a) return;
      e.preventDefault();
      const href = (a.getAttribute('href') || '').trim();
      if (!/^(https?:|mailto:|tel:|sms:)/i.test(href)) return;
      // innerText: what the reader sees (textContent includes display:none children, a way to hide a "!" from the check)
      const seen = (a as HTMLElement).innerText ?? a.textContent ?? '';
      const shown = (a.localName === 'area' ? a.getAttribute('alt') || '' : seen.trim() || a.querySelector('img[alt]')?.getAttribute('alt') || '').trim();
      const info = linkInfo(shown, href);
      if (info.suspicious) {
        checkedLink.current = a as HTMLElement;
        setConfirm({ href, host: info.realHost, shown: shown.slice(0, 80), display: info.display.slice(0, 300) });
      } else void openExternal(href);
    };
    doc.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      const chip = target?.closest?.('.fm-chip');
      if (chip) {
        e.preventDefault();
        const open = doc.body.classList.toggle('fm-show-quote');
        chip.setAttribute('aria-expanded', open ? 'true' : 'false');
        live.current.doc?.reflow();
        return;
      }
      openLink(e, target);
    });
    // Middle click would open a new tab straight from the sandbox: same path.
    doc.addEventListener('auxclick', (e) => {
      if (e.button === 1) openLink(e, e.target as Element | null);
    });
  }, []);

  const onLoad = useCallback(() => {
    const frame = ref.current;
    const doc = frame?.contentDocument;
    const win = doc?.defaultView;
    if (!frame || !doc?.body || !win) return;
    const holder = live.current;
    if (loaded.has(doc)) {
      holder.doc?.measure();
      return;
    }
    loaded.add(doc);
    wireClicks(doc); // usually done already, as soon as the document was interactive
    holder.doc?.dispose();
    const root = doc.documentElement;
    const body = doc.body;
    let disposed = false;

    // The content decides the height, never the frame's own viewport.
    for (const el of [root, body]) {
      el.style.setProperty('height', 'auto', 'important');
      el.style.setProperty('min-height', '0', 'important');
    }
    if (VIEWPORT_UNIT_TEST.test(srcdoc)) pinViewportUnits(doc, Math.min(1000, Math.max(480, window.innerHeight || 800)));

    // Re-measure: at most once per animation frame.
    let raf = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const schedule = (): void => {
      if (disposed || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    const later = (ms: number): void => {
      timers.push(setTimeout(schedule, ms));
    };
    // Fit wide fixed-width mail by zooming (layout stays exact; text scales like Gmail's app). The width
    // needed is the wider of the scroll width and the fixed-width boxes on screen (a wrapper with
    // overflow:hidden hides them from scrollWidth); zooming reflows percentage layouts, so it is checked
    // again after each step; whatever still does not fit scrolls sideways — never clipped.
    const fixedEls = Array.from(body.querySelectorAll<HTMLElement>('table,img,[width]')).slice(0, MAX_FIT_ELEMENTS);
    const fixedWidth = (): number => {
      let right = 0;
      let left = Infinity;
      const sx = win.scrollX;
      for (const el of fixedEls) {
        if (el.closest('[data-fm-scroll]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        if (r.right + sx > right) right = r.right + sx;
        if (r.left + sx < left) left = r.left + sx;
      }
      // the inset on the left, mirrored on the right (body padding), at most 24 px
      return right > 0 ? Math.ceil(right + Math.min(24, Math.max(0, left))) : 0;
    };
    const setZoom = (z: number): void => {
      if (z >= 0.999) body.style.removeProperty('zoom');
      else body.style.setProperty('zoom', String(Math.floor(z * 1000) / 1000));
    };
    // A wide DATA table (a bounce's "Message Hops", a report) scrolls sideways on its own instead of
    // zooming the whole message down for it — Gmail shows the rest at full size. Only tables that hold
    // under three quarters of the text, have rows of cells and no pictures: not a designed email's layout table.
    const chars = (el: Element): number => (el.textContent || '').replace(/\s+/g, '').length;
    const bodyChars = Math.max(1, chars(body));
    const dataTables = fixedEls.filter((el): el is HTMLTableElement => {
      if (el.tagName !== 'TABLE') return false;
      const rows = (el as HTMLTableElement).rows;
      if (rows.length < 2 || !Array.from(rows).some((r) => r.cells.length >= 3)) return false;
      // no pictures: an image larger than an icon, or one whose size is not given (setup runs before
      // images load, and a blocked image never has a natural size) — a product grid is layout, not data
      if (Array.from(el.querySelectorAll('img')).some((i) => !(parseFloat(i.getAttribute('width') || '') <= 64))) return false;
      return chars(el) < bodyChars * 0.75;
    });
    const scrollWideData = (avail: number): void => {
      // together, the boxed tables stay under three quarters of the text (three 600 px sections of a
      // designed email are its layout: the zoom shows them whole)
      let boxed = Array.from(body.querySelectorAll('[data-fm-scroll]')).reduce((n, b) => n + chars(b), 0);
      for (const t of dataTables) {
        if (t.closest('[data-fm-scroll]')) continue;
        // wider than the frame AND sticking out of its own container (a table inside a layout cell
        // widens the cell: that is the layout's width, which the zoom handles); an inline parent
        // (<font>, <span>) has no width of its own — its block container decides
        const w = t.getBoundingClientRect().width;
        if (w <= avail + 1) continue;
        let parent = t.parentElement;
        while (parent && parent !== body && /^(inline|contents)$/.test(win.getComputedStyle(parent).display)) parent = parent.parentElement;
        if (!parent || w <= parent.clientWidth + 1) continue;
        const c = chars(t);
        if (boxed + c >= bodyChars * 0.75) continue;
        boxed += c;
        const box = doc.createElement('div');
        box.setAttribute('data-fm-scroll', '');
        box.style.cssText = 'overflow-x:auto;max-width:100%;';
        t.parentNode?.insertBefore(box, t);
        box.appendChild(t);
      }
    };
    const fitWidth = (): void => {
      body.style.removeProperty('zoom');
      const avail = root.clientWidth;
      if (avail <= 0) return;
      if (dataTables.length && root.scrollWidth > avail + 1) scrollWideData(avail);
      const need = Math.max(root.scrollWidth, fixedWidth());
      if (need > avail + 1) {
        let z = Math.max(MIN_ZOOM, avail / need);
        setZoom(z);
        // until the zoom converges (each pass a little smaller at least), at most FIT_PASSES more layouts
        for (let pass = 0; pass < FIT_PASSES && z > MIN_ZOOM && root.scrollWidth > avail + 1; pass++) {
          z = Math.max(MIN_ZOOM, Math.min(z - 0.002, (z * avail) / root.scrollWidth));
          setZoom(z);
        }
      }
      // A few pixels left over (a spacer, a rounding) are clipped: the frame never pans for them under a finger.
      root.style.overflowX = root.scrollWidth - avail >= MAX_CLIPPED_OVERFLOW ? 'auto' : 'hidden';
    };
    const sizing = { inFlow: -1, overflow: 0, overflowSteps: 0, t0: 0, changes: 0, held: false, dir: 0, flips: 0, flipT0: 0, peak: 0, settled: false, settledWidth: 0 };
    const unsettle = (): void => {
      sizing.settled = false;
      sizing.dir = 0;
      sizing.flips = 0;
    };
    // An image whose width max-width:100% took down keeps its aspect ratio (its height attribute would
    // otherwise squash it); the base CSS no longer forces height:auto on every image (icons sized by
    // height alone stay that size, as in Gmail).
    const sizedImages = Array.from(body.querySelectorAll<HTMLImageElement>('img[height]')).slice(0, MAX_FIT_ELEMENTS);
    const keepRatio = (): void => {
      for (const img of sizedImages) {
        const w = parseFloat(img.getAttribute('width') || '');
        if (!img.style.height && Number.isFinite(w) && img.clientWidth > 0 && img.clientWidth + 1 < w) img.style.height = 'auto';
      }
    };
    const measure = (): void => {
      if (disposed || frame.contentDocument !== doc || !doc.body) return;
      keepRatio();
      if (theme !== 'native') fitWidth();
      // the app theme reflows instead of zooming; whatever still can't (a wide table, a long URL in <pre>)
      // scrolls sideways — never clipped
      else root.style.overflowX = root.scrollWidth - root.clientWidth >= MAX_CLIPPED_OVERFLOW ? 'auto' : 'hidden';
      // In-flow content: the root's own box (a block formatting context root, so floats and collapsed margins count).
      const rs = win.getComputedStyle(root);
      const inFlow = Math.ceil(root.getBoundingClientRect().height + (parseFloat(rs.marginTop) || 0) + (parseFloat(rs.marginBottom) || 0));
      if (Math.abs(inFlow - sizing.inFlow) > 1) {
        sizing.inFlow = inFlow;
        sizing.overflow = 0;
        sizing.overflowSteps = 0;
      }
      // Content positioned past the end of the flow (absolute): the scroll height, when it goes past the viewport —
      // remembered (no flip-flop when the frame shrinks under it) and bounded (it can follow the frame's height).
      if (root.scrollHeight > root.clientHeight + 1 && root.scrollHeight > sizing.overflow && sizing.overflowSteps < OVERFLOW_STEPS) {
        sizing.overflow = root.scrollHeight;
        sizing.overflowSteps++;
      }
      const scrollbar = root.style.overflowX === 'auto' ? Math.max(0, win.innerHeight - root.clientHeight) : 0;
      const wanted = Math.max(inFlow, sizing.overflow) + scrollbar;
      const capped = wanted > MAX_FRAME_HEIGHT;
      const overflowY = capped ? 'auto' : '';
      if (root.style.overflowY !== overflowY) root.style.overflowY = overflowY;
      let h = Math.min(MAX_FRAME_HEIGHT, wanted);
      if (h <= 0 || h === holder.height) return;
      // Settled after an oscillation: grow only (a new width is a new layout: measured afresh).
      if (sizing.settled && frame.clientWidth !== sizing.settledWidth) unsettle();
      if (sizing.settled && h < holder.height) return;
      const now = performance.now();
      if (now - sizing.t0 > 1000) {
        sizing.t0 = now;
        sizing.changes = 0;
        sizing.held = false;
      }
      if (sizing.changes >= RESIZES_PER_SEC) {
        if (!sizing.held) {
          sizing.held = true;
          later(Math.max(16, 1016 - (now - sizing.t0)));
        }
        return;
      }
      sizing.changes++;
      if (!sizing.settled) {
        if (now - sizing.flipT0 > OSCILLATION_MS) {
          sizing.flipT0 = now;
          sizing.flips = 0;
          sizing.peak = 0;
        }
        const dir = h > holder.height ? 1 : -1;
        if (sizing.dir && dir !== sizing.dir) sizing.flips++;
        sizing.dir = dir;
        sizing.peak = Math.max(sizing.peak, h, holder.height);
        if (sizing.flips >= OSCILLATION_FLIPS) {
          sizing.settled = true;
          sizing.settledWidth = frame.clientWidth; // the frame's own (an inner scrollbar comes and goes with the height)
          h = sizing.peak;
        }
      }
      holder.height = h;
      setHeight(h);
    };

    // Quote chip ("•••", Gmail's trimmed content) before the first quoted block.
    const firstQuote = doc.querySelector('[data-fm-zone="quote"]');
    if (firstQuote && !doc.querySelector('.fm-chip')) {
      const chip = doc.createElement('button');
      chip.className = 'fm-chip';
      chip.type = 'button';
      chip.textContent = '•••';
      chip.title = 'Show trimmed content';
      chip.setAttribute('aria-label', 'Show quoted text');
      chip.setAttribute('aria-expanded', 'false');
      firstQuote.parentNode?.insertBefore(chip, firstQuote);
    }
    // Gestures go on to the thread view (scroll-to-expand), as before.
    if (onVerticalScroll) {
      doc.addEventListener('wheel', (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) onVerticalScroll(e.deltaY);
      }, { passive: true });
      let y0 = 0;
      doc.addEventListener('touchstart', (e) => { y0 = e.touches[0]?.clientY ?? 0; }, { passive: true });
      doc.addEventListener('touchmove', (e) => {
        const dy = (e.touches[0]?.clientY ?? 0) - y0;
        if (Math.abs(dy) > 30) onVerticalScroll(-dy);
      }, { passive: true });
    }
    // cid: images that need an attachment fetch — once per message (kept across rebuilds; image parts only).
    const cidUrl = (cid: string): Promise<string | null> | null => {
      const key = `${message.id}\u0000${cid}`;
      const known = holder.cids.get(key);
      if (known) return known;
      const part = (message.inlineImages || []).find((i) => i.contentId.toLowerCase() === cid) ?? (message.attachments || []).find((a) => (a.contentId || '').toLowerCase() === cid);
      if (!part || !loadAttachment) return null;
      const attachmentId = 'id' in part ? part.id : part.attachmentId;
      const mime = part.mimeType;
      if (!attachmentId || !SAFE_IMAGE_TYPE.test(mime) || (part.size || 0) > MAX_CID_BYTES) return null;
      const pending = loadAttachment(message.id, attachmentId)
        .then((b64) => {
          if (!b64) throw new Error('no data');
          const url = URL.createObjectURL(base64ToBlob(b64, mime));
          holder.urls.push(url);
          return url;
        })
        .catch(() => {
          holder.cids.delete(key); // a later load may try again
          return null;
        });
      holder.cids.set(key, pending);
      return pending;
    };
    for (const img of Array.from(doc.querySelectorAll<HTMLImageElement>('img[data-fm-cid]'))) {
      const url = cidUrl((img.getAttribute('data-fm-cid') || '').toLowerCase());
      void url?.then((u) => {
        if (!u || disposed) return;
        img.src = u;
        img.removeAttribute('data-fm-cid');
      });
    }
    // The email's body background runs under the inset too (no frame of another colour around it): visual.ts
    // moved data-fm-body's inline background onto the frame's body; one the email's own CSS gives it (a class
    // that was on <body>) is moved here — what the inline style set first wins, as it did on the wrapper.
    if (theme !== 'native') {
      const wrap = Array.from(body.children).find((c) => c.hasAttribute('data-fm-body')) as HTMLElement | undefined;
      const cs = wrap ? win.getComputedStyle(wrap) : null;
      const image = !!cs && !!cs.backgroundImage && cs.backgroundImage !== 'none';
      const color = cs ? rgbOf(cs.backgroundColor) : null;
      if (wrap && cs && (image || (color && color[3] > 0))) {
        if (image && !body.style.getPropertyValue('background-image')) {
          for (const p of ['background-image', 'background-size', 'background-position', 'background-repeat', 'background-origin', 'background-clip']) body.style.setProperty(p, cs.getPropertyValue(p));
          body.classList.add('fm-painted');
        }
        if (color && color[3] > 0 && !body.style.getPropertyValue('background-color')) body.style.setProperty('background-color', cs.backgroundColor);
        wrap.style.setProperty('background', 'none', 'important');
      }
    }
    if (theme !== 'paper') fixContrast(doc, theme === 'sender' ? [18, 18, 18, 1] : [19, 19, 22, 1]);
    const extras = doc.createElement('style');
    extras.textContent = frameExtrasCss(theme !== 'paper');
    doc.head?.appendChild(extras);
    // Broken images: a neutral box with the alt text, at the image's intended size (a pixel just goes).
    let unavailableCount = 0;
    setUnavailable(0);
    // A proxied image that failed is asked for again, later (the proxy turns a user's 19th waiting image away
    // with 503 / Retry-After, which an <img> never honours by itself); after PROXY_RETRIES it is broken.
    const proxyPrefix = `${window.location.origin}/api/mail/image?`;
    const retries = new WeakMap<HTMLImageElement, number>();
    const broken = (img: HTMLImageElement): void => {
      if (disposed || !img.isConnected || !img.getAttribute('src') || img.hasAttribute('data-fm-blocked') || img.hasAttribute('data-fm-cid')) return;
      const src = img.getAttribute('src') || '';
      const tries = retries.get(img) ?? 0;
      if (tries < PROXY_RETRIES && src.startsWith(proxyPrefix)) {
        retries.set(img, tries + 1);
        img.addEventListener('load', schedule, { once: true });
        timers.push(
          setTimeout(() => {
            if (!disposed && img.isConnected) img.src = `${src.replace(/&r=\d$/, '')}&r=${tries + 1}`;
          }, (tries + 1) * 2000 + Math.round(Math.random() * 1500)),
        );
        return;
      }
      const w = intendedSize(img, 'width');
      const h = intendedSize(img, 'height');
      const alt = (img.getAttribute('alt') || '').trim();
      if ((w && w <= 3) || (h && h <= 3) || (!alt && (w < 16 || h < 16))) img.remove();
      else {
        const box = doc.createElement('span');
        box.className = 'fm-alt';
        box.setAttribute('role', 'img');
        box.setAttribute('aria-label', alt || 'Image unavailable');
        box.setAttribute('data-fm-broken', '');
        // A small one (a social icon): an empty neutral square, the alt only in aria-label — no clipped glyphs.
        const side = w && w < SMALL_ALT_BOX ? w : !w && h && h < SMALL_ALT_BOX ? h : 0;
        if (side) {
          box.classList.add('fm-alt-sq');
          box.style.width = `${side}px`;
          box.style.height = `${h && w ? Math.min(h, SMALL_ALT_BOX) : side}px`;
        } else {
          box.textContent = alt;
          if (w) box.style.width = `${w}px`;
          if (w && h) box.style.aspectRatio = `${w} / ${h}`;
          else if (h) box.style.height = `${h}px`;
        }
        img.replaceWith(box);
        unavailableCount++;
        setUnavailable(unavailableCount);
      }
      schedule();
    };
    for (const img of Array.from(doc.images)) {
      img.addEventListener('error', () => broken(img));
      if (!img.complete) img.addEventListener('load', schedule, { once: true });
      // the document's load waited for its images: failures already happened (decode() confirms — a sizeless SVG also reads 0)
      else if (img.getAttribute('src') && img.naturalWidth === 0) {
        if (typeof img.decode === 'function') img.decode().catch(() => broken(img));
        else broken(img);
      }
    }
    // The email's own background picture (a gradient, an image) runs under the inset (visual.ts, `fm-painted`).
    // When its first box is an image at the very top (a logo that hangs from the top edge — Mix), it stays
    // flush, as Gmail shows it: no strip of the background above it.
    // Setup runs when the document is interactive, before images have loaded: an image with no size yet
    // decides when it loads.
    const flushTop = (): void => {
      if (disposed || !body.classList.contains('fm-painted')) return;
      const inset = parseFloat(win.getComputedStyle(body).paddingTop) || 0;
      const walker = doc.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(), budget = 400; n && budget-- > 0; n = walker.nextNode()) {
        if (n.nodeType === Node.TEXT_NODE) {
          // visible text first: the inset stays
          if (n.nodeValue?.trim() && n.parentElement?.getClientRects().length) return;
          continue;
        }
        if ((n as Element).localName !== 'img') continue;
        const img = n as HTMLImageElement;
        const r = img.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) {
          if (!img.complete && img.getAttribute('src')) {
            img.addEventListener('load', flushTop, { once: true });
            return;
          }
          continue;
        }
        if (r.top <= inset + 1) body.style.setProperty('padding-top', '0', 'important');
        return;
      }
    };
    flushTop();
    const RO = (win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver ?? ResizeObserver;
    const ro = new RO(schedule);
    ro.observe(root);
    ro.observe(body);
    holder.doc = {
      measure: schedule,
      reflow: () => {
        unsettle();
        schedule();
      },
      dispose: () => {
        disposed = true;
        ro.disconnect();
        if (raf) cancelAnimationFrame(raf);
        for (const t of timers) clearTimeout(t);
      },
    };
    measure();
    later(250);
    later(1200);
  }, [srcdoc, theme, message.id, message.inlineImages, message.attachments, loadAttachment, onVerticalScroll, wireClicks]);

  // Each new document is set up as soon as it is interactive, not at its load event, which waits for every
  // image (seconds on a slow proxy): until then its links would open straight from the sandbox, unchecked,
  // and the frame would stay at its first height (a sliver of the email). Every document seen is wired
  // (once — `wired`); the one this build made is also measured; its load event then only re-measures.
  useLayoutEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    let raf = 0;
    let frames = 0;
    const poll = (): void => {
      raf = 0;
      const doc = frame.contentDocument;
      if (doc && doc.URL !== 'about:blank' && doc.readyState !== 'loading') {
        wireClicks(doc);
        if (doc.documentElement?.getAttribute('data-fm-build') === String(build) && doc.body) {
          if (!loaded.has(doc)) onLoad();
          return;
        }
      }
      if (++frames < WIRE_POLL_FRAMES) raf = requestAnimationFrame(poll);
    };
    raf = requestAnimationFrame(poll);
    return () => {
      if (raf) cancelAnimationFrame(raf);
    };
  }, [srcdoc, build, wireClicks, onLoad]);

  // The frame's own size (rotation, a narrower pane): measure again. Unmount: tear down, free the blobs.
  useEffect(() => {
    const frame = ref.current;
    const holder = live.current;
    if (!frame) return;
    const ro = new ResizeObserver(() => holder.doc?.measure());
    ro.observe(frame);
    return () => {
      ro.disconnect();
      holder.doc?.dispose();
      holder.doc = null;
      for (const url of holder.urls) URL.revokeObjectURL(url);
      holder.urls.length = 0;
      holder.cids.clear();
    };
  }, []);

  // Designed mail on a phone: full-bleed, out of the thread's indentation and the card padding (the sender
  // row stays above). Applied to the DOM before paint; conversational mail keeps the card layout. Inside a
  // message card that declares itself the bleed host (`data-fm-bleed-host`), the whole card bleeds and is
  // marked `data-bleed` — its chrome (background, padding, border) goes (globals.css), so its calendar card,
  // the frame and its Copy / Listen bar share one left edge instead of the card's box showing behind the paper.
  const bleed = theme !== 'native';
  useLayoutEffect(() => {
    const own = outerRef.current;
    if (!own) return;
    const el = own.closest<HTMLElement>('[data-fm-bleed-host]') ?? own;
    const apply = (): void => {
      const box = bleed ? bleedBox(el) : null;
      const left = box ? `${box.left}px` : '';
      const width = box ? `${box.width}px` : '';
      if (el.style.marginLeft !== left) el.style.marginLeft = left;
      if (el.style.width !== width) el.style.width = width;
      if (el.hasAttribute('data-bleed') !== !!box) el.toggleAttribute('data-bleed', !!box);
    };
    apply();
    if (!bleed) return;
    const ro = new ResizeObserver(apply);
    if (el.parentElement) ro.observe(el.parentElement);
    window.addEventListener('resize', apply);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', apply);
      el.style.marginLeft = '';
      el.style.width = '';
      el.removeAttribute('data-bleed');
    };
  }, [bleed]);

  const paper = theme === 'paper';
  const setTheme = (t: FrameTheme): void => {
    rememberTheme(message.id, t);
    setUserTheme(t);
  };

  return (
    <div ref={outerRef} className={`fm-email ${className ?? ''}`} data-theme={theme} style={{ position: 'relative' }}>
      {(result.blockedImages > 0 || analysis.style === 'designed' || unavailable > 0) && (
        <div className="flex items-center gap-2 mb-2" style={{ fontSize: 12, color: 'var(--text-muted, rgba(255,255,255,.5))' }}>
          {result.blockedImages > 0 && (
            <button type="button" onClick={() => setShowImages(true)} className="px-2 py-0.5 rounded-md" style={{ background: 'rgba(255,255,255,.08)' }} data-testid="fm-show-images">
              {proxyReady ? `Show ${result.blockedImages} image${result.blockedImages === 1 ? '' : 's'}` : 'Loading images…'}
            </button>
          )}
          {unavailable > 0 && (
            <span data-testid="fm-images-unavailable">
              {unavailable} image{unavailable === 1 ? '' : 's'} unavailable
            </span>
          )}
          {analysis.style === 'designed' && (
            <button type="button" onClick={() => setTheme(theme === 'paper' ? darkThemeFor(analysis) : 'paper')} className="px-2 py-0.5 rounded-md ml-auto" style={{ background: 'rgba(255,255,255,.06)' }} aria-pressed={theme !== 'paper'} data-testid="fm-dark-toggle">
              {theme === 'paper' ? 'Dark' : 'Original colors'}
            </button>
          )}
        </div>
      )}
      <iframe
        ref={ref}
        title="Email content"
        srcDoc={srcdoc}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        onLoad={onLoad}
        className="w-full border-0 block"
        style={{ height, background: paper ? '#ffffff' : 'transparent', borderRadius: paper ? 10 : 0, colorScheme: theme === 'native' || theme === 'recolor' ? 'dark' : theme === 'sender' ? 'dark' : 'light' }}
        data-testid="fm-email-frame"
      />
      {confirm && (
        <LinkCheck
          check={confirm}
          onCancel={closeConfirm}
          returnFocus={refocusLink}
          onOpen={() => {
            const href = confirm.href;
            setConfirm(null);
            void openExternal(href);
          }}
        />
      )}
    </div>
  );
}
