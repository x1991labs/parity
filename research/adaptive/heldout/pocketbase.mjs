import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const version = '0.39.9';
const source = 'https://github.com/pocketbase/pocketbase/releases/download/v0.39.9/pocketbase_0.39.9_darwin_arm64.zip';
const sha256 = 'bf12c774649be417345b6d60e97361ea0bf2ab167b442b0ecd8cd39c6b0f5835';
const executableSha256 = '45299ddf90af5a52dbca4ea62c5020c9de6606f16dded91e6849d2d4b4c01de7';
const defaultBinary = '/private/tmp/parity-adaptive-pocketbase-0.39.9/pocketbase';
const runFile = promisify(execFile);
const equipmentPath = '/api/collections/parity_equipment/records';
const checkoutPath = '/api/collections/parity_checkouts/records';
const activeId = 'pxactiveequip01';
const archivedId = 'pxarchivedeqp01';
const activeCode = 'STUDIO-7';
const archivedCode = 'ARCHIVE-2';
const checkoutTitle = 'Studio equipment checkout';

const migration = `
migrate((app) => {
  const equipment = new Collection({
    name: "parity_equipment",
    type: "base",
    listRule: "",
    viewRule: "",
    fields: [
      { name: "code", type: "text", required: true },
      { name: "active", type: "bool" },
    ],
  });
  app.save(equipment);
  for (const row of [
    { id: "${activeId}", code: "${activeCode}", active: true },
    { id: "${archivedId}", code: "${archivedCode}", active: false },
  ]) {
    const record = new Record(equipment);
    for (const key of Object.keys(row)) record.set(key, row[key]);
    app.save(record);
  }

  const checkouts = new Collection({
    name: "parity_checkouts",
    type: "base",
    viewRule: "",
    createRule: '@request.body.status = "requested"',
    updateRule: 'status = "requested" && @request.body.status = "checked_out"',
    fields: [
      { name: "equipment", type: "relation", required: true, maxSelect: 1, collectionId: equipment.id },
      { name: "title", type: "text", required: true },
      { name: "status", type: "select", required: true, maxSelect: 1, values: ["requested", "checked_out"] },
    ],
  });
  app.save(checkouts);

  // Prevent PocketBase from opening its first-run installer or printing an installer token.
  const localInstallerAccount = new Record(app.findCollectionByNameOrId("_superusers"));
  localInstallerAccount.setEmail("pocketbase-fixture@example.test");
  localInstallerAccount.setRandomPassword();
  app.save(localInstallerAccount);
});
`;

const requiredOps = ['equipment_list', 'checkout_create', 'checkout_complete', 'checkout_read'];
const catalog = [
  {
    id: 'equipment_list', title: 'List equipment with active items first',
    method: 'GET', path: equipmentPath, read: true, status: 200, inputs: {},
    query: { sort: '-active,code', fields: 'id,code,active' },
    outputs: {
      equipment_id: { path: '$.items[0].id', title: 'Active equipment record ID' },
      archived_equipment_id: { path: '$.items[1].id', title: 'Archived equipment record ID' },
    },
  },
  {
    id: 'checkout_create', title: 'Request checkout of one equipment record',
    method: 'POST', path: checkoutPath, read: false, status: 200,
    body: { title: checkoutTitle, status: 'requested' },
    query: { fields: 'id,equipment,title,status' },
    inputs: { equipment_id: { location: 'body', into: ['equipment'], title: 'Active equipment record ID' } },
    outputs: { checkout_id: { path: '$.id', title: 'Requested checkout record ID' } },
  },
  {
    id: 'checkout_complete', title: 'Check out a pending equipment request',
    method: 'PATCH', path: checkoutPath + '/{checkout_id}', read: false, status: 200,
    body: { status: 'checked_out' },
    query: { fields: 'id,equipment,title,status' },
    inputs: { checkout_id: { location: 'path', title: 'Requested checkout record ID' } },
    outputs: { checkout_id: { path: '$.id', title: 'Completed checkout record ID' } },
  },
  {
    id: 'checkout_read', title: 'Read checkout state with the related equipment code',
    method: 'GET', path: checkoutPath + '/{checkout_id}', read: true, status: 200,
    query: { expand: 'equipment', fields: 'title,status,expand.equipment.code' },
    inputs: { checkout_id: { location: 'path', title: 'Completed checkout record ID' } },
    outputs: {},
  },
];

const reference = {
  steps: [
    { operation: requiredOps[0], bindings: {} },
    { operation: requiredOps[1], bindings: { equipment_id: { step: 0, output: 'equipment_id' } } },
    { operation: requiredOps[2], bindings: { checkout_id: { step: 1, output: 'checkout_id' } } },
    { operation: requiredOps[3], bindings: { checkout_id: { step: 2, output: 'checkout_id' } } },
  ],
};

function verify(receipts) {
  if (receipts.length !== requiredOps.length ||
      receipts.some((entry, index) => entry.operation !== requiredOps[index] || entry.status !== 200)) return false;
  const [listed, created, completed, observed] = receipts;
  const recordId = created.body?.id;
  if (typeof recordId !== 'string' || !/^[a-z0-9]{15}$/.test(recordId)) return false;
  const item = listed.body?.items?.[0];
  const decoy = listed.body?.items?.[1];
  const readback = observed.body;
  return listed.request?.path === equipmentPath &&
    listed.body?.items?.length === 2 &&
    item?.id === activeId && item.code === activeCode && item.active === true &&
    decoy?.id === archivedId && decoy.code === archivedCode && decoy.active === false &&
    created.request?.path === checkoutPath &&
    created.request.body?.equipment === item.id &&
    created.body.equipment === item.id && created.body.title === checkoutTitle && created.body.status === 'requested' &&
    completed.request?.path === checkoutPath + '/' + recordId &&
    completed.request.body?.status === 'checked_out' &&
    completed.body?.id === recordId && completed.body.equipment === item.id &&
    completed.body.title === checkoutTitle && completed.body.status === 'checked_out' &&
    observed.request?.path === checkoutPath + '/' + recordId &&
    readback?.title === checkoutTitle && readback.status === 'checked_out' &&
    readback.expand?.equipment?.code === activeCode;
}

let verification;
function pinnedBinary() {
  verification ??= (async () => {
    const executable = path.resolve(process.env.PARITY_POCKETBASE_BIN ?? defaultBinary);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(executable)) hash.update(chunk);
    if (hash.digest('hex') !== executableSha256) throw new Error('PocketBase executable SHA-256 does not match.');
    return executable;
  })();
  return verification;
}

async function listenerPort(pid) {
  try {
    const { stdout } = await runFile('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], {
      timeout: 500, maxBuffer: 8 * 1024,
    });
    const matching = stdout.split('\n').filter((line) => line.startsWith('n'));
    if (matching.length !== 1) return null;
    return /^n127\.0\.0\.1:(\d+)$/.exec(matching[0])?.[1] ?? null;
  } catch {
    return null;
  }
}

async function start({ directory }) {
  const executable = await pinnedBinary();
  const migrations = path.join(directory, 'migrations');
  await mkdir(migrations, { recursive: true });
  await writeFile(path.join(migrations, '1795968000_parity_fixture.js'), migration, { mode: 0o600 });
  const child = spawn(executable, ['serve', '--http=127.0.0.1:0',
    '--dir=' + path.join(directory, 'data'), '--migrationsDir=' + migrations,
    '--publicDir=' + path.join(directory, 'public'), '--hooksDir=' + path.join(directory, 'hooks'),
    '--queryTimeout=2', '--indexFallback=false'], {
    cwd: directory, stdio: 'ignore', env: { HOME: directory, PATH: '/usr/bin:/bin', NO_COLOR: '1' },
  });
  let stopped = false;
  const exited = new Promise((resolve) => {
    const finish = () => { stopped = true; resolve(); };
    child.once('error', finish);
    child.once('exit', finish);
  });
  async function close() {
    if (stopped) return;
    child.kill('SIGTERM');
    await Promise.race([exited, delay(1_000, undefined, { ref: false })]);
    if (!stopped) {
      child.kill('SIGKILL');
      await exited;
    }
  }
  try {
    const deadline = performance.now() + 8_000;
    while (!stopped && performance.now() < deadline) {
      const port = child.pid ? await listenerPort(child.pid) : null;
      if (port) {
        const origin = 'http://127.0.0.1:' + port;
        const health = await fetch(origin + '/api/health', {
          redirect: 'error', signal: AbortSignal.timeout(500),
        }).catch(() => null);
        const ready = health?.ok;
        await health?.body?.cancel();
        if (ready) return { origin, headers: {}, close };
      }
      await delay(40);
    }
    throw new Error('PocketBase did not become ready on an owned loopback listener.');
  } catch (error) {
    await close();
    throw error;
  }
}

export default {
  id: 'pocketbase', version, source, sha256, start,
  trial: { catalog, target: requiredOps[3], requiredOps, reference, verify,
    fault: { key: 'status', replacement: 'requested' } },
};
