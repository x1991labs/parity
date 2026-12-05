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

// FINDING 07 (found while establishing the "per-environment identifiers with a declared key"
// case; present at engine-freeze-1 too: round 1, planka-with-rules-1, `request:get-api-users`).
// Once a natural key pairs resources whose identifiers differ, every list of two or more of
// them is compared with the baseline's own second answer UNDER THE BASELINE->CANDIDATE PAIRS
// (runner.rs:2861 baseline_stability and runner.rs:3009 replay call diff::compare with the
// step's rules, identity map included; diff.rs:1125 array_by_identity then looks in the
// baseline's replay for the CANDIDATE's identifiers, finds none, and reports the list as
// unpaired). The engine concludes that the baseline varies:
//   - a list that is identical in both environments is `inconclusive:nondeterministic`;
//   - a real difference inside the list is marked "also varies between two baseline runs",
//     the scenario is inconclusive, and the report advises an ignore rule for the faulted member.
const base = [{ id: 'b-aaa', email: 'ada@x.test', name: 'ada' }, { id: 'b-bbb', email: 'bob@x.test', name: 'bob' }];
const cand = [{ id: 'c-111', email: 'ada@x.test', name: 'ada' }, { id: 'c-222', email: 'bob@x.test', name: 'bob' }];
const api = (list) => (r) => (r.path === '/users' ? list : itemOf(list, 'id', '/users')(r));
const paths = { '/users': { get: op() }, '/users/{id}': { get: op([P('id')]) } };
const key = 'identity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }';

// 1. Identical data, each environment's own identifiers, the key declared. The servers are static.
{
  const [b, c] = [await serve(api(base)), await serve(api(cand))];
  const dir = project('work-07/identical', { baseline: b, candidate: c, paths, config: key });
  const run = await compare(dir, [b.log, c.log]);
  const list = scenario(run.report, 'openapi:GET /users#valid');
  console.log('1. identical users, per-environment identifiers, `key: [email]` declared; both servers answer the same bytes every time');
  console.log(`   pairs: ${JSON.stringify((run.report.identity?.mappings ?? []).map((m) => [m.baseline, m.candidate, m.evidence]))}`);
  console.log(`   GET /users valid: ${verdict(list)}`);
  console.log(`   reason: ${list?.reason}`);
  check('1: a static list is reported as varying in the baseline', list?.reason_code === 'nondeterministic');
  // Control: the same run with the second-answer check switched off.
  const dir2 = project('work-07/identical-check-off', { baseline: b, candidate: c, paths, config: `${key}\nexecution: { nondeterminism_check: off }` });
  const run2 = await compare(dir2, [b.log, c.log]);
  console.log(`   control, \`nondeterminism_check: off\`: GET /users valid: ${verdict(scenario(run2.report, 'openapi:GET /users#valid'))}`);
  check('1 control: with the check off the same list is unchanged', scenario(run2.report, 'openapi:GET /users#valid')?.outcome === 'unchanged');
}
// 2. The candidate returns a wrong name for bob in the list.
{
  const faulty = cand.map((u) => (u.id === 'c-222' ? { ...u, name: 'mallory' } : u));
  const [b, c] = [await serve(api(base)), await serve(api(faulty))];
  const dir = project('work-07/fault', { baseline: b, candidate: c, paths, config: key });
  const run = await compare(dir, [b.log, c.log]);
  const list = scenario(run.report, 'openapi:GET /users#valid');
  const differences = list?.steps[0]?.differences ?? [];
  console.log('2. the same, and the candidate lists bob as "mallory"');
  console.log(`   GET /users valid: ${verdict(list)}`);
  console.log(`   differences: ${JSON.stringify(differences.map((d) => ({ path: d.path, baseline: d.baseline, candidate: d.candidate, nondeterministic: d.nondeterministic ?? false })))}`);
  console.log(`   reason: ${list?.reason}`);
  check('2: a real difference in a keyed list is attributed to baseline noise and the scenario is inconclusive, not changed', list?.outcome === 'inconclusive' && differences.some((d) => d.path === '$[1].name' && d.nondeterministic === true));
  check('2: the report advises an ignore rule for the faulted member', /Add ignore rules for: \$\[\*\]\.name/.test(list?.reason ?? ''));
}
// 3. The acceptance rig's path: no key in the configuration; the proposed `natural_key` rule is
//    accepted by its id (`parity rules accept`), as acceptance.mjs:303-313 does.
{
  const [b, c] = [await serve(api(base)), await serve(api(cand))];
  const dir = project('work-07/accepted-rule', { baseline: b, candidate: c, paths });
  const before = await compare(dir, [b.log, c.log]);
  const ids = (before.report.suggestions ?? []).map((s) => s.rule.id);
  console.log('3. no key configured; the proposal accepted by id');
  console.log(`   default run: GET /users valid: ${verdict(scenario(before.report, 'openapi:GET /users#valid'))}; proposed: ${JSON.stringify((before.report.suggestions ?? []).map((s) => [s.rule.kind, s.rule.operation, s.rule.key]))}`);
  const accepted = await parity(['rules', 'accept', ...ids], dir);
  const after = await compare(dir, [b.log, c.log]);
  const list = scenario(after.report, 'openapi:GET /users#valid');
  console.log(`   \`parity rules accept ${ids.join(' ')}\` exit ${accepted.code}; next run: GET /users valid: ${verdict(list)}`);
  check('3: after the proposed key is accepted the list is inconclusive for "varying"', ids.length === 1 && accepted.code === 0 && list?.reason_code === 'nondeterministic');
}
await finish();
