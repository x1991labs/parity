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
//
// It compares twice. First the two instances as they are: they must behave
// identically (exit 0). Then a control: the same workflow again, with the
// candidate's answer to the token step altered in one place, which must be
// reported as a change (exit 1) at exactly that place. The token step is the
// one whose secret the workflow tells Parity not to compare, so the control is
// what shows that instruction covers the secret and nothing next to it.
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WEB = path.join(ROOT, 'apps/web');
const BIN = path.resolve(ROOT, process.env.PARITY_BIN || 'target/debug/parity');
const PORTS = [3401, 3402];
// The control's candidate: the second instance, behind a relay that alters one answer.
const ALTERED_PORT = 3403;
const TOKEN_STEP = /^\/api\/orgs\/[^/]+\/projects\/[^/]+\/tokens$/;
const ALTERED_PATH = '$.token.scope';

if (!existsSync(BIN)) throw new Error(`parity binary not found at ${BIN}`);

const scratch = mkdtempSync(path.join(tmpdir(), 'parity-self-'));
// A dev server given its own build directory rewrites these two tracked files to point at it.
// They are put back as they were, so a run leaves the working tree as it found it.
const REWRITTEN = ['next-env.d.ts', 'tsconfig.json'].map((name) => path.join(WEB, name));
const asFound = REWRITTEN.map((file) => readFileSync(file));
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
  REWRITTEN.forEach((file, index) => {
    if (!readFileSync(file).equals(asFound[index])) writeFileSync(file, asFound[index]);
  });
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

function compare(report, extra = [], env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, ['compare', '--ci', '--config', path.join(HERE, 'parity.yaml'), '--output', report, '--verbose', ...extra], { stdio: 'inherit', cwd: HERE, env });
    child.on('error', reject);
    child.on('close', resolve);
  });
}

/**
 * Relays every request to the instance on `target` unchanged, except that the token created by
 * the workflow's `create_token` step comes back with a different scope. Returns the server and
 * a count of the answers it altered.
 */
function alteredCandidate(target) {
  const state = { altered: 0 };
  const server = createServer((incoming, outgoing) => {
    const upstream = request(
      { host: '127.0.0.1', port: target, method: incoming.method, path: incoming.url, headers: { ...incoming.headers, host: `127.0.0.1:${target}`, 'accept-encoding': 'identity' } },
      (answer) => {
        const parts = [];
        answer.on('data', (part) => parts.push(part));
        answer.on('end', () => {
          let body = Buffer.concat(parts);
          if (incoming.method === 'POST' && TOKEN_STEP.test(incoming.url) && answer.statusCode === 201) {
            const document = JSON.parse(body.toString('utf8'));
            document.token.scope = `${document.token.scope}-and-more`;
            body = Buffer.from(JSON.stringify(document));
            state.altered += 1;
          }
          const headers = { ...answer.headers, 'content-length': String(body.length) };
          delete headers['transfer-encoding'];
          outgoing.writeHead(answer.statusCode, headers);
          outgoing.end(body);
        });
      },
    );
    upstream.on('error', (error) => {
      outgoing.writeHead(502, { 'content-type': 'text/plain' });
      outgoing.end(`relay: ${error.message}`);
    });
    incoming.pipe(upstream);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(ALTERED_PORT, '127.0.0.1', () => resolve({ server, state }));
  });
}

/** The workflow ends on the Team plan and expects to start on Free; put the workspace back. */
async function backToFree(port) {
  const origin = `http://127.0.0.1:${port}`;
  const json = { 'content-type': 'application/json', origin };
  const session = await fetch(`${origin}/api/dev/session`, { method: 'POST', headers: json, body: JSON.stringify({ user: 'admin' }) });
  if (!session.ok) throw new Error(`instance ${port}: sign-in → ${session.status}`);
  const cookie = session.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  const { org } = await session.json();
  const plan = await fetch(`${origin}/api/orgs/${org.id}/billing/dev-plan`, { method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ plan: 'free' }) });
  if (!plan.ok) throw new Error(`instance ${port}: back to the Free plan → ${plan.status} ${await plan.text()}`);
}

/** What is wrong with the control's result, or null when it reported exactly the alteration. */
function controlFault(exit, reportFile, altered) {
  if (altered !== 1) return `the relay altered ${altered} answers, not 1: the token step did not go through it as expected`;
  if (exit !== 1) return `parity exited ${exit}; 1 (behaviour changed) was expected`;
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  const found = report.scenarios.flatMap((scenario) => scenario.steps.flatMap((step) => (step.differences ?? []).map((difference) => `${step.id} ${difference.path}`)));
  const expected = `create_token ${ALTERED_PATH}`;
  if (found.length !== 1 || found[0] !== expected) return `expected exactly one difference, \`${expected}\`; the report has: ${found.join(', ') || 'none'}`;
  if (report.scenarios.some((scenario) => scenario.outcome !== 'changed')) return 'a scenario was not reported as changed';
  return null;
}

let code = 1;
let relay = null;
try {
  await Promise.all(PORTS.map(ready));
  code = await compare(path.join(scratch, 'report.json'));
  if (code !== 0) {
    console.error(`\nself-test failed: parity exited ${code} (0 means the two instances behaved identically)`);
  } else {
    console.log(`\ncontrol: the same workflow, with ${ALTERED_PATH} of the candidate's new token altered. A change must be reported below.\n`);
    await Promise.all(PORTS.map(backToFree));
    relay = await alteredCandidate(PORTS[1]);
    const report = path.join(scratch, 'control.json');
    // The change found here is the expected result, so it is not raised as an annotation on the job.
    const exit = await compare(report, ['--candidate', `http://127.0.0.1:${ALTERED_PORT}`], { ...process.env, GITHUB_ACTIONS: '' });
    const fault = controlFault(exit, report, relay.state.altered);
    if (fault) {
      console.error(`\nself-test failed: the control did not report the altered answer: ${fault}`);
      code = 1;
    } else {
      console.log(`\nself-test passed: identical instances compare equal, and the altered ${ALTERED_PATH} was reported as the only change.`);
    }
  }
} finally {
  relay?.server.close();
  relay?.server.closeAllConnections();
  stop();
}
process.exit(code);
