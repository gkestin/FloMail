#!/usr/bin/env node
/**
 * The deploy gate for TOOLSET_VOICE (scripts/v2-bringup.sh, docs/VOICE-TOOLS.md §13.22–13.23):
 * runs the tool-set bake-off (v1 vs v2 on the voice default model, the whole corpus) within a
 * time and cost cap, decides, records the verdict and prints it.
 *
 *   pass                      → TOOLSET_VOICE=v2
 *   fail, or it cannot run    → TOOLSET_VOICE=v1, and why (no key, over the cost cap, did not
 *     (no key, API errors,       finish in time, too many API errors, a set produced nothing)
 *     budget, cost cap)
 *
 *   node scripts/voice/bakeoff-gate.mjs [--out .flomail-bakeoff.json] [--log .flomail-bakeoff.log]
 *        [--runs 1] [--concurrency 6] [--budget-sec 300] [--max-usd 1]
 *        [--result <bake-off JSON>]   # dry runs: decide from a recorded run instead of calling the API
 *
 * The last line of the output is `DECISION v1|v2 <reason>` (the bring-up script reads it); the
 * verdict file holds the same with the numbers. Exit 0 whatever the decision (v1 is a decision).
 */
import { execSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BAKEOFF = path.join(root, 'scripts', 'voice', 'model-bakeoff.mjs');

/**
 * Assumed Haiku-class list prices, $ per million tokens (the voice default model; adjust here
 * if it changes). The estimate is printed as an estimate.
 */
export const PRICES = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };
/** Output tokens per call (the bake-off caps at 400; a tool call is ~60–150). */
const OUTPUT_TOKENS = 150;
/** Wall time of one call (streamed, to the end of the message), seconds. */
const SECONDS_PER_CALL = 1.6;
/** More API errors than this share of the calls = the run cannot decide. */
const MAX_ERROR_SHARE = 0.05;

/**
 * Cost and time of a run from the bake-off's `--estimate` (request sizes per tool set): every
 * call reads the cached prefix (tools + system) except one warm call that writes it; the rest of
 * the request is written to the cache (the moving breakpoint) and the answer is output.
 */
export function estimateRun(sizes, { concurrency = 1 } = {}) {
  let usd = 0;
  let calls = 0;
  for (const s of Object.values(sizes.toolsets)) {
    calls += s.calls;
    usd += (s.prefixTokens * PRICES.cacheWrite) / 1e6; // the warm call
    usd += (s.calls * (s.prefixTokens * PRICES.cacheRead + s.avgTailTokens * PRICES.cacheWrite + OUTPUT_TOKENS * PRICES.output)) / 1e6;
  }
  const sets = Object.keys(sizes.toolsets).length || 1;
  const seconds = Math.ceil(((calls - sets) / Math.max(1, concurrency) + sets) * SECONDS_PER_CALL);
  return { calls, usd: Math.round(usd * 100) / 100, seconds };
}

/** The decision from a bake-off JSON (--json-out) or the reason it could not run. */
export function decide({ result, error, apiError }) {
  if (error) return { toolsetVoice: 'v1', reasons: [error] };
  const v1 = result?.results?.find((r) => r.toolset === 'v1');
  const v2 = result?.results?.find((r) => r.toolset === 'v2');
  if (!v1 || !v2) {
    const missing = [!v1 && 'v1', !v2 && 'v2'].filter(Boolean).join(' and ');
    return { toolsetVoice: 'v1', reasons: [`the bake-off produced no result for ${missing} — ${apiError ? `the API said: ${apiError}` : 'the API refused the warm-up call?'}`] };
  }
  const reasons = [];
  for (const r of [v1, v2]) {
    if (r.skipped) reasons.push(`${r.toolset}: ${r.skipped} of ${r.expected} calls not run within the time budget`);
    if (r.errors > MAX_ERROR_SHARE * r.expected) reasons.push(`${r.toolset}: ${r.errors} of ${r.expected} calls failed (API errors)`);
  }
  if (reasons.length) return { toolsetVoice: 'v1', reasons: ['the bake-off could not decide', ...reasons] };
  const verdict = result.verdicts?.find((v) => v.model === v1.model) ?? result.verdicts?.[0];
  if (!verdict) return { toolsetVoice: 'v1', reasons: ['the bake-off gave no verdict'] };
  if (verdict.pass) return { toolsetVoice: 'v2', reasons: [`v2 passes the bar on ${verdict.model}: ${v2.right}/${v2.total} right (v1 ${v1.right}/${v1.total}), ${v2.wrongMutations} wrong mutations`] };
  return { toolsetVoice: 'v1', reasons: ['v2 fails the bar', ...verdict.reasons] };
}

/** The most telling line of a failed run's output (an error, an HTTP status), not the Node banner. */
function whyFailed(out) {
  const lines = out.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) => /error|HTTP \d{3}|network:|ECONN|ENOTFOUND|refused|denied/i.test(l) && !/^Node\.js v/.test(l));
  return (telling[telling.length - 1] || lines.filter((l) => !/^Node\.js v/.test(l)).pop() || 'no output').slice(0, 300);
}

function flagsOf(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  return flags;
}

function runNode(args, { log, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      log?.write(d);
    });
    child.stderr.on('data', (d) => {
      out += d;
      log?.write(d);
    });
    child.on('close', (code) => resolve({ code, out }));
    child.on('error', (e) => resolve({ code: -1, out: String(e) }));
  });
}

async function main() {
  const flags = flagsOf(process.argv.slice(2));
  const out = path.resolve(root, flags.out || '.flomail-bakeoff.json');
  const logFile = path.resolve(root, flags.log || '.flomail-bakeoff.log');
  const runs = flags.runs || '1';
  const concurrency = Number(flags.concurrency || 6);
  const budgetSec = Number(flags['budget-sec'] || 300);
  const maxUsd = Number(flags['max-usd'] || 1);
  const common = ['--toolsets', 'v1,v2', '--runs', runs, '--default-model'];
  let result;
  let error;
  let estimate;

  const sized = await runNode([BAKEOFF, ...common, '--estimate']);
  try {
    estimate = estimateRun(JSON.parse(sized.out.trim().split('\n').pop()), { concurrency });
    console.log(`Bake-off estimate: ${estimate.calls} calls (v1 + v2, ${runs} run${runs === '1' ? '' : 's'} of the corpus) · ≈ $${estimate.usd.toFixed(2)} (assumed Haiku-class prices) · ≈ ${Math.ceil(estimate.seconds / 60)} min at ${concurrency} in flight · caps: $${maxUsd.toFixed(2)}, ${budgetSec} s`);
  } catch {
    error = `the bake-off could not size the run (the corpus or the code does not load): ${sized.out.trim().split('\n').slice(-3).join(' / ').slice(0, 300)}`;
  }

  if (!error && flags.result) {
    // Dry runs: a recorded bake-off result instead of the API.
    try {
      result = JSON.parse(readFileSync(path.resolve(flags.result), 'utf8'));
    } catch (e) {
      error = `could not read the recorded result ${flags.result}: ${e instanceof Error ? e.message : e}`;
    }
  } else if (!error && !process.env.ANTHROPIC_API_KEY) {
    error = 'ANTHROPIC_API_KEY is not set — the bake-off cannot run';
  } else if (!error && estimate.usd > maxUsd) {
    error = `the estimate ($${estimate.usd.toFixed(2)}) is over the cap ($${maxUsd.toFixed(2)})`;
  } else if (!error) {
    const json = `${out}.run.json`;
    const log = createWriteStream(logFile);
    console.log(`Running the bake-off (log: ${path.relative(root, logFile)}) …`);
    const ran = await runNode([BAKEOFF, ...common, '--concurrency', String(concurrency), '--budget-sec', String(budgetSec), '--json-out', json], { log });
    log.end();
    if (ran.code !== 0 || !existsSync(json)) error = `the bake-off did not finish (exit ${ran.code}): ${whyFailed(ran.out)}`;
    else result = JSON.parse(readFileSync(json, 'utf8'));
    if (result && !result.results?.length) error = `the bake-off got no answers: ${whyFailed(ran.out)}`;
  }

  // The first API refusal in the run (e.g. a strict-schema limit), so the reason names the cause.
  const apiError = existsSync(logFile) ? /HTTP 4\d\d \{.*?"message":"([^"]+)"/.exec(readFileSync(logFile, 'utf8'))?.[1] : undefined;
  const decision = decide({ result, error, apiError });
  let commit = '';
  try {
    commit = execSync('git rev-parse --short HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    /* not a git checkout */
  }
  writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), commit, ...decision, estimate: estimate ?? null, result: result ? { seconds: result.seconds, results: result.results, verdicts: result.verdicts } : null }, null, 2)}\n`);
  for (const r of result?.results || []) console.log(`   ${r.toolset}: ${r.right}/${r.total} right · ${r.wrongMutations} wrong mutations · p50 first tool ${r.p50FirstTool == null ? '-' : Math.round(r.p50FirstTool)} ms · ${r.errors ?? 0} errors · ${r.skipped ?? 0} not run`);
  for (const reason of decision.reasons) console.log(`   - ${reason}`);
  console.log(`DECISION ${decision.toolsetVoice} ${decision.reasons[0] || ''}`.trim());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
