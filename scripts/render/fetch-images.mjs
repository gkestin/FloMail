/**
 * Fetches the corpus's images (.render-corpus/_images.json) into .render-corpus/_img/ — run on a machine
 * with network (the lab and batch screenshots then work offline). Image types only, ≤ 8 MB each, no
 * cookies, no referrer, 6 at a time. Tracking pixels were removed before the list was made.
 *   node scripts/render/fetch-images.mjs [corpusDir]
 */
import fs from 'node:fs';
import path from 'node:path';

const CORPUS = process.argv[2] || path.join(process.cwd(), '.render-corpus');
const list = JSON.parse(fs.readFileSync(path.join(CORPUS, '_images.json'), 'utf8'));
const dir = path.join(CORPUS, '_img');
fs.mkdirSync(dir, { recursive: true });
const entries = Object.entries(list).filter(([h]) => !fs.existsSync(path.join(dir, h)));
let ok = 0;
let fail = 0;
async function one([h, url]) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; FloMail-RenderLab/1.0)', accept: 'image/*' }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
    const type = (res.headers.get('content-type') || '').split(';')[0];
    if (!res.ok || !/^image\//.test(type)) throw new Error(`${res.status} ${type}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) throw new Error('too large');
    fs.writeFileSync(path.join(dir, h), buf);
    fs.writeFileSync(path.join(dir, `${h}.type`), type);
    ok++;
  } catch {
    fail++;
  }
}
for (let i = 0; i < entries.length; i += 6) await Promise.all(entries.slice(i, i + 6).map(one));
console.log(`fetched ${ok}, failed ${fail}, total ${Object.keys(list).length}`);
