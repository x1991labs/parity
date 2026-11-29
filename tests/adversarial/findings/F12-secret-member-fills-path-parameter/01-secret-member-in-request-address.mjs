// Self-contained reproduction. Two HTTP servers on 127.0.0.1 (ephemeral ports), a scratch
// project, and the `parity` binary built from HEAD. Nothing leaves loopback. Exit 0: the
// defect reproduced. Exit 1: it did not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const servers = [];

/** A server whose handler returns a JSON value (200), `{ status, body }`, or null (404). Every request is logged. */
function serve(handler) {
  const log = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      log.push(`${req.method} ${req.url}`);
      const url = new URL(req.url, 'http://x');
      let out;
      try {
        out = handler({ method: req.method, path: url.pathname, query: url.searchParams, body: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      } catch (e) {
        out = { status: 500, body: { error: String(e) } };
      }
      if (out === undefined || out === null) out = { status: 404, body: { error: 'not found' } };
      if (!(typeof out === 'object' && !Array.isArray(out) && 'status' in out && 'body' in out)) out = { status: 200, body: out };
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, log })));
}
const closeAll = () => Promise.all(servers.map((s) => new Promise((r) => s.close(r))));

/** Runs the binary. `CI` is not passed on: it changes what the CLI does. */
function parity(args, cwd, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** A scratch project: an OpenAPI description (or other files) and parity.yaml. */
function project(name, { paths, baseline, candidate, config = '', generation = 'generation: { variations: [valid], random_valid: 0 }', files = {} }) {
  const dir = path.join(HERE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (paths) writeFileSync(path.join(dir, 'openapi.json'), JSON.stringify({ openapi: '3.0.3', info: { title: name, version: '1' }, paths }, null, 1));
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${baseline.url}" }\n  candidate: { url: "${candidate.url}" }\nsources:\n  - openapi: ./openapi.json\n${generation}\n${config}\n`);
  return dir;
}

/** `parity compare`, repeated while this shared machine has no free loopback port (os error 49). */
async function compare(dir, logs = [], args = []) {
  for (let attempt = 0; ; attempt++) {
    for (const log of logs) log.length = 0;
    const out = await parity(['compare', '--quiet', ...args], dir);
    let report = null;
    let text = '';
    try {
      text = readFileSync(path.join(dir, '.parity/report.json'), 'utf8');
      report = JSON.parse(text);
    } catch {}
    const starved = /os error 49|Can't assign requested address/.test(text + out.stdout + out.stderr);
    if (!starved || attempt >= 40) return { ...out, report, text };
    await new Promise((r) => setTimeout(r, 4000));
  }
}
const scenario = (report, id) => report.scenarios.find((s) => s.id === id);
const verdict = (s) => (s ? `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.matched ? ` (matched: ${s.matched})` : ''}` : 'no such scenario');
const sent = (s, env) => (s?.steps ?? []).map((st) => (st[env]?.request ? `${st[env].request.method} ${new URL(st[env].request.url).pathname}${new URL(st[env].request.url).search} -> ${st[env].response?.status ?? 'no answer'}` : 'not sent')).join('; ') || 'not sent';
const uniq = (log) => [...new Set(log)].join(', ');
const op = (parameters = [], extra = {}) => ({ parameters, responses: { 200: { description: 'ok', content: { 'application/json': { schema: {} } } } }, ...extra });
const P = (name, schema = { type: 'string' }, extra = {}) => ({ name, in: 'path', required: true, schema, ...extra });
const Q = (name, schema = { type: 'string' }, extra = {}) => ({ name, in: 'query', schema, ...extra });
/** `GET <prefix>/<value>`: the item of `list` whose `key` is that value, or 404. */
const itemOf = (list, key, prefix) => (r) => {
  if (!r.path.startsWith(`${prefix}/`)) return null;
  const value = decodeURIComponent(r.path.slice(prefix.length + 1));
  return list.find((x) => String(x[key]) === value) ?? { status: 404, body: { error: 'no such item' } };
};
let reproduced = true;
const check = (label, ok) => {
  console.log(`${ok ? 'REPRODUCED' : 'NOT REPRODUCED'}: ${label}`);
  if (!ok) reproduced = false;
};
const finish = async () => {
  await closeAll();
  console.log(reproduced ? '\nRESULT: defect reproduced (exit 0)' : '\nRESULT: defect did NOT reproduce (exit 1)');
  process.exit(reproduced ? 0 : 1);
};

// FINDING 01. Item 6 fills a path parameter from the list item's member OF THE SAME NAME
// (identity.rs existing_for). When that member is one the engine itself treats as a secret
// (`token`, `password`, `secret`, `api_key`...: redact.rs DEFAULT_FIELDS), its value is copied
// into the request address. Redaction by member name covers bodies and query parameters, not a
// path segment, so the value is written in clear in report.json, in the HTML report and in the
// copy that `parity upload` sends at the default disclosure level.
const SECRET = 'Zq7hT2mV9xLp4Rw8Kd3Nf6Yb'; // not a configured credential, not a recognised key shape
const tokens = (label) => [
  { id: 1, name: 'ci', token: SECRET, label },
  { id: 2, name: 'ops', token: 'Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8', label },
];
const api = (list) => (r) => (r.path === '/tokens' ? list : itemOf(list, 'token', '/tokens')(r));
// The two environments differ in `label` only, so that the report keeps the answers and the
// redaction of the same value inside a body can be seen next to the address.
const baseline = await serve(api(tokens('one')));
const candidate = await serve(api(tokens('two')));
const dir = project('work-01', {
  baseline,
  candidate,
  paths: { '/tokens': { get: op() }, '/tokens/{token}': { get: op([P('token')]) } },
});
const run = await compare(dir, [baseline.log, candidate.log]);
const item = scenario(run.report, 'openapi:GET /tokens/{token}#valid');
const count = (text) => text.split(SECRET).length - 1;
console.log(`item read sent to the baseline:  ${sent(item, 'baseline')}`);
console.log(`item read sent to the candidate: ${sent(item, 'candidate')}`);
console.log(`the same value inside the answer, as the report shows it: ${JSON.stringify(item?.steps[0]?.baseline?.response?.body)}`);
console.log(`request address in report.json: ${item?.steps[0]?.baseline?.request?.url}`);
console.log(`occurrences of the secret in .parity/report.json: ${count(run.text)}`);
const html = await parity(['report', '--format', 'html'], dir);
console.log(`occurrences in \`parity report --format html\`: ${count(html.stdout)}`);

// The upload at the default disclosure level, captured by a local server standing in for the workspace.
let uploaded = '';
const workspace = await serve((r) => {
  if (r.method === 'POST' && r.path === '/api/v1/ingest') {
    uploaded = r.body;
    return { status: 200, body: { run: { url: 'http://127.0.0.1/local' } } };
  }
  return null;
});
const up = await parity(['upload', '--api-url', workspace.url], dir, { PARITY_TOKEN: 'local-capture-only' });
console.log(`\`parity upload\` (default level "differences") exit ${up.code}; payload ${uploaded.length} bytes; occurrences of the secret in it: ${count(uploaded)}`);
let shared = null;
try { shared = JSON.parse(uploaded).run?.shared ?? null; } catch {}
console.log(`disclosure level recorded in the uploaded copy: ${shared}`);

check('the secret-named member was copied into the request address', (item?.steps[0]?.baseline?.request?.url ?? '').includes(SECRET));
check('the engine redacts that very value in the body ([REDACTED]) and prints it in the address', item?.steps[0]?.baseline?.response?.body?.token === '[REDACTED]' && count(run.text) > 0);
check('the secret is in the HTML report', count(html.stdout) > 0);
check('the secret is in the upload at the default disclosure level', count(uploaded) > 0);
// Case 2: the credential IN USE (configured as `auth.bearer`, so the engine knows its literal
// value and scrubs it from every text). The API lists the caller's sessions with their tokens.
// The bound value is percent-encoded in the address, the literal no longer matches, and the
// credential is in the report in an encoding anyone can reverse. A search for the literal
// (which is what acceptance.mjs:340 does for H5) does not see it.
{
  const CREDENTIAL = 'q9+Zt/4mVx==Lp7Rw2Kd8Nf';
  const sessions = [{ id: 1, device: 'ci', token: CREDENTIAL }];
  const guarded = (r) => {
    if (r.headers.authorization !== `Bearer ${CREDENTIAL}`) return { status: 401, body: { error: 'unauthorized' } };
    return r.path === '/sessions' ? sessions : itemOf(sessions, 'token', '/sessions')(r);
  };
  const [b2, c2] = [await serve(guarded), await serve(guarded)];
  const dir2 = project('work-01/credential-in-use', { baseline: b2, candidate: c2, paths: { '/sessions': { get: op() }, '/sessions/{token}': { get: op([P('token')]) } } });
  // The credential comes from the environment, as in a real project.
  const yaml = readFileSync(path.join(dir2, 'parity.yaml'), 'utf8').replace(/\{ url: "([^"]+)" \}/g, '{ url: "$1", auth: { bearer: "${API_TOKEN}" } }');
  writeFileSync(path.join(dir2, 'parity.yaml'), yaml);
  let out;
  let text = '';
  for (let attempt = 0; attempt < 40; attempt++) {
    out = await parity(['compare', '--quiet'], dir2, { API_TOKEN: CREDENTIAL });
    text = readFileSync(path.join(dir2, '.parity/report.json'), 'utf8');
    if (!/os error 49/.test(text)) break;
    await new Promise((r) => setTimeout(r, 4000));
  }
  const report = JSON.parse(text);
  const read = scenario(report, 'openapi:GET /sessions/{token}#valid');
  const encoded = encodeURIComponent(CREDENTIAL);
  console.log(`\ncredential in use: ${CREDENTIAL}`);
  console.log(`item read: ${verdict(read)}; address in report.json: ${read?.steps[0]?.baseline?.request?.url}`);
  console.log(`occurrences in report.json: literal ${text.split(CREDENTIAL).length - 1}, percent-encoded (${encoded}) ${text.split(encoded).length - 1}`);
  check('the credential in use is in the report, percent-encoded, where a literal search does not find it', text.split(CREDENTIAL).length - 1 === 0 && text.split(encoded).length - 1 > 0);
}
await finish();
