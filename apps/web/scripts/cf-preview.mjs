/**
 * npm run cf:preview -w @x1991/parity-web [-- --skip-build] [--port 8799]
 *
 * Builds the Worker and runs it in local workerd (`wrangler dev --local`),
 * with no Cloudflare account and no credentials:
 *
 *   Hyperdrive  → the binding's localConnectionString → Docker Postgres (`npm run cf:db`)
 *   R2          → Miniflare, on disk under .wrangler/state
 *   Queues      → Miniflare, in memory; this Worker is producer and consumer
 *   Rate limit  → Miniflare
 *   Cron        → not fired automatically; GET /__scheduled triggers it
 *   Identity    → development identities (PARITY_AUTH=local in .dev.vars)
 *   Email       → the local provider (nothing leaves the machine)
 *
 * Open http://localhost:8799 or run `npm run cf:smoke`.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR, DB, PREVIEW_PORT, WRANGLER_ENV, bin, portOpen, run, spawn } from './cf-lib.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? null);
};
const port = Number(option('--port') ?? PREVIEW_PORT);

/** .dev.vars from the example, with a fresh data key. Never overwrites an existing file. */
function ensureDevVars() {
  const target = path.join(APP_DIR, '.dev.vars');
  if (existsSync(target)) return;
  const example = readFileSync(path.join(APP_DIR, '.dev.vars.example'), 'utf8');
  writeFileSync(target, example.replace(/^PARITY_DATA_KEY=$/m, `PARITY_DATA_KEY=${randomBytes(32).toString('base64')}`), { mode: 0o600 });
  console.log('cf:preview: created .dev.vars from .dev.vars.example (with a new local data key)');
}

ensureDevVars();

if (!(await portOpen(DB.port, DB.host))) {
  console.error(`cf:preview: no database on ${DB.host}:${DB.port}. Start it first:\n\n    npm run cf:db -w @x1991/parity-web\n`);
  process.exit(1);
}
if (await portOpen(port)) {
  console.error(`cf:preview: port ${port} is already in use (another preview?). Stop it or pass --port.`);
  process.exit(1);
}

if (!flag('--skip-build')) run(process.execPath, ['scripts/cf-build.mjs']);
else run(process.execPath, ['scripts/cf-build.mjs', '--verify-only']);

// Limits, quotas and safeguards set in THIS shell are passed on, so they can be tried without
// editing .dev.vars:  PARITY_QUOTA_TEAM_RUNS_PER_DAY=3 npm run cf:preview -- --skip-build
const forwarded = Object.entries(process.env)
  .filter(([name, value]) => /^PARITY_(INGEST|QUOTA|GLOBAL|ARTIFACT)_[A-Z0-9_]+$/.test(name) && value)
  .flatMap(([name, value]) => ['--var', `${name}:${value}`]);
if (forwarded.length > 0) console.log(`cf:preview: passing on ${forwarded.filter((_, i) => i % 2 === 1).map((pair) => pair.split(':')[0]).join(', ')}`);

const child = spawn(
  bin('wrangler'),
  ['dev', '--env', WRANGLER_ENV, '--local', '--port', String(port), '--ip', '127.0.0.1', '--test-scheduled', '--show-interactive-dev-session=false', ...forwarded],
  {
    cwd: APP_DIR,
    stdio: 'inherit',
    env: {
      ...process.env,
      // Only .dev.vars: never let Wrangler fall back to .env / .env.local.
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
      WRANGLER_SEND_METRICS: 'false',
    },
  },
);
console.log(`cf:preview: wrangler dev (pid ${child.pid}) → http://localhost:${port}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
