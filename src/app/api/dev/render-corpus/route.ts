/**
 * Render-lab corpus (docs/RENDERING.md §9). DEVELOPMENT ONLY: 404 whenever NODE_ENV is 'production' —
 * no override (the corpus is real mail; next.config.ts also keeps it out of the build's file tracing).
 *
 *   GET                       list: synthetic fixtures + the local corpus (.render-corpus/, git-ignored)
 *   GET  ?id=fx:<name>        one fixture as Gmail-shaped messages (+ raw .eml)
 *   GET  ?id=<threadId>       one corpus thread: Gmail `format=full` messages + raw .eml + reference images
 *   GET  ?id=…&file=<name>    a file of a corpus thread (reference screenshots)
 *   POST {action:'import'}    READ-ONLY export of ONE Gmail label (flomail-read-in-chrome):
 *                             users.messages.list q=label:… → users.messages.get format=raw / format=full.
 *                             No modify, send, label or trash call exists in this file.
 *   POST {action:'reference'} save a Gmail reference screenshot (PNG) for a thread
 *
 * Real mail is only served to a signed-in user (Firebase ID token), or to the batch screenshot script
 * holding RENDER_LAB_LOCAL_TOKEN (set only in the environment of a local run). Fixtures are synthetic.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const LABEL = 'flomail-read-in-chrome';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const ROOT = process.cwd();
const CORPUS = path.join(ROOT, '.render-corpus');
const FIXTURES = path.join(ROOT, 'scripts', 'render', 'fixtures', 'eml');
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_FILE = /^[A-Za-z0-9_.-]{1,80}$/;

function notFound(): Response {
  return new Response('Not found', { status: 404 });
}

function devOnly(): boolean {
  return process.env.NODE_ENV !== 'production';
}

async function authorize(req: NextRequest): Promise<{ uid?: string } | null> {
  const local = process.env.RENDER_LAB_LOCAL_TOKEN;
  if (local && req.headers.get('x-render-lab-token') === local) return {};
  try {
    const { requireUser } = await import('@/lib/server/auth');
    const user = await requireUser(req);
    return { uid: user.uid };
  } catch {
    return null;
  }
}

function listCorpus(): { id: string; subject: string; from: string; date: string; messages: number; references: string[] }[] {
  if (!fs.existsSync(CORPUS)) return [];
  const out = [];
  for (const id of fs.readdirSync(CORPUS)) {
    if (!SAFE_ID.test(id)) continue;
    const meta = path.join(CORPUS, id, 'meta.json');
    if (!fs.existsSync(meta)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
      const references = fs.readdirSync(path.join(CORPUS, id)).filter((f) => /\.(png|jpe?g)$/.test(f));
      out.push({ id, subject: m.subject || '', from: m.from || '', date: m.date || '', messages: m.messages || 0, references });
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
}

export async function GET(req: NextRequest): Promise<Response> {
  if (!devOnly()) return notFound();
  // Cached corpus images (scripts/render/fetch-images.mjs): the batch script's <img> requests carry the
  // local token in the query (an <img> cannot send headers); signed-in users load the originals.
  const img = req.nextUrl.searchParams.get('img');
  if (img || req.nextUrl.searchParams.get('images')) {
    const local = process.env.RENDER_LAB_LOCAL_TOKEN;
    const ok = (local && req.nextUrl.searchParams.get('token') === local) || !!(await authorize(req));
    if (!ok) return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (!img) {
      const p = path.join(CORPUS, '_images.json');
      const map = fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, string>) : {};
      const have = fs.existsSync(path.join(CORPUS, '_img')) ? new Set(fs.readdirSync(path.join(CORPUS, '_img'))) : new Set<string>();
      return Response.json(Object.fromEntries(Object.entries(map).filter(([h]) => have.has(h)).map(([h, u]) => [u, h])));
    }
    if (!/^[0-9a-f]{16}$/.test(img)) return notFound();
    const file = path.join(CORPUS, '_img', img);
    if (!fs.existsSync(file)) return notFound();
    const type = fs.existsSync(`${file}.type`) ? fs.readFileSync(`${file}.type`, 'utf8').trim() : 'application/octet-stream';
    return new Response(fs.readFileSync(file), { headers: { 'content-type': /^image\//.test(type) ? type : 'application/octet-stream', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" } });
  }
  const id = req.nextUrl.searchParams.get('id');
  const file = req.nextUrl.searchParams.get('file');
  const fixtures = fs.existsSync(FIXTURES) ? fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.eml')).sort() : [];
  if (!id) {
    const authed = await authorize(req);
    return Response.json({ fixtures: fixtures.map((f) => f.replace(/\.eml$/, '')), corpus: authed ? listCorpus() : [], signedIn: !!authed });
  }
  if (id.startsWith('fx:')) {
    const name = id.slice(3);
    if (!fixtures.includes(`${name}.eml`)) return notFound();
    const raw = fs.readFileSync(path.join(FIXTURES, `${name}.eml`)).toString('base64');
    return Response.json({ id, raw: [raw] });
  }
  if (!SAFE_ID.test(id)) return notFound();
  const authed = await authorize(req);
  if (!authed) return Response.json({ error: 'Sign in to view the corpus' }, { status: 401 });
  const dir = path.join(CORPUS, id);
  if (!fs.existsSync(dir)) return notFound();
  if (file) {
    if (!SAFE_FILE.test(file) || !/\.(png|jpe?g)$/.test(file)) return notFound();
    const p = path.join(dir, file);
    if (!fs.existsSync(p)) return notFound();
    return new Response(fs.readFileSync(p), { headers: { 'content-type': file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'cache-control': 'no-store' } });
  }
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const messages = (meta.order as string[]).map((mid) => {
    const full = path.join(dir, `${mid}.gmail.json`);
    const eml = path.join(dir, `${mid}.eml`);
    return {
      gmail: fs.existsSync(full) ? JSON.parse(fs.readFileSync(full, 'utf8')) : null,
      raw: fs.existsSync(eml) ? fs.readFileSync(eml).toString('base64') : null,
    };
  });
  return Response.json({ id, meta, messages, references: fs.readdirSync(dir).filter((f) => /\.(png|jpe?g)$/.test(f)) });
}

async function gmail(token: string, url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Gmail ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function headerValue(msg: { payload?: { headers?: { name: string; value: string }[] } }, name: string): string {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
}

export async function POST(req: NextRequest): Promise<Response> {
  if (!devOnly()) return notFound();
  const authed = await authorize(req);
  if (!authed) return Response.json({ error: 'Sign in first' }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as { action?: string; id?: string; name?: string; png?: string };

  if (body.action === 'reference') {
    if (!body.id || !SAFE_ID.test(body.id) || !body.name || !SAFE_FILE.test(body.name) || !body.png) return Response.json({ error: 'bad request' }, { status: 400 });
    const dir = path.join(CORPUS, body.id);
    if (!fs.existsSync(dir)) return notFound();
    const png = Buffer.from(body.png.replace(/^data:image\/png;base64,/, ''), 'base64');
    fs.writeFileSync(path.join(dir, body.name.endsWith('.png') ? body.name : `${body.name}.png`), png);
    return Response.json({ ok: true });
  }

  if (body.action !== 'import') return Response.json({ error: 'unknown action' }, { status: 400 });
  if (!authed.uid) return Response.json({ error: 'Import needs a signed-in user' }, { status: 401 });
  const { getAccessTokenForUser } = await import('@/lib/server/google-tokens');
  const token = await getAccessTokenForUser(authed.uid);
  fs.mkdirSync(CORPUS, { recursive: true });
  // The label only — never any other query.
  const ids: { id: string; threadId: string }[] = [];
  let pageToken: string | undefined;
  do {
    const q = new URLSearchParams({ q: `label:${LABEL}`, maxResults: '200', includeSpamTrash: 'false' });
    if (pageToken) q.set('pageToken', pageToken);
    const page = (await gmail(token, `${GMAIL}/messages?${q}`)) as { messages?: { id: string; threadId: string }[]; nextPageToken?: string };
    ids.push(...(page.messages || []));
    pageToken = page.nextPageToken;
  } while (pageToken && ids.length < 1000);

  let written = 0;
  const threads = new Map<string, { order: { id: string; at: number }[]; subject: string; from: string; date: string }>();
  for (const { id, threadId } of ids) {
    if (!SAFE_ID.test(id) || !SAFE_ID.test(threadId)) continue;
    const dir = path.join(CORPUS, threadId);
    fs.mkdirSync(dir, { recursive: true });
    const fullPath = path.join(dir, `${id}.gmail.json`);
    let full: { internalDate?: string; payload?: { headers?: { name: string; value: string }[] } };
    if (fs.existsSync(fullPath)) full = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    else {
      full = (await gmail(token, `${GMAIL}/messages/${id}?format=full`)) as typeof full;
      fs.writeFileSync(fullPath, JSON.stringify(full));
      const raw = (await gmail(token, `${GMAIL}/messages/${id}?format=raw`)) as { raw?: string };
      if (raw.raw) fs.writeFileSync(path.join(dir, `${id}.eml`), Buffer.from(raw.raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
      written++;
    }
    const t = threads.get(threadId) ?? { order: [], subject: '', from: '', date: '' };
    const at = parseInt(full.internalDate || '0', 10);
    t.order.push({ id, at });
    if (!t.subject || at >= Math.max(...t.order.map((o) => o.at))) {
      t.subject = headerValue(full, 'Subject');
      t.from = headerValue(full, 'From');
      t.date = headerValue(full, 'Date');
    }
    threads.set(threadId, t);
  }
  for (const [threadId, t] of threads) {
    t.order.sort((a, b) => a.at - b.at);
    fs.writeFileSync(path.join(CORPUS, threadId, 'meta.json'), JSON.stringify({ subject: t.subject, from: t.from, date: t.date, messages: t.order.length, order: t.order.map((o) => o.id) }, null, 1));
  }
  return Response.json({ ok: true, messages: ids.length, threads: threads.size, written });
}
