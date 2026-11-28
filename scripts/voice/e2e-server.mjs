/** `next dev` for the voice E2E runs (or VOICE_E2E_URL), shared by e2e.mjs and e2e-focus.mjs. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function startNextDev(work, probePath = '/dev/voice-harness') {
  if (process.env.VOICE_E2E_URL) return { url: process.env.VOICE_E2E_URL.replace(/\/$/, ''), stop: () => undefined };
  const port = await freePort();
  // Turbopack refuses a symlinked node_modules (git worktrees share one): use webpack there.
  const symlinked = fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink();
  const args = ['next', 'dev', '-p', String(port), ...(symlinked ? ['--webpack'] : [])];
  const env = {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_FIREBASE_API_KEY: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'placeholder-api-key',
    NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || 'placeholder.firebaseapp.com',
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'placeholder',
    NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || 'placeholder.appspot.com',
    NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '1',
    NEXT_PUBLIC_FIREBASE_APP_ID: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '1:1:web:1',
  };
  const logFile = path.join(work, 'next-dev.log');
  const out = fs.openSync(logFile, 'w');
  const child = spawn('npx', args, { cwd: root, env, stdio: ['ignore', out, out], detached: true });
  const url = `http://localhost:${port}`;
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  };
  const deadline = Date.now() + 180_000;
  process.stdout.write(`starting next dev on :${port}${symlinked ? ' (webpack: node_modules is a symlink)' : ''} `);
  for (;;) {
    if (child.exitCode !== null) throw new Error(`next dev exited (${child.exitCode}). Log: ${logFile}`);
    try {
      const res = await fetch(`${url}${probePath}`, { signal: AbortSignal.timeout(120_000) });
      if (res.ok) break;
      if (res.status >= 500) throw new Error(`harness page answered ${res.status}. Log: ${logFile}`);
    } catch (e) {
      if (String(e.message).includes('harness page answered')) {
        stop();
        throw e;
      }
    }
    if (Date.now() > deadline) {
      stop();
      throw new Error(`next dev did not come up. Log: ${logFile}`);
    }
    process.stdout.write('.');
    await sleep(1000);
  }
  console.log(' ready');
  return { url, stop };
}

