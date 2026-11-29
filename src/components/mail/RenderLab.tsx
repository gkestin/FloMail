'use client';

/**
 * Render lab UI (dev only — see src/app/dev/render-lab/page.tsx, docs/RENDERING.md §9).
 *
 * URL: ?id=fx:06-newsletter-layout | <threadId>   &w=390|1280   &theme=auto|native|paper|sender|recolor
 *      &solo=thread|card|reading|script|gmail      (one pane, for the batch screenshot script)
 * window.__fmLab = { ready, id, plan, doc } once a message is rendered (Playwright waits on it).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { EmailMessage, EmailThread } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import { authedFetch } from '@/lib/api-client';
import { parseGmailMessage } from '@/lib/mail/gmail-message';
import { emlToGmailMessage } from '@/lib/mail/eml';
import { bytesToBase64, base64UrlToBytes, header as partHeader, type GmailPart } from '@/lib/mail/mime';
import { analyzeMessage } from '@/lib/mail/analyze';
import { buildReadPlan } from '@/lib/agent/read-plan';
import { toSpeech } from '@/lib/voice/text';
import type { FrameTheme } from '@/lib/mail/visual';
import { ProfessionalEmailRenderer } from '@/components/ProfessionalEmailRenderer';
import { setLabDirectImages, setLabImageMapper } from './image-ticket';
import { CardPreview, ReadingPreview } from '@/components/voice/focus/LabPreview';

interface ListItem {
  id: string;
  label: string;
  sub?: string;
}

interface Loaded {
  id: string;
  thread: EmailThread;
  rawParts: Map<string, string>; // attachmentId → base64 (from the .eml)
  references: string[];
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function walkParts(p: GmailPart, fn: (p: GmailPart) => void): void {
  fn(p);
  for (const c of p.parts || []) walkParts(c, fn);
}

function toThread(id: string, msgs: { gmail: unknown; raw: string | null }[]): { thread: EmailThread; rawParts: Map<string, string> } {
  const messages: EmailMessage[] = [];
  const rawParts = new Map<string, string>();
  for (const [i, m] of msgs.entries()) {
    const fromRaw = m.raw ? emlToGmailMessage(b64ToBytes(m.raw), `${id}-${i}`) : null;
    const gmail = (m.gmail as { id: string; payload: GmailPart } | null) ?? (fromRaw ? { ...fromRaw, id: `${id}-${i}`, threadId: id } : null);
    if (!gmail) continue;
    const parsed = parseGmailMessage(gmail);
    // what fetchThread's loadCalendarParts does in the app: the ICS Gmail didn't inline, from the raw message
    if (parsed.calendarAttachmentId && !parsed.calendar && fromRaw) {
      const cal = parseGmailMessage({ ...fromRaw, id: parsed.id });
      if (cal.calendar) parsed.calendar = cal.calendar;
    }
    messages.push(parsed);
    // cid / attachment bytes: from the raw message, matched by Content-ID (or by our own synthetic ids)
    if (fromRaw) {
      const byCid = new Map<string, string>();
      walkParts(fromRaw.payload, (p) => {
        const cid = partHeader(p, 'Content-ID').replace(/^<|>$/g, '').toLowerCase();
        if (cid && p.body?.data) byCid.set(cid, bytesToBase64(base64UrlToBytes(p.body.data)));
        if (p.body?.attachmentId && p.body.data) rawParts.set(p.body.attachmentId, bytesToBase64(base64UrlToBytes(p.body.data)));
      });
      walkParts(gmail.payload, (p) => {
        const cid = partHeader(p, 'Content-ID').replace(/^<|>$/g, '').toLowerCase();
        if (cid && p.body?.attachmentId && byCid.has(cid)) rawParts.set(p.body.attachmentId, byCid.get(cid)!);
      });
    }
  }
  const last = messages[messages.length - 1];
  return {
    thread: {
      id,
      messages,
      subject: last?.subject || '(no subject)',
      snippet: last?.snippet || '',
      lastMessageDate: last?.date || '',
      participants: [],
      isRead: true,
      labels: ['INBOX'],
    },
    rawParts,
  };
}

function RefImage({ id, name, api }: { id: string; name: string; api: (url: string) => Promise<Response> }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    void api(`/api/dev/render-corpus?id=${encodeURIComponent(id)}&file=${encodeURIComponent(name)}`).then(async (r) => {
      if (!r.ok) return;
      url = URL.createObjectURL(await r.blob());
      setSrc(url);
    });
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, name, api]);
  // eslint-disable-next-line @next/next/no-img-element
  return src ? <img src={src} alt={name} style={{ width: '100%', borderRadius: 8, marginBottom: 8 }} /> : null;
}

function Script({ thread }: { thread: EmailThread }) {
  const plan = useMemo(() => buildReadPlan(thread, { tz: Intl.DateTimeFormat().resolvedOptions().timeZone }), [thread]);
  const last = thread.messages[thread.messages.length - 1];
  const doc = useMemo(() => (last ? analyzeMessage(last) : null), [last]);
  return (
    <div style={{ fontSize: 13, lineHeight: 1.5, color: 'rgba(255,255,255,.88)' }} data-testid="lab-script">
      <div style={{ color: 'rgba(255,255,255,.5)', marginBottom: 8 }}>
        {plan.words} words · style {doc?.style} · trackers {doc?.trackers} · remote images {doc?.remoteImages} · hash {plan.hash}
      </div>
      {plan.messages.map((m) =>
        m.blocks.map((b, bi) => (
          <div key={`${m.messageId}-${bi}`} style={{ margin: '0 0 8px' }}>
            <span style={{ color: '#22d3ee', fontSize: 11, textTransform: 'uppercase', marginRight: 6 }}>{b.kind}</span>
            {b.sentences.map((s, si) => {
              const spoken = toSpeech(s);
              return (
                <span key={si}>
                  {s}
                  {spoken !== s && <span style={{ color: '#fbbf24' }}> ⟶ “{spoken}”</span>}{' '}
                </span>
              );
            })}
          </div>
        )),
      )}
      <div style={{ marginTop: 16, color: 'rgba(255,255,255,.45)' }}>
        <div style={{ fontWeight: 600, marginBottom: 4 }}>Not spoken</div>
        {doc?.blocks
          .filter((b) => b.zone !== 'body' && b.zone !== 'forward')
          .map((b, i) => (
            <div key={i} style={{ textDecoration: 'line-through', textDecorationColor: 'rgba(255,255,255,.25)' }}>
              <span style={{ fontSize: 11, textTransform: 'uppercase', marginRight: 6 }}>{b.zone}</span>
              {b.text.replace(/\s+/g, ' ').slice(0, 160)}
            </div>
          ))}
        {doc?.preheader && <div><span style={{ fontSize: 11, textTransform: 'uppercase', marginRight: 6 }}>preheader</span>{doc.preheader.slice(0, 160)}</div>}
      </div>
    </div>
  );
}

/** `query` comes from the page's searchParams, so the server and the client render the same tree. */
export function RenderLab({ query = {} }: { query?: Record<string, string> }) {
  const { user } = useAuth();
  const params = new URLSearchParams(query);
  const [items, setItems] = useState<ListItem[]>([]);
  const [signedIn, setSignedIn] = useState(false);
  const [id, setId] = useState<string | null>(params.get('id'));
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [status, setStatus] = useState('');
  const [filter, setFilter] = useState('');
  const [width, setWidth] = useState(parseInt(params.get('w') || '390', 10));
  const [theme, setTheme] = useState<'auto' | FrameTheme>((params.get('theme') as FrameTheme) || 'auto');
  const solo = params.get('solo');
  const token = params.get('token');

  const [imagesReady, setImagesReady] = useState(!token);
  useEffect(() => {
    setLabDirectImages(true);
    // Leaving the lab (in-app navigation): its module globals go back — remote images through the proxy again.
    let alive = true;
    const reset = (): void => {
      alive = false;
      setLabDirectImages(false);
      setLabImageMapper((u) => u);
    };
    // Batch runs (no network for remote images): map originals to the corpus image cache.
    if (!token) return reset;
    void fetch(`/api/dev/render-corpus?images=1&token=${token}`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((map: Record<string, string>) => {
        if (alive) setLabImageMapper((u) => (map[u] ? `/api/dev/render-corpus?img=${map[u]}&token=${token}` : u));
      })
      .finally(() => setImagesReady(true));
    return reset;
  }, [token]);

  const api = useCallback(
    async (url: string, init: RequestInit = {}): Promise<Response> => {
      if (token) return fetch(url, { ...init, headers: { ...(init.headers || {}), 'x-render-lab-token': token } });
      if (user) return authedFetch(url, init);
      return fetch(url, init);
    },
    [user, token],
  );

  const [listVersion, setListVersion] = useState(0);
  useEffect(() => {
    let alive = true;
    void api('/api/dev/render-corpus')
      .then((res) => res.json() as Promise<{ fixtures: string[]; corpus: { id: string; subject: string; from: string; date: string; messages: number }[]; signedIn: boolean }>)
      .then((data) => {
        if (!alive) return;
        setSignedIn(data.signedIn);
        setItems([
          ...data.fixtures.map((f) => ({ id: `fx:${f}`, label: f, sub: 'synthetic fixture' })),
          ...data.corpus.map((c) => ({ id: c.id, label: c.subject || '(no subject)', sub: `${c.from.replace(/<.*>/, '').trim()} · ${c.messages} msg` })),
        ]);
      });
    return () => {
      alive = false;
    };
  }, [api, listVersion]);

  useEffect(() => {
    if (!id || !imagesReady) return;
    let alive = true;
    (window as unknown as { __fmLab?: unknown }).__fmLab = { ready: false, id };
    void (async () => {
      const res = await api(`/api/dev/render-corpus?id=${encodeURIComponent(id)}`);
      if (!res.ok) {
        setStatus(`Could not load ${id}: ${res.status}`);
        return;
      }
      const data = (await res.json()) as { raw?: string[]; messages?: { gmail: unknown; raw: string | null }[]; references?: string[] };
      const msgs = data.messages ?? (data.raw || []).map((raw) => ({ gmail: null, raw }));
      const { thread, rawParts } = toThread(id.replace(/^fx:/, 'fx-'), msgs);
      if (!alive) return;
      setLoaded({ id, thread, rawParts, references: data.references || [] });
      const last = thread.messages[thread.messages.length - 1];
      (window as unknown as { __fmLab?: unknown }).__fmLab = { ready: true, id, plan: buildReadPlan(thread, { tz: Intl.DateTimeFormat().resolvedOptions().timeZone }), doc: last ? analyzeMessage(last) : null };
    })();
    return () => {
      alive = false;
    };
  }, [id, api, imagesReady]);

  const select = (next: string): void => {
    setId(next);
    const u = new URL(window.location.href);
    u.searchParams.set('id', next);
    window.history.replaceState(null, '', u.toString());
  };

  const runImport = async (): Promise<void> => {
    setStatus('Importing the label (read-only)…');
    const res = await api('/api/dev/render-corpus', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'import' }) });
    const data = await res.json();
    setStatus(res.ok ? `Imported ${data.messages} messages in ${data.threads} threads (${data.written} new).` : `Import failed: ${data.error}`);
    setListVersion((n) => n + 1);
  };

  const loadAttachment = useCallback(async (_mid: string, attachmentId: string) => loaded?.rawParts.get(attachmentId) ?? null, [loaded]);
  const frameTheme = theme === 'auto' ? undefined : theme;
  const shown = items.filter((i) => !filter || `${i.label} ${i.sub}`.toLowerCase().includes(filter.toLowerCase()));

  const phone = width < 640;
  const threadPane = loaded && (
    // Production's geometry: the thread's px-4 around the message, the header indented (pl-11) and, on a
    // phone, the body at the 16 px margin (ThreadPreview); the real message card with its Copy / Listen bar
    // (ProfessionalEmailRenderer); this pane as the viewport (data-fm-viewport) so designed mail goes
    // full-bleed on a phone width exactly as in the app.
    <div style={{ width, background: '#0a0a0b', padding: '12px 16px', boxSizing: 'border-box' }} data-testid="lab-thread" data-fm-viewport="">
      {loaded.thread.messages.map((m) => (
        <div key={m.id} style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 13, color: 'rgba(255,255,255,.7)', margin: '0 4px 6px' }}>
            <b style={{ color: 'rgba(255,255,255,.92)' }}>{m.from?.name || m.from?.email}</b> · {m.date}
          </div>
          <div style={{ marginLeft: phone ? 0 : 44 }}>
            <ProfessionalEmailRenderer message={m} bodyProps={{ loadAttachment, theme: frameTheme, directImages: true }} />
          </div>
          {m.attachments?.some((a) => !a.inline) ? <div style={{ fontSize: 12, color: 'rgba(255,255,255,.5)', margin: '6px 4px' }}>📎 {m.attachments.filter((a) => !a.inline).map((a) => a.filename).join(', ')}</div> : null}
        </div>
      ))}
    </div>
  );
  const cardPane = loaded && (
    <div style={{ width: Math.min(width, 430) }}>
      <CardPreview thread={loaded.thread} height={760} directImages />
    </div>
  );
  const readingPane = loaded && (
    <div style={{ width: Math.min(width, 430) }}>
      <ReadingPreview thread={loaded.thread} height={760} directImages />
    </div>
  );
  const scriptPane = loaded && (
    <div style={{ width: Math.max(360, Math.min(width, 520)), background: '#111', padding: 12, borderRadius: 12 }}>
      <Script thread={loaded.thread} />
    </div>
  );
  const gmailPane = loaded && loaded.references.length > 0 && (
    <div style={{ width: Math.min(width, 640) }} data-testid="lab-gmail">
      {loaded.references.map((r) => (
        <RefImage key={r} id={loaded.id} name={r} api={api} />
      ))}
    </div>
  );

  if (solo) {
    const pane = { thread: threadPane, card: cardPane, reading: readingPane, script: scriptPane, gmail: gmailPane }[solo] ?? null;
    return <div style={{ background: '#0a0a0b', minHeight: '100vh', display: 'inline-block' }} data-testid="lab-solo">{pane}</div>;
  }

  return (
    <div style={{ display: 'flex', height: '100vh', background: '#0a0a0b', color: 'rgba(255,255,255,.9)', fontFamily: 'system-ui, sans-serif' }}>
      <aside style={{ width: 280, borderRight: '1px solid #222', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: 10, borderBottom: '1px solid #222' }}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Render lab</div>
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" style={{ width: '100%', background: '#161616', border: '1px solid #333', borderRadius: 6, padding: '4px 8px', color: 'inherit' }} />
          <div style={{ fontSize: 12, color: 'rgba(255,255,255,.5)', marginTop: 6 }}>
            {signedIn ? 'Signed in — corpus visible' : 'Not signed in — fixtures only'}
            {signedIn && (
              <button onClick={() => void runImport()} style={{ marginLeft: 8, padding: '2px 8px', borderRadius: 6, background: '#1f3a44' }} data-testid="lab-import">
                Import label
              </button>
            )}
          </div>
          {status && <div style={{ fontSize: 12, color: '#fbbf24', marginTop: 4 }}>{status}</div>}
        </div>
        <div style={{ overflowY: 'auto', flex: 1 }}>
          {shown.map((i) => (
            <button key={i.id} onClick={() => select(i.id)} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', borderBottom: '1px solid #1a1a1a', background: i.id === id ? '#1d2b30' : 'transparent' }}>
              <div style={{ fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{i.label}</div>
              <div style={{ fontSize: 11, color: 'rgba(255,255,255,.45)' }}>{i.sub}</div>
            </button>
          ))}
        </div>
      </aside>
      <main style={{ flex: 1, overflow: 'auto' }}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', padding: 10, borderBottom: '1px solid #222', fontSize: 13 }}>
          Width
          <select value={width} onChange={(e) => setWidth(parseInt(e.target.value, 10))} style={{ background: '#161616' }}>
            <option value={390}>390 (phone)</option>
            <option value={600}>600</option>
            <option value={900}>900 (desktop pane)</option>
          </select>
          Email theme
          <select value={theme} onChange={(e) => setTheme(e.target.value as 'auto' | FrameTheme)} style={{ background: '#161616' }}>
            <option value="auto">auto</option>
            <option value="native">native (dark)</option>
            <option value="paper">paper (light)</option>
            <option value="sender">sender dark</option>
            <option value="recolor">recolor (dark)</option>
          </select>
          {loaded && <span style={{ color: 'rgba(255,255,255,.5)' }}>{loaded.thread.subject}</span>}
        </div>
        {loaded ? (
          <div style={{ display: 'flex', gap: 16, padding: 12, alignItems: 'flex-start' }}>
            {gmailPane && <section><h3 style={{ fontSize: 12, color: '#888', margin: '0 0 6px' }}>Gmail</h3>{gmailPane}</section>}
            <section><h3 style={{ fontSize: 12, color: '#888', margin: '0 0 6px' }}>Thread view</h3>{threadPane}</section>
            <section><h3 style={{ fontSize: 12, color: '#888', margin: '0 0 6px' }}>Voice card</h3>{cardPane}</section>
            <section><h3 style={{ fontSize: 12, color: '#888', margin: '0 0 6px' }}>Reading view</h3>{readingPane}</section>
            <section><h3 style={{ fontSize: 12, color: '#888', margin: '0 0 6px' }}>Spoken script</h3>{scriptPane}</section>
          </div>
        ) : (
          <div style={{ padding: 24, color: '#888' }}>Pick a message.</div>
        )}
      </main>
    </div>
  );
}
