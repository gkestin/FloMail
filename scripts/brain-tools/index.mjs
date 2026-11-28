/**
 * The tools layer's brain checks (docs/VOICE-TOOLS.md), one module per server milestone,
 * run by scripts/test-brain.mjs with its helpers (the real loop, the Firestore stub, the
 * Gmail fetch mock, the scripted model).
 */
import * as s1 from './s1-toolsets.mjs';
import * as s2 from './s2-loop.mjs';
import * as s3 from './s3-gate.mjs';
import * as s4 from './s4-search.mjs';
import * as s5 from './s5-unsubscribe.mjs';
import * as s6 from './s6-filing.mjs';
import * as s7 from './s7-web.mjs';
import * as s8 from './s8-integration.mjs';
import * as s9 from './s9-review.mjs';
import * as s10 from './s10-voice-v2.mjs';

export async function run(t) {
  await s1.run(t);
  await s2.run(t);
  await s3.run(t);
  await s4.run(t);
  await s5.run(t);
  await s6.run(t);
  await s7.run(t);
  await s8.run(t);
  await s9.run(t);
  await s10.run(t);
}
