#!/usr/bin/env node
// Generates the demonstration reports used by the web workspace, the landing
// page demo and the seed script. Every report is produced by the real engine
// against the Shop API example; only timestamps are shifted afterwards so the
// history reads as a week of work. Nothing here is customer data.
//
//   cargo build && node scripts/make-fixtures.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop, CHANGES } from '../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');
const OUT = path.join(ROOT, 'apps/web/fixtures/reports');
const sha = (label) => createHash('sha1').update(`shop-api:${label}`).digest('hex');
const MAIN = ['main@1', 'main@2', 'main@3', 'main@4'].map(sha);

const RUNS = [
  { name: '01-pr-118-currency', hoursAgo: 212, pr: 118, branch: 'feat/product-currency', base: MAIN[0], head: sha('pr118'), flags: ['product_currency', 'random_ids'] },
  { name: '02-main', hoursAgo: 190, branch: 'main', base: MAIN[0], head: MAIN[1], flags: [] },
  { name: '03-pr-121-totals', hoursAgo: 141, pr: 121, branch: 'refactor/order-totals', base: MAIN[1], head: sha('pr121-a'), flags: ['float_tax', 'discount_not_persisted', 'random_ids'] },
  { name: '04-pr-121-totals-fix', hoursAgo: 118, pr: 121, branch: 'refactor/order-totals', base: MAIN[1], head: sha('pr121-b'), flags: ['float_tax', 'random_ids'] },
  { name: '05-pr-124-payments', hoursAgo: 70, pr: 124, branch: 'fix/payment-retries', base: MAIN[2], head: sha('pr124'), flags: ['duplicate_payments', 'cancel_returns_200', 'random_ids'] },
  { name: '06-pr-127-outage', hoursAgo: 27, pr: 127, branch: 'chore/upgrade-runtime', base: MAIN[2], head: sha('pr127'), candidateDown: true, flags: [] },
  { name: '07-pr-128-release', hoursAgo: 2, pr: 128, branch: 'release/2.0', base: MAIN[3], head: sha('pr128'), flags: Object.keys(CHANGES) },
];

function listen(shop) {
  return new Promise((resolve) => shop.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${shop.server.address().port}`)));
}

function run(args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env }, stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', resolve);
  });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const spec of RUNS) {
  const baseline = createShop({ variant: 'baseline' });
  const candidate = createShop({ variant: 'baseline', flags: spec.flags });
  const baselineUrl = await listen(baseline);
  const candidateUrl = spec.candidateDown ? 'http://127.0.0.1:9' : await listen(candidate);
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-fixture-'));
  cpSync(path.join(ROOT, 'examples/shop-api'), dir, { recursive: true, filter: (src) => !src.includes('.parity') });
  const env = {
    GITHUB_REPOSITORY: 'x1991labs/shop-api',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: String(9100 + RUNS.indexOf(spec)),
    GITHUB_HEAD_REF: spec.branch,
    GITHUB_REF: spec.pr ? `refs/pull/${spec.pr}/merge` : 'refs/heads/main',
  };
  const code = await run(['compare', '--ci', '--baseline', baselineUrl, '--candidate', candidateUrl, '--baseline-revision', spec.base, '--candidate-revision', spec.head, '--nonce', `demo${RUNS.indexOf(spec)}`], dir, env);
  const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  // Present the environments the way a CI job would see them, and place the run in the past.
  const text = JSON.stringify(report).replaceAll(baselineUrl, 'http://localhost:8080').replaceAll(candidateUrl, 'http://localhost:8081');
  const shifted = JSON.parse(text);
  const started = new Date(Date.UTC(2026, 10, 28, 12, 0, 0) - spec.hoursAgo * 3_600_000);
  shifted.run.started_at = started.toISOString().replace('.000Z', 'Z');
  shifted.run.finished_at = new Date(started.getTime() + Math.max(shifted.run.duration_ms, 1800 + spec.hoursAgo * 7)).toISOString().replace('.000Z', 'Z');
  shifted.run.duration_ms = new Date(shifted.run.finished_at) - started;
  shifted.run.id = `run_${createHash('sha1').update(spec.name).digest('hex').slice(0, 24)}`;
  writeFileSync(path.join(OUT, `${spec.name}.json`), JSON.stringify(shifted));
  console.log(`${spec.name.padEnd(26)} exit ${code}  ${shifted.summary.changed} changed · ${shifted.summary.errors} errors · ${shifted.summary.inconclusive} inconclusive · ${shifted.summary.unchanged} unchanged`);
  baseline.server.close();
  candidate.server.close();
  rmSync(dir, { recursive: true, force: true });
}
