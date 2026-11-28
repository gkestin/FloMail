'use client';

/**
 * One HTML email, isolated (docs/RENDERING.md §7): a sandboxed srcdoc iframe — no scripts at all
 * (no allow-scripts), allow-same-origin only so this component can size the frame, wire links and
 * expand quotes from the outside; CSP default-src 'none' inside. The email's own CSS applies to the
 * email only (each message its own document — no cross-message "Kobold letter" CSS).
 *
 * Fit: responsive mail fits by itself (its @media rules see the frame width); fixed-width mail wider
 * than the frame is zoomed down to fit (floor 0.55, then it scrolls sideways) — Gmail app style.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EmailMessage } from '@/types';
import type { HtmlAnalysis } from '@/lib/mail/html';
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

function rgbOf(c: string): [number, number, number, number] | null {
  const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
  return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
}
function lum([r, g, b]: [number, number, number, number]): number {
  const ch = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

/**
 * Safety net for dark themes (docs/RENDERING.md §7.3): text whose computed colour has < 3:1 contrast with
 * the background it actually sits on (nearest opaque ancestor; skipped over background images) is lifted
 * or lowered until it reads. Senders' own dark styles are often partial (they rely on Apple's or Outlook's
 * own inversion for the rest).
 */
function fixContrast(doc: Document, surface: [number, number, number, number]): number {
  const win = doc.defaultView;
  if (!win) return 0;
  let fixed = 0;
  const seen = new Set<Element>();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  let budget = 3000;
  while ((n = walker.nextNode()) && budget-- > 0) {
    if (!n.nodeValue || !n.nodeValue.trim()) continue;
    const el = n.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    const cs = win.getComputedStyle(el);
    const fg = rgbOf(cs.color);
    if (!fg) continue;
    let bg: [number, number, number, number] | null = null;
    for (let e: Element | null = el; e && e !== doc.documentElement; e = e.parentElement) {
      const s2 = win.getComputedStyle(e);
      if (s2.backgroundImage && s2.backgroundImage !== 'none') {
        bg = null;
        break;
      }
      const b = rgbOf(s2.backgroundColor);
      if (b && b[3] > 0.5) {
        bg = b;
        break;
      }
      if (e.tagName === 'BODY') bg = surface;
    }
    if (!bg) continue;
    const lf = lum(fg);
    const lb = lum(bg);
    if ((Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05) >= 3) continue;
    (el as HTMLElement).style.setProperty('color', lb < 0.4 ? '#e6e6e8' : '#1a1a1a', 'important');
    fixed++;
  }
  return fixed;
}
const remembered = new Map<string, FrameTheme>();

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

export function EmailFrame({ message, analysis, loadAttachment, directImages: direct, theme: forced, askForImages, className, onVerticalScroll }: EmailFrameProps) {
  const directImages = direct ?? labDirectImages();
  const ref = useRef<HTMLIFrameElement>(null);
  const [userTheme, setUserTheme] = useState<FrameTheme | null>(() => remembered.get(message.id) ?? null);
  const [showImages, setShowImages] = useState(!askForImages);
  const [confirm, setConfirm] = useState<{ href: string; host: string; shown: string } | null>(null);
  const [height, setHeight] = useState(120);
  const ticket = useImageTicket(!directImages);
  const auto = themeFor(analysis);
  const theme = forced ?? userTheme ?? auto;
  const proxyReady = directImages || !!ticket;

  const result = useMemo(() => {
    const inline = new Map((message.inlineImages || []).map((i) => [i.contentId.toLowerCase(), i]));
    return buildSrcdoc(analysis.annotatedHtml, analysis.css, {
      theme,
      images: showImages && proxyReady ? 'load' : 'block',
      directImages,
      imageUrl: (u) => (directImages ? labImageUrl(u) : imageProxyUrl(u, ticket as string)),
      cid: (id) => {
        const hit = inline.get(id.toLowerCase());
        return hit?.data ? `data:${hit.mimeType};base64,${hit.data}` : null;
      },
      lang: analysis.lang,
      rtl: analysis.rtl,
    });
  }, [analysis, theme, showImages, proxyReady, directImages, ticket, message.inlineImages]);

  const measure = useCallback(() => {
    const frame = ref.current;
    const doc = frame?.contentDocument;
    if (!frame || !doc?.body) return;
    const body = doc.body;
    const width = frame.clientWidth;
    // Fit wide fixed-width mail by zooming (layout stays exact; text scales like Gmail's app).
    if (theme !== 'native') {
      body.style.removeProperty('zoom');
      const content = Math.max(doc.documentElement.scrollWidth, body.scrollWidth);
      if (content > width + 2 && width > 0) {
        const z = Math.max(MIN_ZOOM, width / content);
        body.style.setProperty('zoom', String(Math.floor(z * 1000) / 1000));
        doc.documentElement.style.overflowX = z === MIN_ZOOM ? 'auto' : 'hidden';
      } else doc.documentElement.style.overflowX = 'hidden';
    }
    const h = Math.ceil(Math.max(doc.documentElement.scrollHeight, body.getBoundingClientRect().height));
    if (h > 0) setHeight(h);
  }, [theme]);

  const onLoad = useCallback(() => {
    const frame = ref.current;
    const doc = frame?.contentDocument;
    if (!frame || !doc?.body) return;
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
    // Links: real destination on hover (title), safe open, a warning when text and target disagree.
    doc.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      const chip = target?.closest?.('.fm-chip');
      if (chip) {
        e.preventDefault();
        const open = doc.body.classList.toggle('fm-show-quote');
        chip.setAttribute('aria-expanded', open ? 'true' : 'false');
        requestAnimationFrame(measure);
        return;
      }
      const a = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href') || '';
      if (!/^(https?:|mailto:|tel:|sms:)/i.test(href)) return;
      const host = a.getAttribute('data-fm-suspicious');
      if (host) setConfirm({ href, host, shown: (a.textContent || '').trim().slice(0, 80) });
      else void openExternal(href);
    });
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
    // cid: images that need an attachment fetch.
    const pending = Array.from(doc.querySelectorAll<HTMLImageElement>('img[data-fm-cid]'));
    for (const img of pending) {
      const id = (img.getAttribute('data-fm-cid') || '').toLowerCase();
      const ref2 = (message.inlineImages || []).find((i) => i.contentId.toLowerCase() === id) ?? (message.attachments || []).find((a) => (a.contentId || '').toLowerCase() === id);
      const attachmentId = ref2 && ('attachmentId' in ref2 ? ref2.attachmentId : (ref2 as { id?: string }).id);
      const mime = (ref2 as { mimeType?: string } | undefined)?.mimeType || 'image/png';
      if (!attachmentId || !loadAttachment) continue;
      void loadAttachment(message.id, attachmentId).then((b64) => {
        if (!b64) return;
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        img.src = URL.createObjectURL(new Blob([bytes], { type: mime }));
        img.removeAttribute('data-fm-cid');
      }).catch(() => undefined);
    }
    if (theme !== 'paper') fixContrast(doc, theme === 'sender' ? [18, 18, 18, 1] : [19, 19, 22, 1]);
    for (const img of Array.from(doc.images)) if (!img.complete) img.addEventListener('load', () => measure(), { once: true });
    measure();
    const ro = new ResizeObserver(() => measure());
    ro.observe(doc.body);
    (frame as unknown as { _ro?: ResizeObserver })._ro?.disconnect();
    (frame as unknown as { _ro?: ResizeObserver })._ro = ro;
    setTimeout(measure, 250);
    setTimeout(measure, 1200);
  }, [measure, message.id, message.inlineImages, message.attachments, loadAttachment, onVerticalScroll, theme]);

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(frame);
    return () => {
      ro.disconnect();
      (frame as unknown as { _ro?: ResizeObserver })._ro?.disconnect();
    };
  }, [measure]);

  const paper = theme === 'paper';
  const setTheme = (t: FrameTheme): void => {
    remembered.set(message.id, t);
    setUserTheme(t);
  };

  return (
    <div className={`fm-email ${className ?? ''}`} data-theme={theme} style={{ position: 'relative' }}>
      {(result.blockedImages > 0 || analysis.style === 'designed') && (
        <div className="flex items-center gap-2 mb-2" style={{ fontSize: 12, color: 'var(--text-muted, rgba(255,255,255,.5))' }}>
          {result.blockedImages > 0 && (
            <button type="button" onClick={() => setShowImages(true)} className="px-2 py-0.5 rounded-md" style={{ background: 'rgba(255,255,255,.08)' }} data-testid="fm-show-images">
              {proxyReady ? `Show ${result.blockedImages} image${result.blockedImages === 1 ? '' : 's'}` : 'Loading images…'}
            </button>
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
        srcDoc={result.srcdoc}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        onLoad={onLoad}
        className="w-full border-0 block"
        style={{ height, background: paper ? '#ffffff' : 'transparent', borderRadius: paper ? 10 : 0, colorScheme: theme === 'native' || theme === 'recolor' ? 'dark' : theme === 'sender' ? 'dark' : 'light' }}
        data-testid="fm-email-frame"
      />
      {confirm && (
        <div role="dialog" aria-label="Check this link" className="mt-2 p-3 rounded-lg" style={{ background: 'rgba(239,68,68,.12)', border: '1px solid rgba(239,68,68,.35)', fontSize: 13 }}>
          <div style={{ color: 'rgba(255,255,255,.9)' }}>
            This link says <b>{confirm.shown}</b> but goes to <b>{confirm.host}</b>.
          </div>
          <div className="flex gap-2 mt-2">
            <button type="button" className="px-3 py-1 rounded-md" style={{ background: 'rgba(255,255,255,.1)' }} onClick={() => setConfirm(null)}>
              Cancel
            </button>
            <button type="button" className="px-3 py-1 rounded-md" style={{ background: 'rgba(239,68,68,.35)' }} onClick={() => { const href = confirm.href; setConfirm(null); void openExternal(href); }}>
              Open {confirm.host}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
