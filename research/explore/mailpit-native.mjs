// EX-1 and state drift on the previously exposed Mailpit target using the native release.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { loadavg } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

const [mode, ...files] = process.argv.slice(2);
if (!['ex1', 'reset', 'no-reset'].includes(mode) || files.length !== 4 || files.some((file) => file.length === 0)) {
  throw new Error('Usage: node mailpit-native.mjs <ex1|reset|no-reset> <mailpit> <previous-parity> <parity-explore> <round-1-swagger>');
}
const [mailpit, previous, explore, swagger] = files.map((file) => path.resolve(file));
if (new Set([mailpit, previous, explore, swagger]).size !== files.length) throw new Error('Use separate files for the binaries and Swagger');
const checksums = {
  [mailpit]: '1666677c911cbbb4d3f1c0f49e94833310dcddafb84c3f29b6d9e1f07aff9a0a',
  [previous]: '890f4f8061634480081f2b5e1debefe64323392460a0c8a086d262bd185e58a1',
  [swagger]: 'b7fdf5de07de54f4505f0d88f72ec1871c258224ccd845b4db39939e205322b5',
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
for (const [file, expected] of Object.entries(checksums)) {
  if (sha256(readFileSync(file)) !== expected) throw new Error(`Checksum mismatch for ${file}`);
}

const run = mkdtempSync('/private/tmp/parity-ex1-mailpit-run.');
const output = path.join(run, 'results');
const project = path.join(run, 'project');
mkdirSync(output);
mkdirSync(project);
copyFileSync(swagger, path.join(project, 'openapi.json'));
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: run, NO_COLOR: '1', TZ: 'UTC' };
const password = randomBytes(24).toString('hex');
const headers = { authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}` };
const authFile = path.join(run, 'auth');
writeFileSync(authFile, execFileSync('/usr/sbin/htpasswd', ['-nbB', 'admin', password], { env }), { mode: 0o600 });

// Keep both reservations until the ports are known. Launch with no inherited Mailpit options.
const slots = await Promise.all(['baseline', 'candidate'].map(async (side) => {
  const reservation = createServer();
  await new Promise((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const { port } = reservation.address();
  return { side, reservation, port, url: `http://127.0.0.1:${port}` };
}));
const [baseline, candidate] = slots;
const children = new Set();
const started = new Date().toISOString();
const loadStart = loadavg();
const snapshots = {};

function child(binary, args, log, childEnv = env) {
  const fd = openSync(path.join(run, log), 'wx', 0o600);
  try {
    const proc = spawn(binary, args, { cwd: project, env: childEnv, stdio: ['ignore', fd, fd] });
    children.add(proc);
    const finished = new Promise((resolve) => {
      proc.once('error', (error) => resolve({ error: error.message }));
      proc.once('exit', (code, signal) => resolve({ code, signal }));
    }).finally(() => children.delete(proc));
    return { proc, finished };
  } finally {
    closeSync(fd);
  }
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    for (const proc of children) proc.kill('SIGTERM');
    process.exit(code);
  });
}

async function fetchLocal(instance, route, options = {}) {
  if (!route.startsWith('/') || route.startsWith('//')) throw new Error('Expected a local relative route');
  const response = await fetch(instance.url + route, {
    ...options, headers: { ...headers, ...options.headers }, redirect: 'error', signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) throw new Error(`${instance.side} ${route} returned HTTP ${response.status}`);
  return response;
}

async function ready(instance) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const { proc } = instance.server;
    if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) throw new Error(`${instance.side} Mailpit exited. See its process log`);
    let interfaces;
    try {
      interfaces = execFileSync('/usr/sbin/lsof', ['-a', '-p', String(proc.pid), '-nP', '-iTCP', '-sTCP:LISTEN', '-Fn'], { env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
    } catch {
      await sleep(250);
      continue;
    }
    const listeners = interfaces.split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1));
    if (listeners.some((address) => !address.startsWith('127.0.0.1:'))) throw new Error(`${instance.side} has a non-loopback listener`);
    if (listeners.includes(`127.0.0.1:${instance.port}`)) {
      try {
        await (await fetchLocal(instance, '/readyz')).text();
        return listeners;
      } catch {
        // The process has bound the listener but has not finished starting.
      }
    }
    await sleep(250);
  }
  throw new Error(`${instance.side} did not come up on its reserved address`);
}

// Synthetic messages used in the original exposed application fixture.
const messages = [
  ['billing@example.com', 'Billing', 'ada@example.com', 'Ada Lovelace', 'Invoice 1001', 'Your invoice 1001 for November is ready.', ['billing', 'invoice']],
  ['billing@example.com', 'Billing', 'grace@example.com', 'Grace Hopper', 'Invoice 1002', 'Your invoice 1002 for November is ready.', ['billing', 'invoice']],
  ['support@example.com', 'Support', 'ada@example.com', 'Ada Lovelace', 'Ticket 77 was closed', 'We closed ticket 77. Reply to reopen it.', ['support']],
  ['noreply@example.com', 'Accounts', 'linus@example.com', 'Linus', 'Confirm your address', 'Use code 482 913 to confirm your address.', ['signup']],
  ['noreply@example.com', 'Accounts', 'grace@example.com', 'Grace Hopper', 'Your password was changed', 'If this was not you, contact support.', ['security']],
  ['billing@example.com', 'Billing', 'linus@example.com', 'Linus', 'Payment failed', 'We could not charge the card ending 4242.', ['billing', 'security']],
];

async function seed(instance) {
  for (const [from, fromName, to, toName, subject, text, tags] of messages) {
    const response = await fetchLocal(instance, '/api/v1/send', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ From: { Email: from, Name: fromName }, To: [{ Email: to, Name: toName }], Subject: subject, Text: text, HTML: `<p>${text}</p>`, Tags: tags }),
    });
    await response.text();
    await sleep(30);
  }
}

async function mailboxBody(instance) {
  const body = await (await fetchLocal(instance, '/api/v1/messages?limit=20')).json();
  const unread = body.unread ?? body.messages_unread;
  if (!Number.isInteger(unread) || !Array.isArray(body.messages) || body.total !== messages.length || body.messages.length !== messages.length) {
    throw new Error(`${instance.side} mailbox count does not match the six-message fixture`);
  }
  return body;
}
async function mailbox(instance) {
  const body = await mailboxBody(instance);
  return { unread: body.unread, total: body.total, subjects: body.messages.map((message) => message.Subject) };
}
const snapshot = async () => Object.fromEntries(await Promise.all(slots.map(async (instance) => [instance.side, await mailbox(instance)])));

async function phase(log, args) {
  const invocation = child(explore, args, log);
  const watchdog = setTimeout(() => invocation.proc.kill('SIGTERM'), 120_000);
  const result = await invocation.finished.finally(() => clearTimeout(watchdog));
  if (result.code !== 0) throw new Error(`Probe failed in ${log}. See output under ${run}`);
}

async function driftBlock(version) {
  const initial = Object.fromEntries(await Promise.all(slots.map(async (instance) => [instance.side, await mailboxBody(instance)])));
  const subject = messages[0][4];
  const fixtureId = (side) => {
    const matching = initial[side].messages.filter((message) => message.Subject === subject);
    if (matching.length !== 1 || typeof matching[0].ID !== 'string' || !/^[\w-]+$/.test(matching[0].ID) || matching[0].Read !== false) {
      throw new Error(`${side} does not have one valid unread fixture message`);
    }
    return matching[0].ID;
  };
  const ids = { baseline: fixtureId('baseline'), candidate: fixtureId('candidate') };
  if (ids.baseline === ids.candidate) throw new Error('The installations gave the fixture the same ID');
  const read = structuredClone(initial);
  for (const side of Object.keys(ids)) {
    for (const field of ['unread', 'messages_unread']) if (field in read[side]) read[side][field]--;
    read[side].messages.find((message) => message.ID === ids[side]).Read = true;
  }
  const config = {
    version: 1,
    environments: Object.fromEntries(slots.map(({ side, url }) => [side, {
      url, auth: { basic: { username: 'admin', password: '${MAILPIT_PASSWORD}' } },
      variables: { message_id: ids[side] },
    }])),
    sources: [{ workflows: './read-message.yaml' }],
    execution: { preflight: false, nondeterminism_check: 'off' },
    report: { include_unchanged_bodies: true },
  };
  if (mode === 'reset') {
    config.state = {
      reset: [{ request: { method: 'PUT', path: '/api/v1/messages', body: { IDs: ['{{message_id}}'], Read: false } } }],
    };
  }
  const list = { method: 'GET', path: '/api/v1/messages', query: { limit: '20' } };
  const workflow = {
    name: 'Read fixture message',
    steps: [
      { id: 'before', request: list },
      { id: 'message', request: { method: 'GET', path: '/api/v1/message/{{message_id}}' } },
      { id: 'after', request: list },
    ],
  };
  writeFileSync(path.join(project, 'parity.yaml'), JSON.stringify(config, null, 2));
  writeFileSync(path.join(project, 'read-message.yaml'), JSON.stringify(workflow, null, 2));
  const results = [];
  for (let number = 1; number <= 20; number++) {
    const reportPath = path.join(output, `report-${number}.json`);
    const invocation = child(previous, ['compare', '--config', 'parity.yaml', '--output', reportPath, '--nonce', 'mailpit-drift', '--no-color'], `compare-${number}.txt`, { ...env, MAILPIT_PASSWORD: password });
    const watchdog = setTimeout(() => invocation.proc.kill('SIGTERM'), 15_000);
    const result = await invocation.finished.finally(() => clearTimeout(watchdog));
    try {
      const report = JSON.parse(readFileSync(reportPath, 'utf8'));
      const [scenario] = report.scenarios;
      if (report.scenarios.length !== 1 || scenario.steps.length !== 3) throw new Error('Expected one three-step scenario');
      const [before, message, after] = scenario.steps;
      if (mode === 'reset') {
        const [reset] = report.state?.steps ?? [];
        if (report.state?.status !== 'prepared' || !reset?.ok || reset.baseline !== '200' || reset.candidate !== '200') {
          throw new Error('Parity did not prepare both environments with the expected 200 reset');
        }
      } else if (report.state?.steps?.some((step) => step.phase === 'reset')) {
        throw new Error('The no-reset block reported a reset');
      }
      const observations = {};
      for (const { side, url } of slots) {
        if (message[side]?.request?.url !== `${url}/api/v1/message/${ids[side]}` || message[side]?.response?.status !== 200) {
          throw new Error(`${side} did not get 200 from its own message route`);
        }
        const beforeBody = before[side]?.response?.body;
        const afterBody = after[side]?.response?.body;
        const expectedBefore = mode === 'reset' || number === 1 ? initial[side] : read[side];
        const beforeMatches = isDeepStrictEqual(beforeBody, expectedBefore);
        const afterMatches = isDeepStrictEqual(afterBody, read[side]);
        observations[side] = {
          before_unread: beforeBody?.unread, after_unread: afterBody?.unread,
          matches_expected_beginning: beforeMatches, matches_expected_end: afterMatches,
        };
      }
      results.push({
        number, exit: result.code, outcome: scenario.outcome, reason: scenario.reason_code ?? null,
        qualified: Object.values(observations).every((value) => value.matches_expected_beginning && value.matches_expected_end),
        state: report.state?.status ?? null, observations,
      });
    } catch (error) {
      results.push({ number, exit: result.code, qualified: false, error: error.message });
      if (result.error || result.signal) break;
    }
  }
  const qualified = results.length === 20 && results.every((result) => result.qualified);
  const outcomes = Object.fromEntries([...new Set(results.map(({ outcome, reason }) => JSON.stringify([outcome, reason])))].map((pair) => [pair, results.filter(({ outcome, reason }) => JSON.stringify([outcome, reason]) === pair).length]));
  writeFileSync(path.join(output, 'native-drift.json'), JSON.stringify({
    mode, qualified, planned_runs: 20, load_start: loadStart, load_end: loadavg(), started, ended: new Date().toISOString(),
    platform: `${process.platform}/${process.arch}`, mailpit_version: version, previous_engine_sha256: checksums[previous],
    initial_unread: Object.fromEntries(Object.entries(initial).map(([side, body]) => [side, body.unread])),
    raw_outcomes: outcomes, results,
  }, null, 2));
  console.log(`${mode}: ${results.filter((result) => result.qualified).length}/20 qualified observations; raw Parity outcomes ${JSON.stringify(outcomes)}`);
  if (!qualified) process.exitCode = 2;
}

console.log(`Isolated Mailpit ${mode} artifacts in ${run}`);
try {
  const version = execFileSync(mailpit, ['version'], { env, encoding: 'utf8' }).trim();
  if (!/\bv1\.34\.0\b/.test(version)) throw new Error(`Unexpected Mailpit version: ${version}`);
  await Promise.all(slots.map(({ reservation }) => new Promise((resolve) => reservation.close(resolve))));
  for (const instance of slots) {
    instance.server = child(mailpit, [
      '--database', path.join(run, `${instance.side}.db`),
      '--listen', `127.0.0.1:${instance.port}`, '--smtp', '127.0.0.1:0',
      '--ui-auth-file', authFile, '--disable-version-check',
    ], `${instance.side}.log`);
  }
  for (const instance of slots) {
    instance.listeners = await ready(instance);
    const served = await fetchLocal(instance, '/api/v1/swagger.json');
    if (sha256(Buffer.from(await served.arrayBuffer())) !== checksums[swagger]) throw new Error(`${instance.side} served a different Swagger description`);
    await seed(instance);
  }
  snapshots.before = await snapshot();
  if (JSON.stringify(snapshots.before.baseline) !== JSON.stringify(snapshots.before.candidate) || snapshots.before.baseline.unread !== messages.length) {
    throw new Error('The seeded mailboxes do not have equivalent state');
  }
  if (mode === 'ex1') {
    writeFileSync(path.join(project, 'parity.yaml'), `version: 1
environments:
  baseline:
    url: ${baseline.url}
    auth: { basic: { username: admin, password: "\${MAILPIT_PASSWORD}" } }
  candidate:
    url: ${candidate.url}
    auth: { basic: { username: admin, password: "\${MAILPIT_PASSWORD}" } }
sources:
  - openapi: ./openapi.json
generation:
  methods: [GET]
  seed: 42
report:
  include_unchanged_bodies: true
`);
    const common = ['--dir', project, '--name', 'mailpit', '--out', output, '--env', `MAILPIT_PASSWORD=${password}`];
    await phase('mailpit-before.txt', ['before', ...common, '--bin', previous]);
    snapshots.after_previous = await snapshot();
    await phase('mailpit-after.txt', ['after', ...common, '--repeats', '20', '--ladder']);
    snapshots.after_probe = await snapshot();
    await phase('the-25-live.txt', ['twenty-five', '--out', output]);
    const result = JSON.parse(readFileSync(path.join(output, 'the-25-live.json'), 'utf8'));
    if (result.operations.length !== 11 || result.operations.some((row) => row.application !== 'mailpit')) {
      throw new Error('Expected 11 Mailpit operations from the original 25 nominations');
    }
    writeFileSync(path.join(output, 'native-run.json'), JSON.stringify({
      started, ended: new Date().toISOString(), load_start: loadStart, load_end: loadavg(),
      platform: `${process.platform}/${process.arch}`, mailpit_version: version,
      source_image_digest: 'sha256:23a2ef85bc50853ab3093645d1d64679afd8887e89da5e48a88940c172591a4e',
      binary_sha256: checksums[mailpit], previous_engine_sha256: checksums[previous],
      probe_sha256: sha256(readFileSync(explore)), swagger_sha256: checksums[swagger],
      listeners: Object.fromEntries(slots.map(({ side, listeners }) => [side, listeners])),
      seeded_messages_per_side: messages.length, snapshots,
      nominated_mailpit_operations: result.operations.length, full_ex1_nominations: 25,
      other_applications_not_run: result.applications_not_run,
    }, null, 2));
    console.log(readFileSync(path.join(run, 'the-25-live.txt'), 'utf8'));
  } else {
    await driftBlock(version);
  }
} finally {
  for (const proc of children) proc.kill('SIGTERM');
  const stopDeadline = setTimeout(() => {
    for (const proc of children) proc.kill('SIGKILL');
  }, 5_000);
  await Promise.all(slots.map(({ server }) => server?.finished)).finally(() => clearTimeout(stopDeadline));
}
