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

// FINDING 08 (wrong correspondence between resources; the code predates round 2 and item 6
// copied it into the new `existing_items`). Pairs are stored and looked up by BARE VALUE
// (identity.rs key_of: `n:1`), not per resource. A declared key on `users` pairs user 1 with
// user 2. The item-read binding then asks "which candidate identifier is baseline 1?" for a
// BOARD (identity.rs:1439-1446 and :1473-1477: `self.map.forward.get(&key_of(&own))`), gets the
// user's pair, and sends the candidate a different board. Boards are byte-identical in both
// environments here; the item read is reported `changed`.
const usersB = [{ id: 1, email: 'ada@x.test' }, { id: 2, email: 'bob@x.test' }];
const usersC = [{ id: 2, email: 'ada@x.test' }, { id: 3, email: 'bob@x.test' }]; // the candidate numbered its users from 2
const boards = [{ id: 1, title: 'Launch' }, { id: 2, title: 'Ops' }, { id: 3, title: 'Hiring' }]; // the same in both
const api = (users) => (r) => (r.path === '/users' ? users : r.path === '/boards' ? boards : itemOf(boards, 'id', '/boards')(r));
const paths = { '/users': { get: op() }, '/boards': { get: op() }, '/boards/{id}': { get: op([P('id', { type: 'integer' })]) } };
const key = 'identity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }';

const [b, c] = [await serve(api(usersB)), await serve(api(usersC))];
const dir = project('work-08/keyed', { baseline: b, candidate: c, paths, config: key });
const run = await compare(dir, [b.log, c.log]);
const read = scenario(run.report, 'openapi:GET /boards/{id}#valid');
console.log('users: baseline ids 1,2; candidate ids 2,3; `key: [email]` declared. boards: ids 1,2,3 with the same titles in both.');
console.log(`pairs the engine recorded: ${JSON.stringify((run.report.identity?.mappings ?? []).map((m) => [m.label, m.baseline, m.candidate, m.evidence]))}`);
console.log(`GET /boards/{id} valid: ${verdict(read)}`);
console.log(`  baseline was asked:  ${sent(read, 'baseline')}`);
console.log(`  candidate was asked: ${sent(read, 'candidate')}`);
console.log(`  differences: ${JSON.stringify((read?.steps[0]?.differences ?? []).map((d) => [d.path, d.baseline, d.candidate]))}`);
console.log(`exit code ${run.code}`);
check('the candidate was asked for board 2 where the baseline was asked for board 1, on the strength of a pair of USERS', b.log.includes('GET /boards/1') && c.log.includes('GET /boards/2') && !c.log.includes('GET /boards/1'));
check('identical boards are reported as changed', read?.outcome === 'changed');

// Control: no key. The same boards, the same servers.
const dir2 = project('work-08/no-key', { baseline: b, candidate: c, paths });
const run2 = await compare(dir2, [b.log, c.log]);
const read2 = scenario(run2.report, 'openapi:GET /boards/{id}#valid');
console.log(`control, no key declared: GET /boards/{id} valid: ${verdict(read2)}; asked: ${sent(read2, 'baseline')} | ${sent(read2, 'candidate')}`);
check('control: without the users key the same item read is unchanged', read2?.outcome === 'unchanged' && read2?.matched === 'success');

// The same mechanism in the comparison itself (diff side, identity.rs judge/whole by bare value):
// a card that sits on board 1 in the baseline and on board 2 in the candidate. With the users
// key declared, 1 -> 2 is "a pair", and the wrong board is reported as unchanged.
{
  const card = (board) => ({ id: 10, title: 'Ship it', board_id: board });
  const cards = (users, board) => (r) => (r.path === '/users' ? users : r.path === '/card' ? card(board) : null);
  const p = { '/users': { get: op() }, '/card': { get: op() } };
  const [b3, c3] = [await serve(cards(usersB, 1)), await serve(cards(usersC, 2))];
  const withKey = await compare(project('work-08/card-keyed', { baseline: b3, candidate: c3, paths: p, config: key }), [b3.log, c3.log]);
  const s1 = scenario(withKey.report, 'openapi:GET /card#valid');
  console.log(`\nGET /card: baseline {"board_id": 1}, candidate {"board_id": 2} (the card is on another board)`);
  console.log(`  users key declared: ${verdict(s1)}, equivalence: ${s1?.equivalence}, differences: ${JSON.stringify(s1?.steps[0]?.differences ?? [])}, exit code ${withKey.code}`);
  const noKey = await compare(project('work-08/card-no-key', { baseline: b3, candidate: c3, paths: p }), [b3.log, c3.log]);
  const s2 = scenario(noKey.report, 'openapi:GET /card#valid');
  console.log(`  no key:             ${verdict(s2)}, differences: ${JSON.stringify((s2?.steps[0]?.differences ?? []).map((d) => [d.path, d.baseline, d.candidate]))}`);
  check('a reference to a different board is reported unchanged ("verified") because 1 -> 2 is a pair of users', s1?.outcome === 'unchanged' && s2?.outcome === 'changed');
}
await finish();
