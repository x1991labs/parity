#!/usr/bin/env node
// Runs Parity against its own backend: two instances of the built web app, each
// with its own in-process database and local identities, compared with the
// workflows in ./workflows. Needs `cargo build` and `npm install`:
//
//   node tests/self/run.mjs
//
// The instances run in development mode on purpose: local identities and the
// in-process database are refused when NODE_ENV is production, and this test
// must not need (or weaken) that rule.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WEB = path.join(ROOT, 'apps/web');
const BIN = path.resolve(ROOT, process.env.PARITY_BIN || 'target/debug/parity');
const PORTS = [3401, 3402];

if (!existsSync(BIN)) throw new Error(`parity binary not found at ${BIN}`);

const scratch = mkdtempSync(path.join(tmpdir(), 'parity-self-'));
const servers = PORTS.map((port) =>
  spawn(path.join(ROOT, 'node_modules/.bin/next'), ['dev', '--port', String(port), '--hostname', '127.0.0.1'], {
    cwd: WEB,
    stdio: ['ignore', 'ignore', process.env.SELF_TEST_VERBOSE ? 'inherit' : 'ignore'],
    env: {
      ...process.env,
      NODE_ENV: 'development',
      // Each dev server needs its own build directory.
      NEXT_DIST_DIR: `.next-self-${port}`,
      // Local substitutes for every external service: nothing leaves the machine.
      PARITY_AUTH: 'local',
      PARITY_SKIP_ENV_FILES: '1',
      PARITY_APP_URL: `http://127.0.0.1:${port}`,
      PARITY_PGLITE_DIR: path.join(scratch, `db-${port}`),
      PARITY_DEV_SESSION_SECRET: 'self-test-only-not-a-secret',
      PARITY_DATA_KEY: Buffer.alloc(32, 7).toString('base64'),
      BILLING_PROVIDER: 'local',
      EMAIL_PROVIDER: 'local',
      ANALYTICS_PROVIDER: 'none',
      BLOB_STORE: 'postgres',
      DATABASE_URL: '',
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: '',
      CLERK_SECRET_KEY: '',
    },
  }),
);

function stop() {
  for (const server of servers) server.kill('SIGTERM');
  rmSync(scratch, { recursive: true, force: true });
  for (const port of PORTS) rmSync(path.join(WEB, `.next-self-${port}`), { recursive: true, force: true });
}
process.on('SIGINT', () => {
  stop();
  process.exit(130);
});

async function ready(port) {
  for (let attempt = 0; attempt < 240; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
      if (attempt > 20) console.error(`instance ${port}: /api/health → ${response.status} ${await response.text()}`);
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`instance on port ${port} did not become healthy`);
}

let code = 1;
try {
  await Promise.all(PORTS.map(ready));
  code = await new Promise((resolve, reject) => {
    const child = spawn(BIN, ['compare', '--ci', '--config', path.join(HERE, 'parity.yaml'), '--output', path.join(scratch, 'report.json'), '--verbose'], { stdio: 'inherit', cwd: HERE });
    child.on('error', reject);
    child.on('close', resolve);
  });
} finally {
  stop();
}
if (code !== 0) console.error(`\nself-test failed: parity exited ${code} (0 means the two instances behaved identically)`);
process.exit(code);
