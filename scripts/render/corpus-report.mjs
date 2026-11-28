/**
 * Voice + structure report over the local corpus (.render-corpus/, git-ignored) — no browser.
 *   node scripts/render/corpus-report.mjs [filter] [--full]
 * Writes .render-corpus/_report.json (git-ignored) and prints one line per thread with flags.
 */
import { createJiti } from 'jiti';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const jiti = createJiti(import.meta.url, { alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') } });
const { parseGmailMessage } = await jiti.import(path.join(root, 'src/lib/mail/gmail-message.ts'));
const { analyzeMessage } = await jiti.import(path.join(root, 'src/lib/mail/analyze.ts'));
const { emlToGmailMessage } = await jiti.import(path.join(root, 'src/lib/mail/eml.ts'));
const { buildReadPlan } = await jiti.import(path.join(root, 'src/lib/agent/read-plan.ts'));
const { toSpeech } = await jiti.import(path.join(root, 'src/lib/voice/text.ts'));
const CORPUS = path.join(root, '.render-corpus');
const filter = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null;
const full = process.argv.includes('--full');

const CHECKS = [
  ['url', /\bhttps?:\/\/|\bwww\.[a-z]/i],
  ['email', /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/],
  ['markup', /<\/?[a-z][^>]*>|&[a-z]+;|&#\d+;|\{[^}]*:[^}]*\}|\bmso-|\bstyle=/i],
  ['header', /^(from|to|cc|bcc|sent|date|subject)\s*:/i],
  ['boilerplate', /\bunsubscribe\b|\bview (it |this )?(email )?(in|on) (your |a )?(web )?browser\b|\ball rights reserved\b|\bprivacy (policy|notice)\b|\bsent from my\b|\bget outlook for\b|\bintended recipient\b|\byou('re| are) receiving this\b|\bmanage (your )?preferences\b|©/i],
  ['quote', /^>|\bwrote:\s*$/i],
  ['encoding', /=[0-9A-F]{2}[=A-Z]|Ã.|â€|�/],
];
const report = {};
const ids = fs.readdirSync(CORPUS).filter((d) => fs.existsSync(path.join(CORPUS, d, 'meta.json')));
let n = 0;
for (const id of ids) {
  const meta = JSON.parse(fs.readFileSync(path.join(CORPUS, id, 'meta.json'), 'utf8'));
  if (filter && !`${id} ${meta.subject} ${meta.from}`.toLowerCase().includes(filter.toLowerCase())) continue;
  const messages = meta.order.map((mid) => {
    const m = parseGmailMessage(JSON.parse(fs.readFileSync(path.join(CORPUS, id, `${mid}.gmail.json`), 'utf8')));
    // the ICS Gmail didn't inline (the app fetches it by attachmentId): from the raw message
    const eml = path.join(CORPUS, id, `${mid}.eml`);
    if (m.calendarAttachmentId && !m.calendar && fs.existsSync(eml)) m.calendar = parseGmailMessage(emlToGmailMessage(fs.readFileSync(eml, 'utf8'), mid)).calendar;
    return m;
  });
  const thread = { id, messages };
  const t0 = performance.now();
  const plan = buildReadPlan(thread, { tz: 'America/New_York' });
  const ms = performance.now() - t0;
  const last = messages[messages.length - 1];
  const doc = analyzeMessage(last);
  const issues = [];
  for (const m of plan.messages) for (const b of m.blocks) for (const s of b.sentences) for (const [name, re] of CHECKS) if (re.test(s) && !(name === 'url' && b.kind === 'paragraph')) issues.push(`${name}: ${s.slice(0, 100)}`);
  const zones = {};
  for (const b of doc.blocks) zones[b.zone] = (zones[b.zone] || 0) + 1;
  report[id] = { subject: meta.subject, from: meta.from, style: doc.style, words: plan.words, ms: Math.round(ms), trackers: doc.trackers, remote: doc.remoteImages, zones, issues, htmlBytes: (last.bodyHtml || '').length };
  n++;
  const flag = issues.length ? ` ⚠ ${issues.length}` : '';
  console.log(`${id} ${doc.style.padEnd(14)} ${String(plan.words).padStart(4)}w ${String(Math.round(ms)).padStart(4)}ms trk${doc.trackers} ${JSON.stringify(zones)}  ${meta.from.replace(/<.*>/, '').trim().slice(0, 22)} | ${meta.subject.slice(0, 50)}${flag}`);
  if (full) {
    for (const m of plan.messages) for (const b of m.blocks) console.log(`     ${b.kind.padEnd(10)} ${b.sentences.join(' ').slice(0, 220)}${b.sentences.some((s) => toSpeech(s) !== s) ? `   ⟶ ${b.sentences.map(toSpeech).join(' ').slice(0, 160)}` : ''}`);
    for (const i of issues) console.log(`     ⚠ ${i}`);
  }
}
fs.writeFileSync(path.join(CORPUS, '_report.json'), JSON.stringify(report, null, 1));
console.log(`${n} threads`);
