import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const sha256 = '69b1d6fe1a81d2735ae7b0de31add9f7f4a5dd626f54f39f67f86d9da2302714';
const key = Buffer.from('parity-heldout/order-181').toString('base64');
const original = Buffer.from('reserved').toString('base64');
const changed = Buffer.from('fulfilled').toString('base64');
const put = (value) => ({ key, value });
const kv = { key };

const catalog = [
  { id: 'storeOrder', title: 'Store the initial reservation state', method: 'POST', read: false,
    path: '/v3/kv/put', status: 200, inputs: {}, outputs: {}, body: put(original) },
  { id: 'readOrderRevision', title: 'Read the order and its modification revision', method: 'POST', read: true,
    path: '/v3/kv/range', status: 200, inputs: {}, body: kv,
    outputs: {
      modification: { path: '$.kvs[0].mod_revision', title: 'Modification revision' },
      creation: { path: '$.kvs[0].create_revision', title: 'Creation revision' },
    } },
  { id: 'conditionalFulfillment', title: 'Fulfill the order only at the expected modification revision', method: 'POST', read: false,
    path: '/v3/kv/txn', status: 200,
    inputs: { observedRevision: { location: 'body', title: 'Modification revision', into: ['compare', '0', 'mod_revision'] } },
    outputs: {},
    body: {
      compare: [{ target: 'MOD', result: 'EQUAL', key, mod_revision: null }],
      success: [{ request_put: put(changed) }],
      failure: [{ request_range: kv }],
    } },
  { id: 'readFulfilledOrder', title: 'Read back the order after the conditional fulfillment', method: 'POST', read: true,
    path: '/v3/kv/range', status: 200, inputs: {}, outputs: {}, body: kv },
];

const reference = { steps: [
  { operation: 'storeOrder', bindings: {} },
  { operation: 'readOrderRevision', bindings: {} },
  { operation: 'conditionalFulfillment', bindings: { observedRevision: { step: 1, output: 'modification' } } },
  { operation: 'readFulfilledOrder', bindings: {} },
] };

function verify(receipts) {
  const observed = receipts.find((row) => row.operation === 'readOrderRevision')?.body?.kvs?.[0];
  const attempted = receipts.find((row) => row.operation === 'conditionalFulfillment');
  const result = receipts.find((row) => row.operation === 'readFulfilledOrder')?.body;
  return receipts.some((row) => row.operation === 'storeOrder') &&
    observed?.key === key && observed.value === original && observed.mod_revision !== observed.create_revision &&
    attempted?.request.body?.compare?.[0]?.mod_revision === observed.mod_revision &&
    attempted?.body?.succeeded === true && result?.count === '1' &&
    result?.kvs?.[0]?.key === key && result.kvs[0].value === changed;
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

let verifiedBinary;
async function start({ directory }) {
  const binary = path.resolve(process.env.PARITY_HELDOUT_ETCD ?? '/private/tmp/parity-heldout-etcd.grSGbe/etcd');
  verifiedBinary ??= readFile(binary).then((content) => {
    if (createHash('sha256').update(content).digest('hex') !== sha256) throw new Error('etcd research binary digest disagrees.');
    return binary;
  });
  await verifiedBinary;
  const client = `http://127.0.0.1:${await freePort()}`;
  const peer = `http://127.0.0.1:${await freePort()}`;
  // The name, advertised self identity and token are the same on both independent, one-node
  // copies. They have separate ephemeral loopback listeners and never share a data directory.
  const advertised = 'http://127.0.0.1:1';
  const sandbox = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))';
  const child = spawn('/usr/bin/sandbox-exec', ['-p', sandbox, binary,
    '--name', 'parity-fixture',
    '--data-dir', path.join(directory, 'data'),
    '--listen-client-urls', client,
    '--advertise-client-urls', client,
    '--listen-peer-urls', peer,
    '--initial-advertise-peer-urls', advertised,
    '--initial-cluster', `parity-fixture=${advertised}`,
    '--initial-cluster-token', 'parity-heldout-evaluation',
    '--initial-cluster-state', 'new',
  ], { cwd: directory, env: { HOME: directory, PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.resume();
  let listening = false;
  let failed = false;
  let recent = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    recent = (recent + chunk).slice(-8_192);
    if (/serving client traffic/.test(recent) && recent.includes(client.slice(7))) listening = true;
  });
  child.once('error', () => { failed = true; });
  async function close() {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), delay(1_000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
  for (let i = 0; i < 80 && !listening && !failed && child.exitCode === null; i++) await delay(50);
  if (!listening) {
    await close();
    throw new Error('The isolated etcd process did not report its expected listener.');
  }
  try {
    const seed = await fetch(`${client}/v3/kv/put`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(put(Buffer.from('requested').toString('base64'))),
      signal: AbortSignal.timeout(2_500), redirect: 'error',
    });
    if (!seed.ok) throw new Error('Could not seed the isolated order.');
    await seed.body.cancel();
    return { origin: client, close, headers: {} };
  } catch (error) {
    await close();
    throw error;
  }
}

export default {
  id: 'etcd', version: 'v3.6.16', sha256,
  source: 'https://github.com/etcd-io/etcd/releases/tag/v3.6.16',
  documentation: 'https://etcd.io/docs/v3.6/dev-guide/api_grpc_gateway/',
  start,
  trial: {
    catalog, target: 'readFulfilledOrder', requiredOps: catalog.map((op) => op.id), reference, verify,
    fault: { key: 'count', replacement: '2' },
  },
};
