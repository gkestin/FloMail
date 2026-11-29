/**
 * The corpus's remote image URLs (trackers already removed by the analyzer) → .render-corpus/_images.json
 * ({ "<sha1-16>": "<url>" }). A machine with network fetches them into .render-corpus/_img/<sha1-16>
 * (scripts/render/fetch-images.mjs) so the lab and the batch screenshots show real images offline —
 * the same images the proxy would serve. Git-ignored like the rest of the corpus.
 */
import { createJiti } from 'jiti';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const jiti = createJiti(import.meta.url, { alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') } });
const { parseGmailMessage } = await jiti.import(path.join(root, 'src/lib/gmail.ts'));
const { analyzeMessage } = await jiti.import(path.join(root, 'src/lib/mail/analyze.ts'));
const CORPUS = path.join(root, '.render-corpus');
const out = {};
for (const id of fs.readdirSync(CORPUS)) {
  const metaPath = path.join(CORPUS, id, 'meta.json');
  if (!fs.existsSync(metaPath)) continue;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  for (const mid of meta.order) {
    const m = parseGmailMessage(JSON.parse(fs.readFileSync(path.join(CORPUS, id, `${mid}.gmail.json`), 'utf8')));
    const doc = analyzeMessage(m);
    if (!doc.html) continue;
    const html = doc.html.annotatedHtml + '\n' + doc.html.css.join('\n');
    const urls = new Set();
    for (const r of html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*"(https?:[^"]+)"/gi)) urls.add(r[1]);
    for (const r of html.matchAll(/\bbackground\s*=\s*"(https?:[^"]+)"/gi)) urls.add(r[1]);
    for (const r of html.matchAll(/url\(\s*(?:&quot;|["'])?(https?:[^)"'&]+)/gi)) urls.add(r[1]);
    for (const u of urls) {
      const url = u.replace(/&amp;/g, '&');
      out[crypto.createHash('sha1').update(url).digest('hex').slice(0, 16)] = url;
    }
  }
}
fs.writeFileSync(path.join(CORPUS, '_images.json'), JSON.stringify(out));
console.log(`${Object.keys(out).length} image URLs`);
