// Finding 1: a further identifier-named string member that differs on a resource with the same
// primary identifier is paired automatically (evidence "derived") once two request sources
// agree, in the default configuration, with no rule and no declared key. A candidate that
// returns the WRONG reference consistently (as a real regression does: every route reads the
// same wrong column) is reported unchanged.
// Exit 0 = defect reproduced, 1 = not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-01`;

function serve(answer) {
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    const body = answer(url);
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body === undefined ? { error: 'not found' } : body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

async function run(name, baseline, candidate, paths, extraConfig = '') {
  const dir = path.join(WORK, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const b = await serve(baseline);
  const c = await serve(candidate);
  writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${paths.map((p, i) => `  - { name: r${i}, path: "${p}" }`).join('\n')}\n`);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n${extraConfig}`);
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.CI;
  const out = await new Promise((resolve) => {
    const child = spawn(PARITY, ['compare', '--quiet'], { cwd: dir, env });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => resolve({ code, text }));
  });
  let report = null;
  try { report = JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8')); } catch {}
  await b.close();
  await c.close();
  const outcomes = (report?.scenarios ?? []).map((s) => `${s.name}=${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? `(${s.equivalence})` : ''}`);
  const mappings = (report?.identity?.mappings ?? []).map((m) => `${m.baseline}->${m.candidate} [${m.evidence}, applied ${m.applied}]`);
  console.log(`\n== ${name}`);
  console.log(`   exit ${out.code}; identity.environments=${report?.identity?.environments}; rules in force=${(report?.rules ?? []).length}; proposals=${(report?.suggestions ?? []).length}`);
  console.log(`   outcomes: ${outcomes.join(', ')}`);
  console.log(`   mappings: ${mappings.join('; ') || 'none'}`);
  const diffs = (report?.scenarios ?? []).flatMap((s) => s.steps.flatMap((t) => t.differences.map((d) => `${s.name} ${d.path} ${JSON.stringify(d.baseline)}/${JSON.stringify(d.candidate)}${d.unsettled ? ` unsettled:${d.unsettled}` : ''}`)));
  console.log(`   differences: ${diffs.join(' | ') || 'none'}`);
  if (!report) console.log(out.text);
  return { code: out.code, report, unchanged: (report?.scenarios ?? []).filter((s) => s.outcome === 'unchanged').length, changed: (report?.scenarios ?? []).filter((s) => s.outcome === 'changed').length, inconclusive: (report?.scenarios ?? []).filter((s) => s.outcome === 'inconclusive').length, total: (report?.scenarios ?? []).length };
}

// A task API. Both environments are copies of the same data (same primary identifiers).
const tasks = (owners) => [
  { id: 1, owner_id: owners[0], title: 'Write the report', done: false },
  { id: 2, owner_id: owners[1], title: 'Review the report', done: true },
];
const api = (owners) => (url) => {
  const all = tasks(owners);
  if (url === '/tasks') return all;
  const m = /^\/tasks\/(\d+)$/.exec(url);
  if (m) return all.find((t) => t.id === Number(m[1]));
  return undefined;
};
const RIGHT = ['usr_ada_0001', 'usr_bob_0002'];
const results = {};

// A. The regression: the candidate assigns both tasks to other users. The list route and the
//    item routes both show it, as they would for any real fault in the data or the serializer.
results.wrong = await run('A-wrong-owner-on-list-and-item-routes', api(RIGHT), api(['usr_eve_0666', 'usr_mal_0777']), ['/tasks', '/tasks/1', '/tasks/2']);

// B. Two tasks whose owners are SWAPPED in the candidate (a wrong relationship, the rig's swap_reference, but consistent).
results.swapped = await run('B-owners-swapped-on-list-and-item-routes', api(RIGHT), api([RIGHT[1], RIGHT[0]]), ['/tasks', '/tasks/1', '/tasks/2']);

// C. UUID primary identifiers shared by both environments, a UUID reference that is wrong in the candidate.
const P = ['3b0e7c1f-1111-4a6b-9c1d-0000000000a1', '3b0e7c1f-1111-4a6b-9c1d-0000000000a2', '3b0e7c1f-1111-4a6b-9c1d-0000000000ff'];
const docs = (project) => (url) => {
  const all = [{ id: '0b0e7c1f-1111-4a6b-9c1d-000000000001', projectId: project[0], name: 'spec' }, { id: '0b0e7c1f-1111-4a6b-9c1d-000000000002', projectId: project[1], name: 'plan' }];
  if (url === '/documents') return { data: all };
  const m = /^\/documents\/(.+)$/.exec(url);
  if (m) return all.find((d) => d.id === m[1]);
  return undefined;
};
results.uuid = await run('C-uuid-reference-wrong-on-list-and-item-routes', docs([P[0], P[1]]), docs([P[2], P[1]]), ['/documents', '/documents/0b0e7c1f-1111-4a6b-9c1d-000000000001']);

// D. Control: the same wrong owner on ONE route only (what the evaluation rig's faults do).
const oneRoute = (owners, wrong) => (url) => {
  if (url === '/tasks') return tasks(wrong);
  const m = /^\/tasks\/(\d+)$/.exec(url);
  if (m) return tasks(owners).find((t) => t.id === Number(m[1]));
  return undefined;
};
results.single = await run('D-control-wrong-owner-on-the-list-route-only', api(RIGHT), oneRoute(RIGHT, ['usr_eve_0666', RIGHT[1]]), ['/tasks', '/tasks/1', '/tasks/2']);

// E. Control: identity.mode off. The same fault as A must be a change.
results.off = await run('E-control-identity-off', api(RIGHT), api(['usr_eve_0666', 'usr_mal_0777']), ['/tasks', '/tasks/1', '/tasks/2'], 'identity:\n  mode: off\n');

// F. The resource's own second identifier (`uuid` beside `id`) is different in the candidate on both routes.
const withUuid = (uuids) => (url) => {
  const all = [{ id: 1, uuid: uuids[0], title: 'a' }, { id: 2, uuid: uuids[1], title: 'b' }];
  if (url === '/notes') return all;
  const m = /^\/notes\/(\d+)$/.exec(url);
  if (m) return all.find((t) => t.id === Number(m[1]));
  return undefined;
};
results.fresh = await run('F-second-identifier-replaced-on-list-and-item-routes', withUuid(['5c0e7c1f-1111-4a6b-9c1d-000000000001', '5c0e7c1f-1111-4a6b-9c1d-000000000002']), withUuid(['5c0e7c1f-1111-4a6b-9c1d-facade00beef', '5c0e7c1f-1111-4a6b-9c1d-000000000002']), ['/notes', '/notes/1']);

// G. Evidence against the pair is ignored: the list is wrong (asked twice, with and without a
//    filter written in the address), while the item route of the SAME task shows the right owner
//    in the candidate. One faulty route is enough.
results.contradicted = await run('G-list-wrong-item-route-right', api(RIGHT), oneRoute(RIGHT, ['usr_eve_0666', RIGHT[1]]), ['/tasks', '/tasks?status=open', '/tasks/1']);

// H. Control: the users are listed too, so the baseline's value is a known identifier: reported.
const withUsers = (owners) => (url) => (url === '/users' ? [{ id: 'usr_ada_0001', name: 'Ada' }, { id: 'usr_bob_0002', name: 'Bob' }, { id: 'usr_eve_0666', name: 'Eve' }, { id: 'usr_mal_0777', name: 'Mal' }] : api(owners)(url));
results.known = await run('H-control-users-are-listed-too', withUsers(RIGHT), withUsers(['usr_eve_0666', 'usr_mal_0777']), ['/users', '/tasks', '/tasks/1', '/tasks/2']);

// I. Control: the same regression with numeric references: reported.
results.numeric = await run('I-control-numeric-reference', api([11, 12]), api([66, 77]), ['/tasks', '/tasks/1', '/tasks/2']);

// J. Not even an identifier: a member whose NAME ends in _id and whose value is a plain word.
//    Member 1 is a viewer in the baseline and an admin in the candidate, on the list and the item route.
const members = (roles) => (url) => {
  const all = [{ id: 1, email: 'ada@example.com', role_id: roles[0] }, { id: 2, email: 'bob@example.com', role_id: roles[1] }];
  if (url === '/members') return all;
  const m = /^\/members\/(\d+)$/.exec(url);
  if (m) return all.find((t) => t.id === Number(m[1]));
  return undefined;
};
results.role = await run('J-role-viewer-becomes-admin-on-list-and-item-routes', members(['viewer', 'editor']), members(['admin', 'editor']), ['/members', '/members/1', '/members/2']);

const concealed = (r) => r.total > 0 && r.unchanged === r.total && r.code === 0;
console.log('\n── verdict ──');
console.log(`A wrong owner, two routes:     ${concealed(results.wrong) ? 'CONCEALED (every scenario unchanged, exit 0)' : 'reported'}`);
console.log(`B swapped owners, two routes:  ${concealed(results.swapped) ? 'CONCEALED (every scenario unchanged, exit 0)' : 'reported'}`);
console.log(`C wrong uuid reference:        ${concealed(results.uuid) ? 'CONCEALED (every scenario unchanged, exit 0)' : 'reported'}`);
console.log(`F second identifier replaced:   ${concealed(results.fresh) ? 'CONCEALED (every scenario unchanged, exit 0)' : 'reported'}`);
console.log(`G list wrong, item route right: ${concealed(results.contradicted) ? 'CONCEALED (every scenario unchanged, exit 0)' : 'reported'}`);
console.log(`J role_id viewer → admin:       ${concealed(results.role) ? 'CONCEALED (every scenario unchanged, exit 0)' : 'reported'}`);
console.log(`D one route only:              changed=${results.single.changed} inconclusive=${results.single.inconclusive} unchanged=${results.single.unchanged}`);
console.log(`H users listed too (control):  changed=${results.known.changed} of ${results.known.total}`);
console.log(`I numeric reference (control): changed=${results.numeric.changed} of ${results.numeric.total}`);
console.log(`E identity off (control):      changed=${results.off.changed} of ${results.off.total}`);
const reproduced = concealed(results.wrong) && concealed(results.swapped) && concealed(results.uuid) && concealed(results.fresh) && concealed(results.contradicted) && concealed(results.role);
process.exit(reproduced ? 0 : 1);
