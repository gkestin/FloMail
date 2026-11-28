/**
 * READ-ONLY export of ONE Gmail label into the render corpus (docs/RENDERING.md §9).
 *
 *   node scripts/render/export-label.mjs you@gmail.com
 *
 * What it does, exactly:
 *  1. reads .env.local (Firebase admin + Google OAuth client) — never prints it;
 *  2. finds your FloMail user doc by e-mail in Firestore (users where email == you) and reads your
 *     stored Gmail refresh token, then asks Google for an access token limited to the
 *     https://www.googleapis.com/auth/gmail.readonly scope (a read-only token: it cannot change mail);
 *  3. users.messages.list with q=label:flomail-read-in-chrome (that label only, all pages);
 *  4. for each message: users.messages.get format=raw and format=full;
 *  5. writes .render-corpus/<threadId>/<messageId>.eml, <messageId>.gmail.json and meta.json.
 * No other Gmail call exists in this file. .render-corpus/ is git-ignored; nothing is uploaded.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicationDefault, cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const LABEL = 'flomail-read-in-chrome';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.existsSync(path.join(here, '..', '..', 'package.json')) ? path.resolve(here, '..', '..') : path.resolve(here, '..');
const CORPUS = path.join(root, '.render-corpus');
const email = process.argv[2];
if (!email) {
  console.error('usage: node scripts/render/export-label.mjs you@gmail.com');
  process.exit(2);
}

// .env.local → process.env (values never printed)
const envFile = path.join(root, '.env.local');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

const sa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;
const app = sa ? initializeApp({ credential: cert(JSON.parse(sa)), projectId: JSON.parse(sa).project_id || projectId }) : initializeApp({ credential: applicationDefault(), projectId });

// Firestore admin access: FIREBASE_SERVICE_ACCOUNT_JSON, GOOGLE_APPLICATION_CREDENTIALS, or your gcloud
// application-default login (`gcloud auth application-default login`).
const users = await getFirestore(app).collection('users').where('email', '==', email).limit(2).get();
if (users.empty) {
  console.error(`No FloMail user document with email ${email}.`);
  process.exit(1);
}
const snap = users.docs[0];
const refreshToken = snap.get('refreshToken');
if (!refreshToken) {
  console.error('No stored Gmail refresh token for this user — sign in to FloMail once, then rerun.');
  process.exit(1);
}
const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
  }),
});
const tok = await tokenRes.json();
if (!tok.access_token) {
  console.error(`Could not get a read-only token (${tokenRes.status} ${tok.error || ''}).`);
  process.exit(1);
}
const scopes = String(tok.scope || '');
if (/gmail\.(modify|send|compose|insert|labels)|mail\.google\.com/.test(scopes)) {
  console.error(`Refusing: Google returned a token with write scopes (${scopes}).`);
  process.exit(1);
}
const access = tok.access_token;

async function get(url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${access}` } });
    if (r.status === 429 || r.status >= 500) {
      await new Promise((res) => setTimeout(res, 1000 * (attempt + 1)));
      continue;
    }
    if (!r.ok) throw new Error(`Gmail ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }
  throw new Error('Gmail kept failing');
}

const SAFE = /^[A-Za-z0-9_-]{1,64}$/;
fs.mkdirSync(CORPUS, { recursive: true });
const ids = [];
let pageToken;
do {
  const q = new URLSearchParams({ q: `label:${LABEL}`, maxResults: '200' });
  if (pageToken) q.set('pageToken', pageToken);
  const page = await get(`${GMAIL}/messages?${q}`);
  ids.push(...(page.messages || []));
  pageToken = page.nextPageToken;
} while (pageToken && ids.length < 2000);
console.log(`${ids.length} messages in label:${LABEL}`);

const threads = new Map();
let n = 0;
for (const { id, threadId } of ids) {
  if (!SAFE.test(id) || !SAFE.test(threadId)) continue;
  const dir = path.join(CORPUS, threadId);
  fs.mkdirSync(dir, { recursive: true });
  const fullPath = path.join(dir, `${id}.gmail.json`);
  let full;
  if (fs.existsSync(fullPath) && fs.existsSync(path.join(dir, `${id}.eml`))) full = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  else {
    full = await get(`${GMAIL}/messages/${id}?format=full`);
    fs.writeFileSync(fullPath, JSON.stringify(full));
    const raw = await get(`${GMAIL}/messages/${id}?format=raw`);
    if (raw.raw) fs.writeFileSync(path.join(dir, `${id}.eml`), Buffer.from(raw.raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  }
  const h = (name) => full.payload?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value || '';
  const t = threads.get(threadId) ?? { order: [], subject: '', from: '', date: '', at: 0 };
  const at = parseInt(full.internalDate || '0', 10);
  t.order.push({ id, at });
  if (at >= t.at) Object.assign(t, { subject: h('Subject'), from: h('From'), date: h('Date'), at });
  threads.set(threadId, t);
  if (++n % 20 === 0) console.log(`  ${n}/${ids.length}`);
}
for (const [threadId, t] of threads) {
  t.order.sort((a, b) => a.at - b.at);
  fs.writeFileSync(path.join(CORPUS, threadId, 'meta.json'), JSON.stringify({ subject: t.subject, from: t.from, date: t.date, messages: t.order.length, order: t.order.map((o) => o.id) }, null, 1));
}
console.log(`done: ${threads.size} threads in ${path.relative(process.cwd(), CORPUS) || CORPUS}`);
process.exit(0);
