/**
 * The tools layer's brain checks (docs/VOICE-TOOLS.md), one module per server milestone,
 * run by scripts/test-brain.mjs with its helpers (the real loop, the Firestore stub, the
 * Gmail fetch mock, the scripted model).
 */
import * as s1 from './s1-toolsets.mjs';

export async function run(t) {
  await s1.run(t);
}
