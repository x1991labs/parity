// Finding: the credential check's control request, recorded as `with_credentials: false` ("sent
// without them, to find out whether the operation answers anyone"), drops only `auth:`. It still
// carries the cookie and the API key configured under `environments.*.headers` / `.query`, and
// when the environment URL has userinfo it carries `Authorization: Basic …` built from that
// userinfo: a credential no other request of the run sends while `auth:` is set.
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-05`;
const S = { bearer: 'BEARER-7f3a9c1e5d2b4a68', cookie: 'COOKIE-0a1b2c3d4e5f6a7b', queryKey: 'QRYKEY-123456789abcdef0', urlPassword: 'URLPASS-9e8d7c6b5a4f3e2d', apiKey: 'APIKEY-5a5a6b6b7c7c8d8d' };

function listen(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null, apiKey: req.headers['x-api-key'] ?? null });
    const out = handler(req);
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.json));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, seen, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function parity(args, cwd, extra = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...extra }; // CI is not passed on
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const basic = `Basic ${Buffer.from(`ci:${S.urlPassword}`).toString('base64')}`;

async function scenario(label, environment, accepts) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const api = (req) => (accepts(req) ? { status: 200, json: { ok: true } } : { status: 401, json: { error: 'unauthorized' } });
    const [b, c] = [await listen(api), await listen(api)];
    const dir = path.join(WORK, label);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: ${environment(b.port)}\n  candidate: ${environment(c.port)}\nsources:\n  - requests: ./calls.yaml\n`);
    writeFileSync(path.join(dir, 'calls.yaml'), 'requests:\n  - { name: account, path: /account }\n  - { name: devices, path: /devices }\n');
    const run = await parity(['compare'], dir, { BEARER: S.bearer, COOKIE: S.cookie, QRYKEY: S.queryKey, URLPASS: S.urlPassword, APIKEY: S.apiKey });
    await Promise.all([b.close(), c.close()]);
    if (/os error 49|could not connect|connection refused/.test(run.out)) { await sleep(10000); continue; }
    const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
    const probes = report.credentials.probes;
    const index = probes.findIndex((p) => p.with_credentials === false);
    console.log(`== ${label}`);
    console.log(`   credentials: ${report.credentials.baseline}/${report.credentials.candidate}; probes: ${JSON.stringify(probes.map((p) => [p.request, p.with_credentials, p.baseline]))}`);
    if (index < 0) { console.log('   no control request was sent'); return null; }
    // Probes go out in order, one request per environment each, before anything else.
    const control = b.seen[index];
    console.log(`   the request recorded as with_credentials:false reached the baseline as: ${control.url}`);
    console.log(`     authorization: ${control.authorization ?? '(none)'} | cookie: ${control.cookie ?? '(none)'} | x-api-key: ${control.apiKey ?? '(none)'}`);
    const others = b.seen.filter((_, i) => i !== index);
    console.log(`     requests of the whole run that carried that Authorization value, the control aside: ${others.filter((r) => r.authorization && r.authorization === control.authorization).length} of ${others.length}`);
    return control;
  }
  throw new Error('could not get a run through (no free local ports)');
}

// A. A bearer token under `auth`, with a session cookie and a key in the query configured beside it.
const a = await scenario(
  'A-cookie-and-query-key',
  (port) => `{ url: "http://127.0.0.1:${port}", auth: { bearer: "\${BEARER}" }, headers: { Cookie: "session=\${COOKIE}" }, query: { api_key: "\${QRYKEY}" } }`,
  (req) => req.headers.authorization === `Bearer ${S.bearer}` || (req.headers.cookie ?? '').includes(S.cookie),
);
// B. An API key under `auth`, and userinfo in the environment URL.
const b = await scenario(
  'B-url-userinfo',
  (port) => `{ url: "http://ci:\${URLPASS}@127.0.0.1:${port}", auth: { header: { name: X-API-Key, value: "\${APIKEY}" } } }`,
  (req) => req.headers['x-api-key'] === S.apiKey || req.headers.authorization === basic,
);
const carriesA = Boolean(a && (a.cookie ?? '').includes(S.cookie) && a.url.includes(S.queryKey));
const carriesB = Boolean(b && b.authorization === basic);
console.log(`\ncontrol carried the configured cookie and query key (A): ${carriesA}; control carried Basic credentials taken from the URL (B): ${carriesB}`);
console.log(carriesA || carriesB ? 'REPRODUCED: the request "without credentials" carries credentials' : 'not reproduced');
process.exit(carriesA || carriesB ? 0 : 1);
