#!/usr/bin/env node
// Tiny test for the /api/browse SSRF hostname guard.
// Run: node --no-warnings scripts/test-ssrf-guard.mjs   (Node 22.18+ strips TS types natively)
import { checkPublicHttpUrl } from '../src/lib/server/ssrf-guard.ts';

const allowed = [
  'https://example.com/',
  'http://example.com:8080/path?q=1',
  'https://sub.domain.co.uk/a/b',
  'https://8.8.8.8/',
  'https://[2606:4700:4700::1111]/',
  'https://172.15.0.1/',   // just outside 172.16/12
  'https://172.32.0.1/',   // just outside 172.16/12
  'https://192.169.0.1/',  // not 192.168/16
  'https://11.0.0.1/',
];

const blocked = [
  'ftp://example.com/',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'gopher://example.com/',
  'http://localhost/',
  'http://LOCALHOST:3000/',
  'http://foo.localhost/',
  'http://127.0.0.1/',
  'http://127.1.2.3/',
  'http://2130706433/',        // decimal 127.0.0.1
  'http://0x7f000001/',        // hex 127.0.0.1
  'http://0177.0.0.1/',        // octal
  'http://0.0.0.0/',
  'http://10.0.0.1/',
  'http://10.255.255.255/',
  'http://172.16.0.1/',
  'http://172.31.255.255/',
  'http://192.168.1.1/',
  'http://169.254.169.254/latest/meta-data/',
  'http://100.64.0.1/',
  'http://224.0.0.1/',
  'http://255.255.255.255/',
  'http://[::1]/',
  'http://[::]/',
  'http://[0:0:0:0:0:0:0:1]/',
  'http://[::ffff:127.0.0.1]/',
  'http://[::ffff:7f00:1]/',
  'http://[::ffff:10.0.0.1]/',
  'http://[fc00::1]/',
  'http://[fd12:3456::1]/',
  'http://[fe80::1]/',
  'http://[ff02::1]/',
  'http://[2002:7f00:1::]/',   // 6to4 embedding 127.0.0.1
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://metadata/',
  'http://something.internal/',
  'http://printer.local/',
  'http://intranet/',
  'http://user:pass@example.com/',
  'not a url',
  '',
];

let failures = 0;
for (const u of allowed) {
  const r = checkPublicHttpUrl(u);
  if (!r.ok) { failures++; console.error(`FAIL (should allow): ${u} -> ${r.reason}`); }
}
for (const u of blocked) {
  const r = checkPublicHttpUrl(u);
  if (r.ok) { failures++; console.error(`FAIL (should block): ${u}`); }
}

const total = allowed.length + blocked.length;
if (failures) {
  console.error(`${failures}/${total} checks failed`);
  process.exit(1);
}
console.log(`ssrf-guard: ${total} checks passed`);
