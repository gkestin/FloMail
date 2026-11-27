/**
 * Pure-logic checks for the voice v3 client engine (no network, no browser, no framework).
 * Run: node scripts/test-voice.mjs
 *
 * Suites live in scripts/voice/tests/*.mjs; each exports `run({ test, load, assert })`.
 */
import { createJiti } from 'jiti';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jiti = createJiti(import.meta.url, {
  alias: { '@': path.join(root, 'src'), 'server-only': path.join(root, 'scripts', 'noop.cjs') },
});

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (e) {
    failures.push({ name, e });
    console.log(`NOT OK - ${name}\n    ${String(e && e.stack ? e.stack : e).split('\n').slice(0, 6).join('\n    ')}`);
  }
}
const load = (rel) => jiti.import(path.join(root, rel));

const dir = path.join(root, 'scripts', 'voice', 'tests');
const only = process.argv[2];
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
  if (only && !file.includes(only)) continue;
  console.log(`# ${file}`);
  const suite = await import(path.join(dir, file));
  await suite.run({ test, load, assert, root });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
