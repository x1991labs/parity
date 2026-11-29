import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const version = '26.11.3';
const source = `https://github.com/usememos/memos/releases/download/${version}/memos_${version}_darwin_arm64.tar.gz`;
const sha256 = 'bfb9a69d71b109bac9d5f4f5240dfe3610ddf35fff02f8fdcceceb0ddaf4d458';
const binary = process.env.PARITY_HELDOUT_MEMOS_BIN ?? `/private/tmp/parity-native-memos-${version}/memos`;
const binarySha256 = '246cbf522c7fd6d4c33d34c33e91f911a94ef051b9e6c6f3ec1490a507d71fc1';
const sandbox = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))';
const localAddress = '127.0.0.1';

async function unusedPort() {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen({ host: localAddress, port: 0 }, resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForListener(child, port, stopped) {
  const deadline = Date.now() + 8_000;
  while (!stopped() && Date.now() < deadline) {
    try {
      const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', String(child.pid),
        `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'], { timeout: 800 });
      if (stdout.split('\n').includes(`n${localAddress}:${port}`)) return;
    } catch (error) {
      if (error.code !== 1) throw new Error('Could not verify the isolated Memos listener.');
    }
    await setTimeout(40);
  }
  throw new Error('The isolated Memos process never opened its loopback listener.');
}

async function bootstrap(origin) {
  const username = 'paritybench';
  const password = randomBytes(24).toString('hex');
  const post = async (endpoint, body) => fetch(`${origin}${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(2_500),
  });
  const user = await post('/api/users', { username, password, role: 'ADMIN', state: 'NORMAL' });
  if (!user.ok) throw new Error(`Memos fixture account creation failed with HTTP ${user.status}.`);
  await user.body.cancel();
  const signIn = await post('/api/auth/signin', { passwordCredentials: { username, password } });
  if (!signIn.ok) throw new Error(`Memos fixture sign-in failed with HTTP ${signIn.status}.`);
  const { accessToken } = await signIn.json().catch(() => { throw new Error('The fixture session did not return JSON.'); });
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('The fixture session has no access token.');
  return { authorization: `Bearer ${accessToken}` };
}

let verifiedBinary;

async function checkBinary() {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  if (hash.digest('hex') !== binarySha256) throw new Error('The Memos executable SHA-256 does not match the pinned release.');
}

async function start({ directory }) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('The Memos fixture requires Darwin ARM64.');
  await (verifiedBinary ??= checkBinary());
  const data = await mkdtemp(path.join(directory, 'memos-'));
  const port = await unusedPort();
  const origin = `http://${localAddress}:${port}`;
  const child = spawn('/usr/bin/sandbox-exec', ['-p', sandbox, binary, '--addr', localAddress,
    '--port', String(port), '--data', data, '--driver', 'sqlite', '--config-apply', 'off',
    '--trusted-proxies', 'none'], {
    cwd: data,
    env: { HOME: data, TMPDIR: data, PATH: '/usr/bin:/bin' },
    stdio: 'ignore',
  });
  let stopped = false;
  const closed = new Promise((resolve) => {
    const stop = () => {
      stopped = true;
      resolve();
    };
    child.once('error', stop);
    child.once('close', stop);
  });
  const close = async () => {
    if (stopped) return;
    child.kill('SIGTERM');
    await Promise.race([closed, setTimeout(750, null, { ref: false })]);
    if (!stopped) child.kill('SIGKILL');
    await closed;
  };
  try {
    await waitForListener(child, port, () => stopped);
    return { origin, headers: await bootstrap(origin), close };
  } catch (error) {
    await close();
    throw error;
  }
}

const parentContent = 'Parity held-out parent note';
const replyContent = 'Parity held-out reply note';
const createMemo = {
  method: 'POST', read: false, path: '/api/memos', status: 200,
};
const catalog = [
  {
    ...createMemo,
    id: 'createMemo', title: 'Create a Markdown memo',
    inputs: {},
    outputs: {
      memoName: { path: '$.name', title: 'Memo resource name' },
      memoId: { path: '$.name', title: 'Memo ID', removePrefix: 'memos/' },
    },
    body: { content: parentContent, visibility: 'PRIVATE' },
  },
  {
    ...createMemo,
    id: 'createComment', title: 'Create a Markdown memo with a parent',
    inputs: { parent: { location: 'body', title: 'Memo resource name', into: ['parent'] } },
    outputs: {
      memoName: { path: '$.name', title: 'Memo resource name' },
      memoId: { path: '$.name', title: 'Memo ID', removePrefix: 'memos/' },
    },
    body: { content: replyContent, visibility: 'PRIVATE' },
  },
  {
    id: 'getMemo', title: 'Get a memo', method: 'GET', read: true, path: '/api/memos/{memo}', status: 200,
    inputs: { memo: { location: 'path', title: 'Memo ID' } },
    outputs: {},
  },
];

const target = 'getMemo';
const requiredOps = catalog.map(({ id }) => id);
const reference = {
  steps: [
    { operation: 'createMemo', bindings: {} },
    { operation: 'createComment', bindings: { parent: { step: 0, output: 'memoName' } } },
    { operation: target, bindings: { memo: { step: 1, output: 'memoId' } } },
  ],
};

function verify(receipts) {
  if (receipts.length !== requiredOps.length || receipts.some((receipt, index) =>
    receipt.operation !== requiredOps[index] || receipt.status !== 200)) return false;
  const [parent, comment, read] = receipts.map(({ body }) => body);
  const isMemo = (memo) => typeof memo?.name === 'string' && /^memos\/[A-Za-z0-9][A-Za-z0-9_-]*$/.test(memo.name);
  return isMemo(parent) && isMemo(comment) && parent.name !== comment.name
    && !parent.parent && parent.content === parentContent
    && receipts[1].request.body?.parent === parent.name
    && comment.parent === parent.name && comment.content === replyContent
    && receipts[2].request.path === `/api/${comment.name}`
    && read?.name === comment.name && read.parent === parent.name
    && read.content === replyContent && read.visibility === 'PRIVATE';
}

export default {
  id: 'memos', version, source, sha256, start,
  evidence: {
    release: `https://github.com/usememos/memos/releases/expanded_assets/${version}`,
    binarySha256,
    deploy: 'https://usememos.com/docs/deploy/binary',
    protocol: `https://github.com/usememos/memos/blob/${version}/proto/api/memo_service.proto#L323-L331`,
    create: 'https://usememos.com/docs/api/latest/memoservice/CreateMemo',
    read: 'https://usememos.com/docs/api/latest/memoservice/GetMemo',
    comments: 'https://usememos.com/docs/integrations/api-access',
    bootstrap: [
      'https://usememos.com/docs/api/latest/userservice/CreateUser',
      'https://usememos.com/docs/api/latest/authservice/SignIn',
    ],
    constraints: 'One creation route branches on a parent field. A parent must be readable and active. The API returns a full resource name, while GetMemo expects its last segment. Both the parent and child are independently issued resources of the same type.',
    comparison: 'GetMemo documents no response field projection. The raw readback includes generated resource names and timestamps.',
  },
  trial: {
    catalog, target, requiredOps, reference, verify,
    fault: { key: 'content', replacement: 'Parity held-out altered reply note' },
  },
};
