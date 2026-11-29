// End-to-end: nothing the real `parity` binary writes or prints holds a secret.
//
// Each test plants distinctive values where a deployment has them (configured credentials in
// every form, tokens the application issues, a member the configuration redacts, credentials
// inside recordings) and then searches everything the binary wrote and printed, in every
// spelling a value travels in. The applications are synthetic servers on loopback, started here.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');

const servers = [];
after(() => servers.forEach((s) => s.close()));

/** A server on loopback. `handler(request)` gets `{ method, url, path, query, headers, body }`. */
function listen(handler) {
  const log = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const request = { method: req.method, url: req.url, path: url.pathname, query: url.searchParams, headers: req.headers, body: raw };
      log.push(request);
      const reply = handler(request) ?? { status: 404, json: { error: 'not found' } };
      const headers = { ...(reply.headers ?? {}) };
      if (reply.text !== undefined) {
        res.writeHead(reply.status ?? 200, { 'content-type': 'text/plain', ...headers });
        res.end(reply.text);
      } else if (reply.status === 204) {
        res.writeHead(204, headers);
        res.end();
      } else {
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(reply.json ?? {}));
      }
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, log })));
}

/** Runs the CLI. Nothing of this process's environment is passed on but what is named. */
function parity(args, { cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
  });
}

function project(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-secrets-'));
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), contents);
  }
  return dir;
}

function filesUnder(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full, base) : [path.relative(base, full)];
  });
}

/** The spellings a value travels in. */
function spellings(secret) {
  const strict = [...Buffer.from(secret)].map((b) => (/[A-Za-z0-9\-._~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
  const lower = strict.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const form = strict.replace(/%20/g, '+');
  const json = JSON.stringify(secret).slice(1, -1);
  const html = secret.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return [...new Set([secret, strict, lower, form, encodeURIComponent(secret), json, html])];
}

/** Every place among `outputs` (name → text) that holds `secret` in any spelling. */
function placesOf(secret, outputs) {
  const forms = spellings(secret);
  return Object.entries(outputs).filter(([, text]) => forms.some((form) => text.includes(form))).map(([name]) => name);
}

function assertNowhere(secrets, outputs) {
  const found = [];
  for (const [what, secret] of Object.entries(secrets)) {
    const places = placesOf(secret, outputs);
    if (places.length) found.push(`${what} (${secret}): ${places.join(', ')}`);
  }
  assert.deepEqual(found, [], `secrets were written:\n  ${found.join('\n  ')}`);
}

const basic = (user, password) => Buffer.from(`${user}:${password}`).toString('base64');

// ───────────────────────────── a deployment, with secrets everywhere ─────────────────────────────

/** What one installation holds. Each side has its own of everything an installation generates. */
const PLANTED = {
  bearer_baseline: 'BEARERb-9f8e7d6c5b4a3928',
  bearer_candidate: 'BEARERc-1a2b3c4d5e6f7089',
  header_key: 'HEADERKEY-q9+Zt/4mVx==Lp7R',
  cookie: 'COOKIEVAL-5e6f7a8b9c0d1e2f',
  query_key_baseline: 'QUERYKEYb+7d/Pq=ZXhh bXBs',
  query_key_candidate: 'QUERYKEYc+3f/Rs=YW55 dGhp',
  url_password: 'p@ss/w0rd-URLSECRET-123456',
  login_password: 'LOGINPW-0a1b2c3d4e5f6a7b',
  literal_key: 'LITERALKEY-8b9c0d1e2f3a4b5c',
  issued_baseline: 'ISSUEDb-7a7a8b8b9c9c0d0d',
  issued_candidate: 'ISSUEDc-1e1e2f2f3a3a4b4b',
  cookie_issued_baseline: 'SIDb-4c4c5d5d6e6e7f7f',
  cookie_issued_candidate: 'SIDc-8a8a9b9b0c0c1d1d',
  listed_baseline: 'LISTEDb-Zq7hT2mV9xLp4Rw8',
  listed_candidate: 'LISTEDc-Ws5jU8nB1cMq6Tx0',
  api_key_baseline: 'APIKEYb-2d2d3e3e4f4f5a5a',
  api_key_candidate: 'APIKEYc-6b6b7c7c8d8d9e9e',
  email: 'ada.lovelace@corp.example',
  hosted_token: 'HOSTEDTOKEN-3c3c4d4d5e5e6f6f',
};
PLANTED.url_basic = basic('ci', PLANTED.url_password);

/** One installation of a small application that hands its secrets back wherever it can. */
function application(side) {
  const own = (name) => PLANTED[`${name}_${side}`];
  return (request) => {
    const authorised = request.headers.authorization === `Bearer ${own('bearer')}`;
    const echo = { asked: request.url, headers: request.headers, body: request.body, you_are: side === 'baseline' ? 'first' : 'second' };
    if (request.path === '/login' && request.method === 'POST') {
      return { json: { token: own('issued'), expires_in: 600 }, headers: { 'set-cookie': `sid=${own('cookie_issued')}; Path=/; HttpOnly` } };
    }
    if (request.path === '/health') return { json: { ok: true } };
    if (!authorised) return { status: 401, json: { error: `bad credentials: you sent ${request.headers.authorization ?? 'nothing'}` } };
    if (request.path === '/me') {
      return { json: { user: 'ci', api_key: own('api_key'), note: `signed in with ${request.headers.authorization}`, link: `http://app.example.test/me?api_key=${request.query.get('api_key')}`, renew: `/keys/${own('api_key')}/renew` } };
    }
    if (request.path === '/orders') return { json: [{ id: 1, total: side === 'baseline' ? 10 : 11 }] };
    if (request.path === '/tokens') return { json: [{ id: 1, name: 'ci', token: own('listed') }] };
    if (request.path.startsWith('/tokens/')) return { json: { name: 'ci', seen: request.url } };
    if (request.path === '/users') return { json: [{ id: `usr_${side}_0001`, email: PLANTED.email, name: 'Ada' }] };
    if (request.path.startsWith('/users/')) return { json: { id: `usr_${side}_0001`, email: PLANTED.email, name: 'Ada' } };
    if (request.path === '/admin/account') return { json: { plan: 'team', owner: PLANTED.email } };
    if (request.path.startsWith('/echo')) return { json: echo };
    return undefined;
  };
}

const OPENAPI = `openapi: 3.0.3
info: { title: app, version: '1' }
security: [ { bearer: [] } ]
components:
  securitySchemes: { bearer: { type: http, scheme: bearer } }
paths:
  /me: { get: { responses: { '200': { description: ok } } } }
  /orders: { get: { responses: { '200': { description: ok } } } }
  /tokens: { get: { responses: { '200': { description: ok } } } }
  /tokens/{token}:
    get:
      parameters: [ { name: token, in: path, required: true, schema: { type: string }, example: made-up } ]
      responses: { '200': { description: ok } }
  /echo:
    get:
      parameters: [ { name: q, in: query, schema: { type: string, default: plain } } ]
      responses: { '200': { description: ok } }
`;

const WORKFLOWS = `workflows:
  - name: sign in and use the token
    steps:
      - id: login
        request: { method: POST, path: /login, body: { username: ci, password: "{{$env.LOGIN_PASSWORD}}" } }
        extract: { session: $.token, sid: { header: set-cookie } }
      - id: by-path
        request: GET /echo/{{session}}
      - id: by-header
        request: { method: GET, path: /echo, headers: { X-Session: "{{session}}", X-Sid: "{{sid}}" } }
      - id: by-query
        request: { method: GET, path: /echo, query: { code: "{{session}}" } }
      - id: by-body
        request: { method: POST, path: /echo, body: { code: "{{session}}", note: "token {{session}} for ci" } }
`;

const REQUESTS = `requests:
  - { name: a key written in the address, path: /echo, query: { api_key: ${PLANTED.literal_key} } }
  - { name: the same key where no name marks it, path: '/echo/by/${PLANTED.literal_key}', headers: { X-Trace: 't-${PLANTED.literal_key}' } }
  - { name: one user, path: /users/usr_baseline_0001 }
`;

const POSTMAN = JSON.stringify({
  info: { name: 'app', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [{ name: 'Echo from a collection', request: { method: 'GET', url: { raw: '{{baseUrl}}/echo?from=postman', path: ['echo'], query: [{ key: 'from', value: 'postman' }] } } }],
});

function configuration(b, c, sources) {
  const at = (side) => side.url.replace('http://', `http://ci:${encodeURIComponent(PLANTED.url_password)}@`);
  return `version: 1
environments:
  baseline:
    url: "${at(b)}"
    auth: { bearer: "\${BEARER_B}" }
    headers: { X-Api-Key: "\${HEADER_KEY}", Cookie: "session=\${COOKIE}" }
    query: { api_key: "\${QUERY_KEY_B}" }
  candidate:
    url: "${at(c)}"
    auth: { bearer: "\${BEARER_C}" }
    headers: { X-Api-Key: "\${HEADER_KEY}", Cookie: "session=\${COOKIE}" }
    query: { api_key: "\${QUERY_KEY_C}" }
redaction: { paths: ["$[*].email", "$.email", "$.owner"] }
experimental_rules: [secret]
identity:
  resources:
    - { name: users, request: GET /users, key: [email] }
state:
  verify:
    - request: GET /admin/account
report: { include_unchanged_bodies: true }
generation: { variations: [valid], random_valid: 0 }
sources:
${sources}`;
}

const ENV = {
  BEARER_B: PLANTED.bearer_baseline,
  BEARER_C: PLANTED.bearer_candidate,
  HEADER_KEY: PLANTED.header_key,
  COOKIE: PLANTED.cookie,
  QUERY_KEY_B: PLANTED.query_key_baseline,
  QUERY_KEY_C: PLANTED.query_key_candidate,
  LOGIN_PASSWORD: PLANTED.login_password,
};

/** Everything a set of runs printed, and every file in the project the test did not write itself. */
function everythingWritten(dir, inputs, printed) {
  const outputs = { ...printed };
  for (const file of filesUnder(dir)) {
    if (!inputs.includes(file)) outputs[`file ${file}`] = readFileSync(path.join(dir, file), 'utf8');
  }
  return outputs;
}

// F12, F13, F40, F54, F90 and principle G, through the binary: one project, every kind of
// source, every command, every output.
test('no secret of a deployment is in anything the binary writes or prints, for any source', async () => {
  assert.ok(existsSync(BIN), `parity binary not found at ${BIN}; run \`cargo build\` first`);
  const [b, c] = [await listen(application('baseline')), await listen(application('candidate'))];
  const uploads = [];
  const sink = await listen((request) => {
    uploads.push(request.body);
    return { json: { run: { url: 'http://local/run/1' } } };
  });
  const inputs = { 'openapi.yaml': OPENAPI, 'flows/flows.yaml': WORKFLOWS, 'calls.yaml': REQUESTS, 'app.postman.json': POSTMAN };
  const dir = project({
    ...inputs,
    'parity.yaml': configuration(b, c, '  - openapi: ./openapi.yaml\n  - workflows: ./flows\n  - requests: ./calls.yaml\n  - postman: ./app.postman.json\n'),
  });
  const run = (args, env = {}) => parity(args, { cwd: dir, env: { ...ENV, ...env } });
  const printed = {};

  const compare = await run(['compare', '--html', 'out/report.html', '--junit', 'out/junit.xml', '--summary', 'out/summary.md', '--outputs', 'out/outputs.txt']);
  printed['compare'] = compare.out;
  const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  // The run did what the test needs it to have done: the credentials worked, the token was
  // issued and used at every place, and each environment was sent only its own.
  assert.equal(report.credentials?.baseline, 'accepted', compare.out);
  const flow = report.scenarios.find((s) => s.name === 'sign in and use the token');
  assert.ok(flow && flow.steps.every((s) => s.baseline?.response?.status === 200), JSON.stringify(flow?.steps.map((s) => [s.id, s.baseline?.response?.status, s.reason])));
  for (const [server, side, other] of [[b, 'baseline', 'candidate'], [c, 'candidate', 'baseline']]) {
    const received = JSON.stringify(server.log);
    assert.ok(received.includes(`/echo/${PLANTED[`issued_${side}`]}`), `the ${side} was given its token back in a path`);
    assert.ok(received.includes(`"x-session":"${PLANTED[`issued_${side}`]}"`), `… in a header`);
    assert.ok(received.includes(`code=${PLANTED[`issued_${side}`]}`), `… in a query`);
    assert.ok(server.log.some((r) => r.body.includes(PLANTED.login_password)), 'the sign-in carried the password');
    for (const name of ['bearer', 'issued', 'cookie_issued', 'listed', 'query_key']) {
      assert.ok(!received.includes(PLANTED[`${name}_${other}`]) && !spellings(PLANTED[`${name}_${other}`]).some((form) => received.includes(form)), `the ${side} received the ${other}'s ${name}`);
    }
    // F12: a listed token is never put in an address.
    assert.ok(!server.log.some((r) => r.url.includes(PLANTED[`listed_${side}`])), `the ${side} was asked for an item by a listed token`);
  }
  const item = report.scenarios.find((s) => s.name.startsWith('GET /tokens/{token}'));
  assert.equal(`${item.outcome}:${item.reason_code}`, 'inconclusive:prerequisite_missing');
  // The seeded change is still found: redaction decided nothing.
  const orders = report.scenarios.find((s) => s.name.startsWith('GET /orders'));
  assert.equal(orders.outcome, 'changed');
  assert.ok(orders.steps[0].differences.some((d) => d.path === '$[0].total' && d.baseline === 10 && d.candidate === 11));

  printed['compare --verbose'] = (await run(['compare', '--verbose'])).out;
  printed['compare --ci (annotations)'] = (await run(['compare', '--ci'], { GITHUB_ACTIONS: 'true' })).out;
  printed['compare --json'] = (await run(['compare', '--json', '--output', 'out/again.json'])).out;
  printed['compare --dry-run'] = (await run(['compare', '--dry-run', '--output', 'out/dry.json'])).out;
  printed['compare --quiet'] = (await run(['compare', '--quiet'])).out;
  for (const format of ['pretty', 'markdown', 'junit', 'html', 'json']) {
    printed[`report --format ${format}`] = (await run(['report', '--format', format])).out;
  }
  printed['report --verbose'] = (await run(['report', '--verbose'])).out;
  printed['validate'] = (await run(['validate'])).out;
  printed['validate --json --list'] = (await run(['validate', '--json', '--list'])).out;
  const rules = await run(['rules']);
  printed['rules'] = rules.out;
  const proposed = report.suggestions ?? [];
  assert.ok(proposed.length > 0, 'the run proposes at least one rule');
  for (const suggestion of proposed) {
    printed[`rules show ${suggestion.rule.id}`] = (await run(['rules', 'show', suggestion.rule.id])).out;
  }
  printed['propose --show-request'] = (await run(['propose', '--show-request'])).out;
  for (const level of ['differences', 'outline', 'full']) {
    const before = uploads.length;
    const up = await run(['upload', '--api-url', sink.url, '--upload-data', level], { PARITY_TOKEN: PLANTED.hosted_token });
    assert.equal(up.code, 0, up.out);
    printed[`upload --upload-data ${level}`] = up.out;
    printed[`what was uploaded at ${level}`] = uploads.slice(before).join('');
    assert.ok(printed[`what was uploaded at ${level}`].length > 100);
  }
  const during = await run(['compare', '--upload', '--api-url', sink.url], { PARITY_TOKEN: PLANTED.hosted_token });
  printed['compare --upload'] = during.out + uploads.at(-1);
  // Accepting a rule writes the rules file from the report.
  printed[`rules accept`] = (await run(['rules', 'accept', proposed[0].rule.id])).out;
  printed['compare after accepting'] = (await run(['compare'])).out;

  const outputs = everythingWritten(dir, Object.keys(inputs), printed);
  for (const expected of ['file .parity/report.json', 'file out/report.html', 'file out/junit.xml', 'file out/summary.md', 'file out/outputs.txt', 'file out/dry.json', 'file parity.rules.yaml']) {
    assert.ok(expected in outputs, `${expected} was not written: ${Object.keys(outputs).join(', ')}`);
  }
  // The configuration file holds the URL password because this test wrote it there.
  delete outputs['file parity.yaml'];
  assertNowhere(PLANTED, outputs);
});

// F37, F57, F80: what the three upload levels carry, through `parity upload`.
test('an upload below `full` carries no key value, and `outline` carries no returned value', async () => {
  const [b, c] = [await listen(application('baseline')), await listen(application('candidate'))];
  const uploads = [];
  const sink = await listen((request) => {
    uploads.push(request.body);
    return { json: {} };
  });
  const dir = project({
    'calls.yaml': 'requests:\n  - { name: one user, path: /users/usr_baseline_0001 }\n  - { name: orders, path: /orders }\n',
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}", auth: { bearer: "\${BEARER_B}" } }\n  candidate: { url: "${c.url}", auth: { bearer: "\${BEARER_C}" } }\nidentity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\nstate:\n  verify:\n    - request: GET /health\nsources:\n  - requests: ./calls.yaml\n`,
  });
  const compare = await parity(['compare'], { cwd: dir, env: ENV });
  const local = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  const request = (report) => report.scenarios.find((s) => s.name === 'one user').steps[0].candidate.request;
  // Locally the pair is shown in full: the owner asked for the original and the resolved request.
  assert.match(request(local).resolved[0], /`usr_baseline_0001` → `usr_candidate_0001` \(users\[email=ada\.lovelace@corp\.example\]\)/, compare.out);
  const sent = {};
  for (const level of ['differences', 'outline', 'full']) {
    const up = await parity(['upload', '--api-url', sink.url, '--upload-data', level], { cwd: dir, env: { PARITY_TOKEN: PLANTED.hosted_token } });
    assert.equal(up.code, 0, up.out);
    sent[level] = JSON.parse(uploads.at(-1));
  }
  for (const level of ['differences', 'outline']) {
    const text = JSON.stringify(sent[level]);
    assert.ok(!text.includes(PLANTED.email), `${level}: the e-mail the pair was made on was uploaded`);
    assert.ok(!JSON.stringify(request(sent[level]).resolved).includes('usr_'), `${level}: ${JSON.stringify(request(sent[level]).resolved)}`);
    assert.match(request(sent[level]).resolved[0], /users\[…\]/);
    assert.equal(request(sent[level]).written, `${c.url}/users/…`);
    assert.equal(sent[level].policy.exit_code, local.policy.exit_code);
    assert.deepEqual(sent[level].scenarios.map((s) => s.outcome), local.scenarios.map((s) => s.outcome));
  }
  const orders = (report) => report.scenarios.find((s) => s.name === 'orders').steps[0].differences[0];
  assert.equal(orders(sent.differences).baseline, 10);
  assert.equal(orders(sent.outline).baseline, '[REDACTED]');
  assert.ok(JSON.stringify(sent.full).includes(PLANTED.email), 'the full copy is the local report');
});

// F56: an address that cannot be read is not printed with what stands before its `@`.
test('a configuration error and `init` never print the password in an environment URL', async () => {
  const password = 'Up/w#rd-SECRET-0123456789';
  const dir = project({ 'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "https://ci:\${PW}@staging.example.test" }\n  candidate: { url: "https://ci:\${PW}@preview.example.test" }\nsources: []\n` });
  for (const args of [['validate'], ['compare'], ['compare', '--ci'], ['compare', '--dry-run'], ['propose', '--show-request'], ['rules']]) {
    const run = await parity(args, { cwd: dir, env: { PW: password } });
    assert.ok(!run.out.includes(password) && !run.out.includes('Up/w'), `${args.join(' ')}: ${run.out}`);
    if (args[0] !== 'rules') assert.equal(run.code, 3, `${args.join(' ')}: ${run.out}`);
  }
  // The command refuses an address it cannot use before the engine reads it, and names it
  // without its credentials. This password holds a `#`: what stands between a `#` and the last
  // `@` may be part of a password, so nothing but the scheme is shown. (What the engine says
  // of the same address to whoever loads a configuration without the command is asserted in
  // crates/parity-engine/tests/secrets.rs.)
  const error = await parity(['validate'], { cwd: dir, env: { PW: password } });
  assert.match(error.out, /the baseline address `https:\/\/…` is not a valid URL/);
  assert.ok(!error.out.includes(password) && !error.out.includes('rd-SECRET'), error.out);

  const fresh = project({});
  const init = await parity(['init', '--baseline', 'http://ci:InitPw-SECRET-9876543210@127.0.0.1:9', '--candidate', 'http://ci:InitPw-SECRET-9876543210@127.0.0.1:9'], { cwd: fresh });
  assert.ok(!init.out.includes('InitPw-SECRET-9876543210'), init.out);
  assert.match(init.out, /http:\/\/127\.0\.0\.1:9/);
  // The file was written as asked, and the person is told what it holds.
  assert.match(init.out, /parity\.yaml holds the environment URL as you gave it, password included/);

  // F56, the repair: an address that is malformed in other ways, and a key that travels in
  // its query. Whatever writes the message, `init` prints none of them.
  const answering = await listen(() => ({ json: { ok: true } }));
  const PW = 'URLPASS-7f3e9b1d5a2c4e6f';
  for (const [what, url] of Object.entries({
    'a password with a space in it': `https://ci:pa ss${PW}@staging.example.test`,
    'no scheme': `ci:${PW}@staging.example.test`,
    'a key in the query of the address': `${answering.url}/api?password=${PW}&page=2`,
    'a key given as the user': `https://${PW}@staging.example.test`,
    'a scheme that is not one': `htps://ci:${PW}@staging.example.test/api`,
    'a password with # and / in it': `https://ci:Up/w#${PW}@staging.example.test`,
    // The second repair: wherever else an address carries a value, and under any name.
    'a key in the query of an address with no scheme': `${answering.url.replace('http://', '')}/api?token=${PW}`,
    'a key in the query under a name that is not a credential\'s': `${answering.url}/api?code=${PW}`,
    'a session after a ; in the path': `${answering.url}/api;jsessionid=${PW}`,
    'a token in the fragment': `${answering.url}/api#access_token=${PW}`,
  })) {
    for (const [side, args] of Object.entries({ baseline: ['--baseline', url, '--candidate', answering.url], candidate: ['--baseline', answering.url, '--candidate', url] })) {
      for (const extra of [[], ['--no-discover']]) {
        const run = await parity(['init', ...args, ...extra], { cwd: project({}) });
        assert.ok(!run.out.includes(PW) && !run.out.includes(encodeURIComponent(PW)), `${what}, as the ${side} ${extra.join(' ')}: ${run.out}`);
      }
    }
  }
  // A configuration error about an address with no scheme does not print its key either.
  const keyed = project({ 'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "127.0.0.1:9/api?token=${PW}" }\n  candidate: { url: "http://127.0.0.1:9" }\nsources: []\n` });
  const refused = await parity(['validate'], { cwd: keyed });
  assert.equal(refused.code, 3, refused.out);
  assert.ok(!refused.out.includes(PW), refused.out);
});

// ───────────────────────────── recordings ─────────────────────────────

const RECORDED = {
  query_api_key: 'RECKEY-1a2b3c4d5e6f7a8b',
  query_access_token: 'RECTOKEN-2b3c4d5e6f7a8b9c',
  query_auth: 'RECAUTH-3c4d5e6f7a8b9c0d',
  query_sid: 'RECSID-4d5e6f7a8b9c0d1e',
  header_x_auth: 'RECXAUTH-5e6f7a8b9c0d1e2f',
  header_token: 'RECHTOKEN-6f7a8b9c0d1e2f3a',
  header_authorization: 'RECBEARER-7a8b9c0d1e2f3a4b',
  header_x_api_key: 'RECXAPIKEY-8b9c0d1e2f3a4b5c',
  basic_password: 'RECBASIC-9c0d1e2f3a4b5c6d',
  cookie: 'RECCOOKIE-0d1e2f3a4b5c6d7e',
  body_password: 'RECBODYPW-1e2f3a4b5c6d7e8f',
  form_password: 'RECFORMPW-2f3a4b5c6d7e8f9a',
  url_password: 'RECURLPW-3a4b5c6d7e8f9a0b',
  proxy_password: 'RECPROXYPW-4b5c6d7e8f9a0b1c',
  oauth_bearer: 'RECOAUTH-5c6d7e8f9a0b1c2d',
  unknown_option: 'RECUNKNOWN-6d7e8f9a0b1c2d3e',
  postman_auth: 'RECPMAUTH-7e8f9a0b1c2d3e4f',
  postman_header: 'RECPMHEAD-8f9a0b1c2d3e4f5a',
  postman_query: 'RECPMQUERY-9a0b1c2d3e4f5a6b',
  postman_saved: 'RECPMSAVED-0b1c2d3e4f5a6b7c',
};

const curlFile = (host) => `# calls copied from a terminal
curl '${host}/api/orders?api_key=${RECORDED.query_api_key}&limit=2'
curl '${host}/api/positions?access_token=${RECORDED.query_access_token}'
curl -G '${host}/api/reports' -d 'auth=${RECORDED.query_auth}' -d sid=${RECORDED.query_sid} -d page_token=p2
curl ${host}/api/groups -H 'X-Auth: ${RECORDED.header_x_auth}' -H 'Token: ${RECORDED.header_token}' -H 'Idempotency-Key: idem-1'
curl ${host}/api/me -H 'Authorization: Bearer ${RECORDED.header_authorization}' -H 'X-Api-Key: ${RECORDED.header_x_api_key}' -u admin:${RECORDED.basic_password} -b 'sid=${RECORDED.cookie}'
curl -X POST ${host}/api/login -H 'Content-Type: application/json' -d '{"username": "admin", "password": "${RECORDED.body_password}"}'
curl -X POST ${host}/api/token -d 'grant_type=password&username=admin&password=${RECORDED.form_password}'
curl ${host.replace('http://', `http://ci:${RECORDED.url_password}@`)}/api/account
curl --proxy-user puser:${RECORDED.proxy_password} ${host}/api/proxied
curl --oauth2-bearer ${RECORDED.oauth_bearer} ${host}/api/oauth
curl --an-option-from-the-future ${RECORDED.unknown_option} ${host}/api/future
`;

const harFile = (host) => {
  const entry = (method, url, headers = [], postData) => ({
    request: { method, url, headers: Object.entries(headers).map(([name, value]) => ({ name, value })), ...(postData ? { postData } : {}) },
    response: { status: 200, content: { mimeType: 'application/json', text: '{}' } },
  });
  return JSON.stringify({
    log: {
      version: '1.2',
      entries: [
        entry('GET', `${host}/api/har/orders?api_key=${RECORDED.query_api_key}&limit=2`),
        entry('GET', `${host}/api/har/positions?access_token=${RECORDED.query_access_token}`),
        entry('GET', `${host}/api/har/reports?auth=${RECORDED.query_auth}&sid=${RECORDED.query_sid}&page_token=p2`),
        entry('GET', `${host}/api/har/groups`, { 'X-Auth': RECORDED.header_x_auth, Token: RECORDED.header_token, 'Idempotency-Key': 'idem-1' }),
        entry('GET', `${host}/api/har/me`, { Authorization: `Bearer ${RECORDED.header_authorization}`, 'X-Api-Key': RECORDED.header_x_api_key, Cookie: `sid=${RECORDED.cookie}` }),
        entry('POST', `${host}/api/har/login`, { 'Content-Type': 'application/json' }, { mimeType: 'application/json', text: JSON.stringify({ username: 'admin', password: RECORDED.body_password }) }),
        entry('POST', `${host}/api/har/token`, {}, { mimeType: 'application/x-www-form-urlencoded', text: `grant_type=password&username=admin&password=${RECORDED.form_password}` }),
        entry('GET', `${host.replace('http://', `http://ci:${RECORDED.url_password}@`)}/api/har/account`),
      ],
    },
  });
};

const postmanFile = (host) =>
  JSON.stringify({
    info: { name: 'recorded', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: RECORDED.postman_auth, type: 'string' }] },
    item: [
      {
        name: 'Orders',
        request: {
          method: 'GET',
          header: [{ key: 'X-Api-Key', value: RECORDED.postman_header }, { key: 'X-Tenant', value: 'acme' }],
          url: { raw: `${host}/api/orders?api_key=${RECORDED.postman_query}&limit=2`, path: ['api', 'orders'], query: [{ key: 'api_key', value: RECORDED.postman_query }, { key: 'limit', value: '2' }] },
        },
        response: [{ name: 'saved', body: JSON.stringify({ token: RECORDED.postman_saved }) }],
      },
    ],
  });

/** An application that wants a key in the query string, its own in each installation. */
function keyed(key) {
  return (request) => {
    if (request.path === '/api/ping') return { json: { ok: true } };
    if (request.query.getAll('api_key').join(',') !== key) return { status: 401, json: { error: 'unauthorised' } };
    return { json: { path: request.path, items: [1, 2] } };
  };
}

// F11, F55: importing, for cURL, HAR and a Postman collection.
test('an import leaves every credential of a recording out of what it writes and says', async () => {
  const [b, c] = [await listen(keyed('ENVKEY-baseline-000111')), await listen(keyed('ENVKEY-candidate-000222'))];
  const inputs = { 'calls.sh': curlFile(b.url), 'session.har': harFile(b.url), 'elsewhere/recorded.postman.json': postmanFile(b.url) };
  const dir = project({ ...inputs, 'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}", query: { api_key: "\${KEY_B}" } }\n  candidate: { url: "${c.url}", query: { api_key: "\${KEY_C}" } }\nsources:\n` });
  const env = { KEY_B: 'ENVKEY-baseline-000111', KEY_C: 'ENVKEY-candidate-000222' };
  const printed = {};
  for (const [name, args] of [
    ['import calls.sh', ['import', 'calls.sh']],
    ['import calls.sh --stdout', ['import', 'calls.sh', '--stdout']],
    ['import session.har', ['import', 'session.har']],
    ['import session.har --stdout', ['import', 'session.har', '--stdout']],
    ['import a collection', ['import', 'elsewhere/recorded.postman.json']],
    ['import a collection --stdout', ['import', 'elsewhere/recorded.postman.json', '--stdout']],
  ]) {
    const run = await parity(args, { cwd: dir, env });
    assert.equal(run.code, 0, `${name}: ${run.out}`);
    printed[name] = run.out;
  }
  // What the import says: each kind of credential, and where to supply it.
  for (const named of ['query api_key', 'query access_token', 'query auth', 'query sid', 'x-auth', 'token', 'authorization', 'x-api-key', '-u', 'cookie', 'body password', 'url user and password', '--proxy-user', '--oauth2-bearer', 'environments.<name>.query', 'IMPORTED_']) {
    assert.ok(printed['import calls.sh'].includes(named), `the note does not name ${named}: ${printed['import calls.sh']}`);
  }
  assert.match(printed['import a collection'], /credentials stored in the collection were left out of the copy \(.*`auth` \(bearer\).*saved responses/);
  const calls = readFileSync(path.join(dir, 'tests/parity/requests/calls.yaml'), 'utf8');
  // The file says what is true of it, per request, and keeps what is not a credential.
  assert.match(calls, /Credentials in the recording were left out on purpose/);
  assert.match(calls, /Recorded with credentials that were left out: query parameter `api_key`\./);
  assert.match(calls, /password: '\{\{\$env\.IMPORTED_PASSWORD\}\}'/);
  assert.match(calls, /limit: '2'/);
  assert.match(calls, /page_token: p2/);
  assert.match(calls, /Idempotency-Key: idem-1/);
  assert.equal((calls.match(/credentials: true/g) ?? []).length, 10, calls);
  assert.ok(!calls.includes('/api/future\n  tags:\n  - imported\n  description'), 'a request that carried no credential is not said to have carried one');

  // Then the run: each environment is sent its own key, once, and never the recorded one.
  const compare = await parity(['compare', '--html', 'out/report.html', '--junit', 'out/junit.xml', '--summary', 'out/summary.md'], { cwd: dir, env });
  printed['compare'] = compare.out;
  assert.ok(existsSync(path.join(dir, '.parity/report.json')), compare.out);
  printed['compare --verbose'] = (await parity(['compare', '--verbose'], { cwd: dir, env })).out;
  for (const format of ['pretty', 'markdown', 'junit', 'html', 'json']) printed[`report --format ${format}`] = (await parity(['report', '--format', format], { cwd: dir, env })).out;
  const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  assert.ok(report.summary.matched.success >= 8, `the imported requests ran and matched: ${compare.out}`);
  // The credential check asks an operation once more with nothing that identifies the caller,
  // to learn whether the key makes a difference. The report lists each such request, and they
  // are the only ones that arrive without the key: two comparisons were run, each made the
  // same check.
  const withoutCredentials = (side) => report.credentials.probes.filter((probe) => !probe.with_credentials && probe[`${side}_answer`] !== undefined).map((probe) => probe.request);
  for (const [side, server, own, other] of [['baseline', b, env.KEY_B, env.KEY_C], ['candidate', c, env.KEY_C, env.KEY_B]]) {
    assert.ok(server.log.length > 10);
    const keyless = [];
    for (const request of server.log) {
      const sentText = JSON.stringify(request);
      assert.ok(!sentText.includes(other), `one environment's key was sent to the other: ${request.url}`);
      for (const [what, secret] of Object.entries(RECORDED)) assert.ok(!sentText.includes(secret), `the recorded ${what} was sent: ${request.url}`);
      if (request.path === '/api/ping') continue;
      const keys = request.query.getAll('api_key');
      if (keys.length === 0) keyless.push(`${request.method} ${request.path}`);
      else assert.deepEqual(keys, [own], request.url);
    }
    assert.deepEqual(keyless.sort(), [...withoutCredentials(side), ...withoutCredentials(side)].sort(), `the ${side} was sent a request without its key that the credential check does not account for`);
  }
  // A body whose secret was left out is not sent until the environment supplies it: it is
  // inconclusive, never a match.
  const login = report.scenarios.find((s) => s.name === 'POST /api/login');
  assert.equal(`${login.outcome}:${login.reason_code}`, 'inconclusive:template_error');
  assert.match(login.reason, /IMPORTED_PASSWORD/);

  const outputs = everythingWritten(dir, Object.keys(inputs), printed);
  assertNowhere({ ...RECORDED, key_baseline: env.KEY_B, key_candidate: env.KEY_C }, outputs);
  assert.ok(Object.keys(outputs).some((name) => name.endsWith('.postman.json')), `the copy of the collection was written and searched: ${Object.keys(outputs).join(', ')}`);
});

// A path value that would leave the environment's base path is not sent, whatever its source.
test('a recorded address cannot climb out of the environment\'s base path', async () => {
  const [b, c] = [await listen(() => ({ json: { ok: true } })), await listen(() => ({ json: { ok: true } }))];
  const dir = project({
    'calls.sh': `curl ${b.url}/api/v1/files/../../admin\ncurl '${b.url}/api/v1/files/%2e%2e/%2E%2E/admin'\ncurl ${b.url}/api/v1/files/report.pdf\n`,
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}/api/v1" }\n  candidate: { url: "${c.url}/api/v1" }\nsources:\n  - requests:\n      - { name: climb, path: /files/../../admin }\n      - { name: climb encoded, path: '/files/%2e%2e/%2E%2E/admin' }\n      - { name: stay, path: /files/report.pdf }\n`,
  });
  const run = await parity(['compare'], { cwd: dir });
  const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  for (const server of [b, c]) {
    assert.ok(server.log.length > 0);
    assert.ok(server.log.every((r) => r.path.startsWith('/api/v1/')), `sent outside the base path: ${server.log.map((r) => r.url).join(', ')}`);
  }
  const outcome = (name) => {
    const s = report.scenarios.find((x) => x.name === name);
    return `${s.outcome}:${s.reason_code ?? ''}`;
  };
  assert.equal(outcome('climb'), 'inconclusive:template_error', run.out);
  assert.equal(outcome('climb encoded'), 'inconclusive:template_error');
  assert.equal(outcome('stay'), 'unchanged:');
  assert.match(report.scenarios.find((x) => x.name === 'climb').reason, /`\.\.` segment.*was not sent/);
});

// ───────────────────────────── withholding decides nothing and damages nothing ─────────────────────────────

/** An ordinary application: a session cookie with attributes, items whose identifier their own
 *  answer repeats inside a `token` object, a query parameter called `key` whose one value is
 *  the name of a member, and a time that each installation recorded a few seconds apart. */
function ordinary(fault) {
  const sessions = [{ id: 'sess_a1B2c3D4e5', device: 'laptop', seats: 3 }, { id: 'sess_f6G7h8I9j0', device: 'phone', seats: 1 }];
  return (request) => {
    const headers = { 'set-cookie': 'sid=SIDSECRET-4f9a1c7e2d8b; Path=/api/v1; Domain=localhost; Max-Age=2592000; HttpOnly; SameSite=Strict' };
    const p = request.path.replace(/^\/api\/v1/, '');
    if (p === '/sessions') return { json: sessions, headers };
    if (p.startsWith('/sessions/')) {
      const found = sessions.find((s) => s.id === decodeURIComponent(p.slice('/sessions/'.length)));
      if (!found) return { status: 404, json: { error: 'not found' }, headers };
      const item = { ...found, token: { session_id: found.id, kind: 'opaque', created_at: '2026-01-05T10:00:00Z' } };
      return { json: fault ? fault(item) : item, headers };
    }
    if (p === '/thing') return { json: { id: 1, name: 'x', updated_at: fault ? '2026-01-05T10:00:07Z' : '2026-01-05T10:00:00Z' }, headers };
    if (p === '/settings') return { json: { ok: true, sorted_by: request.query.get('key') }, headers };
    return { status: 404, json: { error: 'not found' }, headers };
  };
}

const ORDINARY_API = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'ordinary', version: '1' },
  paths: {
    '/sessions': { get: { responses: { 200: { description: 'ok' } } } },
    '/sessions/{id}': { get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } } },
    '/thing': { get: { responses: { 200: { description: 'ok' } } } },
    '/settings': { get: { parameters: [{ name: 'key', in: 'query', required: true, schema: { type: 'string', enum: ['updated_at'] } }], responses: { 200: { description: 'ok' } } } },
  },
});

// The repair of the last pass and of what fills an address. In the default configuration:
// identical runs give identical outcomes, a fault on an item is `changed` with exit 1 and
// never `inconclusive`, every recorded address is still an address, and a rule the run
// proposes can be accepted and loaded by the next run.
test('in the default configuration what is withheld changes no outcome, no address and no rule', async () => {
  const faults = {
    'a string changed': (x) => ({ ...x, device: `${x.device}x` }),
    'a number changed': (x) => ({ ...x, seats: x.seats + 1 }),
    'a member dropped': ({ device, ...rest }) => rest,
    'a member null': (x) => ({ ...x, device: null }),
  };
  const config = (b, c) => `version: 1\nenvironments:\n  baseline: { url: "${b.url.replace('127.0.0.1', 'localhost')}/api/v1" }\n  candidate: { url: "${c.url.replace('127.0.0.1', 'localhost')}/api/v1" }\nsources:\n  - openapi: ./openapi.json\ngeneration: { variations: [valid], random_valid: 0 }\n`;
  const outcomes = (report) => Object.fromEntries(report.scenarios.map((s) => [s.source.operation, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`]));

  // Identical environments, five times: the same outcomes every time, and the item is read.
  {
    const [b, c] = [await listen(ordinary(null)), await listen(ordinary(null))];
    const dir = project({ 'openapi.json': ORDINARY_API, 'parity.yaml': config(b, c) });
    const seen = new Set();
    for (let i = 0; i < 5; i++) {
      const run = await parity(['compare', '--quiet'], { cwd: dir });
      const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
      seen.add(`${run.code} ${JSON.stringify(outcomes(report))}`);
      assert.equal(outcomes(report)['GET /sessions/{id}'], 'unchanged', run.out);
    }
    assert.equal(seen.size, 1, `identical runs gave different outcomes: ${[...seen].join(' | ')}`);
    const asked = new Set(b.log.filter((r) => r.path.startsWith('/api/v1/sessions/')).map((r) => r.path));
    assert.deepEqual([...asked], ['/api/v1/sessions/sess_a1B2c3D4e5'], 'every request for the item, replays included, asks for the same item');
  }

  for (const [name, fault] of Object.entries(faults)) {
    const [b, c] = [await listen(ordinary(null)), await listen(ordinary(fault))];
    const dir = project({ 'openapi.json': ORDINARY_API, 'parity.yaml': config(b, c) });
    const run = await parity(['compare'], { cwd: dir });
    const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
    assert.equal(outcomes(report)['GET /sessions/{id}'], 'changed', `${name}: ${run.out}`);
    assert.equal(run.code, 1, `${name}: ${run.out}`);

    // Every address the report records is the address that was asked.
    assert.equal(new URL(report.run.baseline.url).port, String(b.port));
    for (const scenario of report.scenarios) {
      for (const step of scenario.steps) {
        for (const [side, server] of [[step.baseline, b], [step.candidate, c]]) {
          const url = new URL(side.request.url);
          assert.equal(`${url.hostname}:${url.port}`, `localhost:${server.port}`, side.request.url);
          assert.ok(url.pathname.startsWith('/api/v1/') && !side.request.url.includes('REDACTED') || url.searchParams.has('key'), side.request.url);
        }
      }
    }
    const item = report.scenarios.find((s) => s.source.operation === 'GET /sessions/{id}');
    assert.equal(new URL(item.steps[0].baseline.request.url).pathname, '/api/v1/sessions/sess_a1B2c3D4e5');

    // The difference at `$.updated_at` is reported there, and the rule proposed for it is one
    // the next run can load and apply.
    const thing = report.scenarios.find((s) => s.source.operation === 'GET /thing');
    assert.deepEqual(thing.steps[0].differences.map((d) => d.path), ['$.updated_at'], run.out);
    assert.match(run.out, /\$\.updated_at/);
    const proposed = report.suggestions.find((s) => s.rule.path === '$.updated_at');
    assert.ok(proposed, `a rule is proposed at $.updated_at: ${JSON.stringify(report.suggestions.map((s) => s.rule))}`);
    const accept = await parity(['rules', 'accept', proposed.rule.id], { cwd: dir });
    assert.equal(accept.code, 0, accept.out);
    assert.match(readFileSync(path.join(dir, 'parity.rules.yaml'), 'utf8'), /path: \$\.updated_at\n/);
    const again = await parity(['compare'], { cwd: dir });
    assert.notEqual(again.code, 3, `the accepted rule cannot be loaded: ${again.out}`);
    const after = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
    assert.equal(after.rules.find((r) => r.path === '$.updated_at').applied, 1, again.out);
    assert.equal(outcomes(after)['GET /sessions/{id}'], 'changed');

    // And the cookie the application set is in nothing that was written or printed.
    const outputs = { compare: run.out, again: again.out };
    for (const file of filesUnder(dir)) outputs[file] = readFileSync(path.join(dir, file), 'utf8');
    assertNowhere({ cookie: 'SIDSECRET-4f9a1c7e2d8b' }, outputs);
  }
});

// F11, the repair: a credential is left out by what it is. The value taken out of a header or
// a body is the same credential in another request's path, under a query name nobody lists,
// in a note, and under `password_confirmation`; a value shaped like a credential is one in a
// path. What is searched is the files on disk, not only what was printed.
test('an import writes no credential that a recording repeats under another name or in another request', async () => {
  const REPEATED = {
    password: 'Sign-Up-Passw0rd-7c1e9a',
    api_key: 'APIKEY-3d5f7a9b1c2e4f60',
    issued_token: 'ISSUED-TOKEN-8b6d4f2a0c1e3a5b',
    har_cookie: 'HARCOOKIE-1a2b3c4d5e6f',
    stripe_shape: 'sk_live_4eC39HqLyjWDarjtT1zdp7dc',
    jwt_signature: 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    collection_body: 'RAWPASS-2b3c4d5e6f',
    collection_form: 'FORMKEY-4d5e6f7a8b',
    collection_variable: 'VARPASS-1a2b3c4d5e',
    collection_header: 'SESSION-6f7a8b9c0d',
  };
  const jwt = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.${REPEATED.jwt_signature}`;
  const curl = [
    `curl http://api.example.test/users -H 'Content-Type: application/json' -d '{"email":"ci@x.io","password":"${REPEATED.password}","password_confirmation":"${REPEATED.password}"}'`,
    `curl http://api.example.test/password -X PUT -H 'Content-Type: application/json' -d '{"current_password":"${REPEATED.password}","password":"${REPEATED.password}-new","passwordConfirm":"${REPEATED.password}-new","password2":"${REPEATED.password}-new"}'`,
    `curl http://api.example.test/orders -H 'X-Api-Key: ${REPEATED.api_key}'`,
    `curl http://api.example.test/keys/${REPEATED.api_key}/rotate -X POST`,
    `curl 'http://api.example.test/export?k=${REPEATED.api_key}&limit=5'`,
    `curl http://api.example.test/echo -H 'Content-Type: application/json' -d '{"note":"my key is ${REPEATED.api_key}"}'`,
    `curl http://api.example.test/keys/${REPEATED.stripe_shape}`,
    `curl http://api.example.test/verify/${jwt}`,
  ].join('\n');
  const har = { log: { entries: [
    { request: { method: 'POST', url: 'http://api.example.test/login', headers: [{ name: 'Content-Type', value: 'application/json' }], cookies: [{ name: 'sid', value: REPEATED.har_cookie }], postData: { mimeType: 'application/json', text: JSON.stringify({ username: 'ci', password: REPEATED.password }) } }, response: { status: 200, content: { mimeType: 'application/json', text: JSON.stringify({ token: REPEATED.issued_token, user_id: 'usr_12345678' }) } } },
    { request: { method: 'GET', url: `http://api.example.test/session/${REPEATED.issued_token}/items`, headers: [{ name: 'Authorization', value: `Bearer ${REPEATED.issued_token}` }] }, response: { status: 200, content: { mimeType: 'application/json', text: '[]' } } },
    { request: { method: 'GET', url: `http://api.example.test/items?t=${REPEATED.issued_token}&c=${REPEATED.har_cookie}`, headers: [] }, response: { status: 200, content: { mimeType: 'application/json', text: '[]' } } },
  ] } };
  const collection = { info: { name: 'app', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    variable: [{ key: 'adminPass', value: REPEATED.collection_variable }, { key: 'base', value: 'http://h.test' }],
    item: [
      { name: 'login', request: { method: 'POST', url: { raw: '{{base}}/login', path: ['login'] }, body: { mode: 'raw', raw: JSON.stringify({ username: 'ci', password: REPEATED.collection_body }) } } },
      { name: 'upload', request: { method: 'POST', url: { raw: '{{base}}/upload', path: ['upload'] }, body: { mode: 'formdata', formdata: [{ key: 'api_key', value: REPEATED.collection_form, type: 'text' }] } } },
      { name: 'rotate', request: { method: 'POST', url: { raw: `{{base}}/keys/${REPEATED.collection_form}/rotate`, path: ['keys', REPEATED.collection_form, 'rotate'] }, header: [{ key: 'X-Session', value: REPEATED.collection_header }], description: `rotates ${REPEATED.collection_form}` } },
    ] };
  const inputs = { 'in/calls.sh': curl, 'in/rec.har': JSON.stringify(har), 'in/app.postman.json': JSON.stringify(collection) };
  const dir = project({ ...inputs, 'parity.yaml': 'version: 1\nenvironments:\n  baseline: { url: "http://127.0.0.1:9" }\n  candidate: { url: "http://127.0.0.1:9" }\nsources: []\n' });
  const printed = {};
  for (const file of Object.keys(inputs)) {
    for (const extra of [[], ['--stdout']]) {
      const run = await parity(['import', file, ...extra], { cwd: dir });
      assert.equal(run.code, 0, `${file}: ${run.out}`);
      printed[`import ${file} ${extra.join(' ')}`] = run.out;
    }
  }
  const outputs = { ...printed };
  for (const file of filesUnder(dir)) if (!file.startsWith('in/')) outputs[file] = readFileSync(path.join(dir, file), 'utf8');
  for (const written of ['tests/parity/requests/calls.yaml', 'tests/parity/requests/rec.yaml', 'app-postman.postman.json']) assert.ok(written in outputs, `${written} was written and searched: ${Object.keys(outputs).join(', ')}`);
  assertNowhere(REPEATED, outputs);

  // The files say what stood there and where it is read from, and Parity reads them.
  const calls = readFileSync(path.join(dir, 'tests/parity/requests/calls.yaml'), 'utf8');
  assert.match(calls, /path: \/keys\/\{\{\$env\.IMPORTED_X_API_KEY\}\}\/rotate/);
  assert.match(calls, /k: '\{\{\$env\.IMPORTED_X_API_KEY\}\}'/);
  assert.match(calls, /password_confirmation: '\{\{\$env\.IMPORTED_PASSWORD_CONFIRMATION\}\}'/);
  assert.match(calls, /header `x-api-key` repeated in the path \(read from \$IMPORTED_X_API_KEY\)/);
  assert.match(calls, /path: \/verify\/\{\{\$env\.IMPORTED_CREDENTIAL\}\}/);
  assert.match(calls, /limit: '5'/);
  assert.match(printed['import in/calls.sh '], /also written elsewhere in the recording/);
  const rec = readFileSync(path.join(dir, 'tests/parity/requests/rec.yaml'), 'utf8');
  assert.match(rec, /path: \/session\/\{\{\$env\.IMPORTED_TOKEN\}\}\/items/);
  const valid = await parity(['validate'], { cwd: dir });
  assert.equal(valid.code, 0, valid.out);
});

// ───────────────────────────── the second repair of the importers ─────────────────────────────

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

/** An application that answers every request with what it was asked. */
const echoing = () => (request) => ({ json: { asked: `${request.method} ${request.path}`, query: Object.fromEntries(request.query), body: request.body } });

const verdictsOf = (report) => Object.fromEntries(report.scenarios.map((s) => [s.name, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`]));

// The blocking defect of the copy of a collection. An ordinary collection keeps things beside
// its credentials that are in it for other reasons: the user of a Basic helper is the e-mail
// of a sign-in, the name of the header a key travels in is a header's name, `header` is a
// word. After `parity import`, `parity compare` runs: every request is sent as the collection
// has it, and nothing has to be defined first. Before, the copy held a variable that nothing
// defines wherever one of those words stood, and every compare of the project exited 3.
test('after importing a collection the project runs, and what stands beside a credential is sent as it was', async () => {
  const SECRETS = { basic_password: 'BASICPASS-1a2b3c4d5e', api_key: 'APIKEYAUTH-5b4a3c2d1e', client_secret: 'CLIENTSECRET-6f7a8b9c0d' };
  const collection = (host) => ({
    info: { name: 'app', schema: SCHEMA },
    auth: { type: 'basic', basic: [{ key: 'username', value: 'admin@example.com', type: 'string' }, { key: 'password', value: SECRETS.basic_password, type: 'string' }] },
    item: [
      { name: 'sign in', request: { method: 'POST', url: `${host}/api/login`, header: [{ key: 'Content-Type', value: 'application/json' }], body: { mode: 'raw', raw: JSON.stringify({ email: 'admin@example.com', remember: true }) } } },
      { name: 'mine', request: { method: 'GET', url: { raw: `${host}/api/orders?owner=admin@example.com`, path: ['api', 'orders'], query: [{ key: 'owner', value: 'admin@example.com' }] } } },
      { name: 'list with header', request: { method: 'POST',
        auth: { type: 'apikey', apikey: [{ key: 'key', value: 'X-Api-Key', type: 'string' }, { key: 'value', value: SECRETS.api_key, type: 'string' }, { key: 'in', value: 'header', type: 'string' }] },
        header: [{ key: 'Content-Type', value: 'application/json' }], url: `${host}/api/search`, description: 'Send X-Api-Key in the header.',
        body: { mode: 'raw', raw: JSON.stringify({ where: 'header', show: 'X-Api-Key' }) } } },
      { name: 'my profile', request: { method: 'GET',
        auth: { type: 'oauth2', oauth2: [{ key: 'clientId', value: 'service-account', type: 'string' }, { key: 'clientSecret', value: SECRETS.client_secret, type: 'string' }, { key: 'grant_type', value: 'client_credentials', type: 'string' }, { key: 'addTokenTo', value: 'header', type: 'string' }] },
        url: `${host}/api/users/service-account` } },
      { name: 'password policy', request: { method: 'GET', url: `${host}/api/password/policy?grant=client_credentials` } },
    ],
  });
  const [b, c] = [await listen(echoing()), await listen(echoing())];
  const dir = project({
    'in/app.postman.json': JSON.stringify(collection(b.url)),
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n`,
  });
  const imported = await parity(['import', 'in/app.postman.json'], { cwd: dir });
  assert.equal(imported.code, 0, imported.out);
  assert.match(readFileSync(path.join(dir, 'parity.yaml'), 'utf8'), /- postman: \.\/app-postman\.postman\.json/);

  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.out);
  const copy = readFileSync(path.join(dir, 'app-postman.postman.json'), 'utf8');
  assertNowhere(SECRETS, { 'the copy': copy, 'what the import printed': imported.out });
  assert.ok(!copy.includes('left_out') && !copy.includes('left out'), copy);
  const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  assert.deepEqual(verdictsOf(report), { 'sign in': 'unchanged', mine: 'unchanged', 'list with header': 'unchanged', 'my profile': 'unchanged', 'password policy': 'unchanged' }, run.out);
  for (const server of [b, c]) {
    const asked = server.log.map((r) => `${r.method} ${r.url} ${r.body}`);
    for (const expected of [
      'POST /api/login {"email":"admin@example.com","remember":true}',
      'GET /api/orders?owner=admin%40example.com ',
      'POST /api/search {"where":"header","show":"X-Api-Key"}',
      'GET /api/users/service-account ',
      'GET /api/password/policy?grant=client_credentials ',
    ]) assert.ok(asked.includes(expected), `${expected} was not asked as recorded: ${asked.join(' | ')}`);
  }
});

// A credential that a collection does repeat (a key in a header, and again in the address of
// another request) is left out of both places. The copy still loads, the requests beside it
// are compared, and the one request that needs the key is not sent: it is inconclusive, and
// says which variable to define. Once both environments define it, the request is sent with
// each environment's own key, which is written nowhere.
test('a request of a collection that repeats a credential waits for it and stops nothing else', async () => {
  const KEY = 'ROTATEKEY-1a2b3c4d5e';
  const OWN = { baseline: 'OWNKEYb-6f7a8b9c0d1e', candidate: 'OWNKEYc-2f3a4b5c6d7e' };
  const collection = (host) => ({
    info: { name: 'app', schema: SCHEMA },
    item: [
      { name: 'orders', request: { method: 'GET', url: `${host}/api/orders`, header: [{ key: 'X-Session', value: KEY }] } },
      { name: 'rotate', request: { method: 'POST', url: { raw: `${host}/api/keys/${KEY}/rotate`, path: ['api', 'keys', KEY, 'rotate'] }, description: `rotates ${KEY}` } },
      { name: 'ping', request: { method: 'GET', url: `${host}/api/ping` } },
    ],
  });
  const [b, c] = [await listen(echoing()), await listen(echoing())];
  const config = (variables) => `version: 1\nenvironments:\n  baseline: { url: "${b.url}"${variables ? `, variables: { x_session: "\${KEY_B}" }` : ''} }\n  candidate: { url: "${c.url}"${variables ? `, variables: { x_session: "\${KEY_C}" }` : ''} }\nsources:\n`;
  const dir = project({ 'in/app.postman.json': JSON.stringify(collection(b.url)), 'parity.yaml': config(false) });
  const imported = await parity(['import', 'in/app.postman.json'], { cwd: dir });
  assert.equal(imported.code, 0, imported.out);
  const copy = readFileSync(path.join(dir, 'app-postman.postman.json'), 'utf8');
  assertNowhere({ key: KEY }, { 'the copy': copy, 'what the import printed': imported.out });
  assert.match(copy, /\/api\/keys\/\{\{\$left_out\.x_session\}\}\/rotate/);
  assert.match(imported.out, /not sent until both environments define that variable/);

  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.out);
  const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  assert.deepEqual(verdictsOf(report), { orders: 'unchanged', rotate: 'inconclusive:template_error', ping: 'unchanged' }, run.out);
  assert.match(report.scenarios.find((s) => s.name === 'rotate').reason, /left out when the collection was imported.*define `x_session`/);
  assert.ok(!b.log.some((r) => r.path.startsWith('/api/keys/')), 'the request was sent without its credential');

  // Supplied, from the environment of the process, for each environment its own.
  writeFileSync(path.join(dir, 'parity.yaml'), `${config(true)}  - postman: ./app-postman.postman.json\n`);
  const supplied = await parity(['compare'], { cwd: dir, env: { KEY_B: OWN.baseline, KEY_C: OWN.candidate } });
  assert.equal(supplied.code, 0, supplied.out);
  const after = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  assert.deepEqual(verdictsOf(after), { orders: 'unchanged', rotate: 'unchanged', ping: 'unchanged' }, supplied.out);
  assert.ok(b.log.some((r) => r.url === `/api/keys/${OWN.baseline}/rotate`), b.log.map((r) => r.url).join(' '));
  assert.ok(c.log.some((r) => r.url === `/api/keys/${OWN.candidate}/rotate`), c.log.map((r) => r.url).join(' '));
  const outputs = { compare: supplied.out };
  for (const file of filesUnder(dir)) if (!file.startsWith('in/')) outputs[file] = readFileSync(path.join(dir, file), 'utf8');
  for (const format of ['html', 'markdown', 'junit']) outputs[`report --format ${format}`] = (await parity(['report', '--format', format], { cwd: dir })).out;
  assertNowhere({ key: KEY, ...OWN }, outputs);
});

// What a recording is searched for is a credential, not a word, and what the import wrote is
// never searched again. A cookie `theme=default`, the password `password` and a pin of six
// digits are left out where they stand; the theme in another address, a member called
// `password_changed_at` and an order number that holds the digits are imported as recorded,
// and those requests are sent. A password that is part of the name of its own variable does
// not turn the reference into one that no variable can satisfy.
test('an import leaves a word that is also a credential where it is, and its own references as they are', async () => {
  const [b, c] = [await listen(echoing()), await listen(echoing())];
  const curl = (host) => [
    `curl ${host}/api/me -b 'theme=default; sid=SIDVALUE-1a2b3c4d5e'`,
    `curl ${host}/api/themes/default`,
    `curl '${host}/api/items?sort=default&limit=5'`,
    `curl ${host}/api/login -H 'Content-Type: application/json' -d '{"username":"ci","password":"PASSWORD"}'`,
    `curl ${host}/api/password/policy`,
    `curl '${host}/api/users?fields=name,password_changed_at'`,
    `curl '${host}/api/unlock?pin=123456'`,
    `curl ${host}/api/orders/1234567`,
    `curl ${host}/api/sessions/SIDVALUE-1a2b3c4d5e/refresh`,
  ].join('\n');
  const dir = project({ 'in/calls.sh': curl(b.url), 'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n` });
  const imported = await parity(['import', 'in/calls.sh'], { cwd: dir });
  assert.equal(imported.code, 0, imported.out);
  const file = readFileSync(path.join(dir, 'tests/parity/requests/calls.yaml'), 'utf8');
  for (const kept of ['path: /api/themes/default', 'sort: default', 'path: /api/password/policy', 'fields: name,password_changed_at', 'path: /api/orders/1234567']) {
    assert.ok(file.includes(kept), `${kept} was not imported as recorded:\n${file}`);
  }
  assert.ok(file.includes("password: '{{$env.IMPORTED_PASSWORD}}'"), file);
  assert.ok(file.includes('path: /api/sessions/{{$env.IMPORTED_COOKIE_SID}}/refresh'), file);
  assert.ok(!/\{\{[^}]*\{\{/.test(file), `a reference inside a reference:\n${file}`);
  assertNowhere({ cookie: 'SIDVALUE-1a2b3c4d5e' }, { file, printed: imported.out });

  const names = { me: 'GET /api/me', theme: 'GET /api/themes/default', items: 'GET /api/items ?sort&limit', login: 'POST /api/login', policy: 'GET /api/password/policy', users: 'GET /api/users ?fields', unlock: 'GET /api/unlock', order: 'GET /api/orders/1234567' };
  const run = await parity(['compare'], { cwd: dir });
  const verdicts = verdictsOf(JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8')));
  for (const sent of ['me', 'theme', 'items', 'policy', 'users', 'unlock', 'order']) assert.equal(verdicts[names[sent]], 'unchanged', `${sent}: ${run.out}`);
  assert.equal(verdicts[names.login], 'inconclusive:template_error', run.out);
  // With the variables set, every request can be sent: no reference is one nothing satisfies.
  const set = await parity(['compare'], { cwd: dir, env: { IMPORTED_PASSWORD: 'supplied-pw-1a2b3c', IMPORTED_COOKIE_SID: 'supplied-sid-4d5e6f' } });
  const all = verdictsOf(JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8')));
  assert.deepEqual([...new Set(Object.values(all))], ['unchanged'], set.out);
  assert.ok(b.log.some((r) => r.url === '/api/sessions/supplied-sid-4d5e6f/refresh'));
});
