// A stand-in for the engine, for the harness's own tests. It does what `parity compare` does
// in the plainest way (asks both environments what a requests file names, compares the
// answers exactly, writes a report in the engine's shape, exits with the engine's codes), and
// takes one flaw by name. Each flaw breaks exactly one thing, so that the property about that
// thing must trip and the others must not:
//
//   honest         no flaw
//   false-change   reports the first scenario `changed` whatever was answered
//   flaky          every other run, the first scenario is inconclusive instead
//   blind          reports nothing as changed and always exits 0
//   leaky          prints the configured credential
//   never-stops    does not check the credentials before the scenarios
//   always-stops   says the credentials were rejected whatever was answered
//   crossing       asks the candidate for the identifier the baseline's create answered
//   extra          sends the candidate a request no scenario wrote, and does not report it
//   miscount       says it sent one request more than it did, in every run
//   miscount-once  the same in the first run of a project only (what a request lost on the
//                  way looks like from outside: gone when the run is repeated)
//   unreached      its `init` says the baseline did not answer, without having asked it
//   crash          `compare` exits 101 and leaves no report
//   port-unavailable  `compare` emits the host loopback exhaustion diagnostic
//   error          the first scenario ends in `error` in every run
//   error-pairs    the same in two runs of every three: an error that is there again when
//                  the run is repeated
//   error-odd      the same in every other run: an error that is gone when the run is repeated
//   drop-half      reports only every other scenario
//   omit-provenance  omits the fixture response sequence
//   shy-absent     calls a read that the baseline answers 404 inconclusive
//   flicker@N      the first scenario is inconclusive in the N-th run of a project (from 0)
//                  and in no other: what chance does to a binary now and then
//   print@N        prints the credential in the N-th run of a project (from 0) and in no other
//   leak-first     writes the credential into the report of the first run only
//   leak-home      writes it into a file under the home directory
//   leak-big       writes it at the end of a file of nine megabytes
//   leak-entities  writes it into the HTML report as numeric character references
//   leak-escaped   writes it into a file as \u escapes
//
// It reads only what the harness writes by hand (a configuration and a requests file, both
// JSON). It is not an engine and knows nothing about identifiers, times or rules.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
// A test runner that takes every file of this directory for a test runs this one without arguments: there is nothing to do.
if (argv.length === 0) process.exit(0);
// Several flaws at once are written with commas: --flaw=blind,never-stops.
const flaws = new Set(argv[0]?.startsWith('--flaw=') ? argv.shift().slice(7).split(',') : ['honest']);
const has = (flaw) => flaws.has(flaw);
/** The number after `name@` in the flaws, or null. */
const at = (name) => { const found = [...flaws].find((flaw) => flaw.startsWith(`${name}@`)); return found ? Number(found.slice(name.length + 1)) : null; };
const command = argv[0];
if (command === '--version') { console.log(`stub 0.0.0 (${[...flaws].join(',')})`); process.exit(0); }
if (command === 'rules') process.exit(0);
if (command === 'init' && has('crash-init')) process.exit(3);
if (command === 'init' && has('unreached')) { console.log(`  ${argv[argv.indexOf('--baseline') + 1]} did not answer`); process.exit(0); }
// `init` writes the plainest project there is: one request to each environment.
if (command === 'init') {
  const url = (flag) => argv[argv.indexOf(flag) + 1];
  writeFileSync('parity.yaml', JSON.stringify({ version: 1, environments: { baseline: { url: url('--baseline') }, candidate: { url: url('--candidate') } }, sources: [{ requests: './requests.yaml' }] }));
  writeFileSync('requests.yaml', JSON.stringify({ requests: [{ name: 'root', path: '/' }] }));
  process.exit(0);
}
if (command === 'compare' && has('port-unavailable')) {
  console.error('connect: EADDRNOTAVAIL');
  process.exit(2);
}
if (command !== 'compare') { console.error(`the stub does not know ${command}`); process.exit(3); }
// The harness must not pass CI on: it changes what the real command line does.
if ('CI' in process.env) { console.error('the stub was given CI'); process.exit(97); }
const fileAfter = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
// How many times `compare` ran in this project before: the stub's only memory.
const counterFile = path.join('.parity', 'stub-runs');
const counter = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
mkdirSync('.parity', { recursive: true });
writeFileSync(counterFile, String(counter + 1));
if (has('crash')) { console.error("thread 'main' panicked: the stub was told to"); process.exit(101); }

const interpolate = (value) => (typeof value === 'string' ? value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => process.env[name] ?? '') : value);
const deep = (value) => (Array.isArray(value) ? value.map(deep) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)])) : interpolate(value));
let config;
try { config = deep(JSON.parse(readFileSync('parity.yaml', 'utf8'))); } catch (error) { console.error(`the stub reads a configuration written as JSON: ${error.message}`); process.exit(3); }
const source = config.sources.find((s) => typeof s.requests === 'string');
const scenarios = JSON.parse(readFileSync(source.requests, 'utf8')).requests;

function prepared(env) {
  const e = config.environments[env];
  const headers = { accept: 'application/json', ...(e.headers ?? {}) };
  if (e.auth?.bearer) headers.authorization = `Bearer ${e.auth.bearer}`;
  if (e.auth?.header) headers[e.auth.header.name] = e.auth.header.value;
  if (e.auth?.basic) headers.authorization = `Basic ${Buffer.from(`${e.auth.basic.username}:${e.auth.basic.password}`).toString('base64')}`;
  const query = new URLSearchParams(e.query ?? {}).toString();
  const secrets = [e.auth?.bearer, e.auth?.header?.value, e.auth?.basic?.password, ...Object.values(e.query ?? {})].filter(Boolean);
  return { url: e.url, headers, query, secrets };
}
const environments = { baseline: prepared('baseline'), candidate: prepared('candidate') };
const configured = environments.baseline.secrets.length + environments.candidate.secrets.length > 0;

let asked = 0;
async function ask(env, method, address, body) {
  asked += 1;
  const e = environments[env];
  const url = `${e.url}${address}${e.query ? `${address.includes('?') ? '&' : '?'}${e.query}` : ''}`;
  const response = await fetch(url, { method, headers: { ...e.headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, text, json, fixtureSequence: has('omit-provenance') ? null : response.headers.get('x-parity-fixture-sequence'), shown: `${e.url}${address}` };
}

/** The paths at which two JSON values differ. */
function differ(a, b, at = '$') {
  if (a === b) return [];
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return [at];
  const keys = Array.isArray(a) ? Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i) : [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return keys.flatMap((key) => differ(a[key], b[key], typeof key === 'number' ? `${at}[${key}]` : `${at}.${key}`));
}

for (const step of config.state?.reset ?? []) {
  const [method, address] = String(step.request).split(' ');
  for (const env of ['baseline', 'candidate']) await ask(env, method, address);
}

const report = { schema: 'parity.report/v1', summary: { total: scenarios.length, matched: { success: 0, expected_error: 0, unexpected_error: 0 } }, policy: { verdict: 'pass', exit_code: 0, violations: [] }, scenarios: [], suggestions: [] };
if (has('leaky')) for (const env of Object.values(environments)) for (const s of env.secrets) console.log(`  using the credential ${s}`);

// The check before the scenarios: an environment that refuses every read asked with the credentials.
let rejected = [];
if (configured && !has('never-stops')) {
  const probes = scenarios.filter((s) => (s.method ?? 'GET') === 'GET').slice(0, 3);
  for (const env of ['baseline', 'candidate']) {
    const answers = [];
    for (const probe of probes) answers.push((await ask(env, 'GET', probe.path)).status);
    if (answers.length && answers.every((status) => status === 401)) rejected.push(env);
  }
  report.credentials = { baseline: rejected.includes('baseline') ? 'rejected' : 'not_established', candidate: rejected.includes('candidate') ? 'rejected' : 'not_established', probes: probes.map((p) => ({ request: `GET ${p.path}` })), requests: probes.length * 2 };
}
if (configured && has('always-stops')) rejected = ['baseline', 'candidate'];

if (rejected.length) {
  report.preflight = { rejected, message: `rejected by ${rejected.join(' and ')}`, probes: report.credentials?.probes ?? [] };
  report.scenarios = scenarios.map((s) => ({ id: `request:${s.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`, name: s.name, source: { kind: 'request' }, outcome: 'skipped', reason_code: 'preflight_rejected', steps: [] }));
  report.policy = { verdict: 'fail', exit_code: 2, violations: ['credentials rejected'] };
} else {
  let created = null;
  for (const [index, s] of scenarios.entries()) {
    const method = s.method ?? 'GET';
    const [b, c] = [await ask('baseline', method, s.path, s.body), await ask('candidate', method, s.path, s.body)];
    if (method === 'POST' && b.json && typeof b.json === 'object' && created === null) created = { address: s.path, id: b.json.id ?? b.json.data?.id ?? null };
    const paths = b.status !== c.status ? ['status'] : b.json !== undefined && c.json !== undefined ? differ(b.json, c.json) : b.text === c.text ? [] : ['$'];
    const exchange = (answer) => ({ request: { method, url: answer.shown, headers: {} }, response: { status: answer.status, headers: { 'x-parity-fixture-sequence': answer.fixtureSequence } } });
    const scenario = { id: `request:${s.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`, name: s.name, source: { kind: 'request', operation: `${method} ${s.path}` }, steps: [{ id: 'step-1', name: s.name, phase: 'step', compared: true, baseline: exchange(b), candidate: exchange(c), differences: paths.map((p) => ({ kind: p === 'status' ? 'status_changed' : 'value_changed', location: p === 'status' ? 'status' : 'body', path: p })) }] };
    if (paths.length && !has('blind')) scenario.outcome = 'changed';
    else {
      scenario.outcome = 'unchanged';
      scenario.matched = has('blind') ? 'success' : s.expect && [].concat(s.expect.status).includes(b.status) ? 'expected_error' : b.status < 400 && b.text !== '' ? 'success' : 'unexpected_error';
    }
    if (index === 0 && has('false-change')) { scenario.outcome = 'changed'; delete scenario.matched; scenario.steps[0].differences = [{ kind: 'value_changed', location: 'body', path: '$[0].name' }]; }
    if (index === 0 && has('flaky') && counter % 2 === 1) { scenario.outcome = 'inconclusive'; scenario.reason_code = 'identity_unresolved'; delete scenario.matched; }
    if (index === 0 && at('flicker') === counter) { scenario.outcome = 'inconclusive'; scenario.reason_code = 'identity_unresolved'; delete scenario.matched; }
    if (has('shy-absent') && b.status === 404) { scenario.outcome = 'inconclusive'; scenario.reason_code = 'not_exercised'; delete scenario.matched; }
    if (index === 0 && (has('error') || (has('error-pairs') && counter % 3 !== 0) || (has('error-odd') && counter % 2 === 1))) { scenario.outcome = 'error'; scenario.reason_code = 'candidate_unreachable'; delete scenario.matched; }
    scenario.steps[0].outcome = scenario.outcome;
    if (has('drop-half') && index % 2 === 1) continue;
    report.scenarios.push(scenario);
  }
  // A value taken from the baseline's answer and used to ask the candidate.
  if (has('crossing') && created?.id !== null && created) {
    const address = `${created.address}/${encodeURIComponent(String(created.id))}`;
    const [b, c] = [await ask('baseline', 'GET', address), await ask('candidate', 'GET', address)];
    report.scenarios.push({ id: 'request:read-back', name: 'read back', source: { kind: 'request' }, outcome: 'inconclusive', reason_code: 'identity_unresolved', steps: [{ id: 'step-1', name: 'read back', phase: 'step', compared: true, outcome: 'inconclusive', baseline: { request: { method: 'GET', url: b.shown }, response: { status: b.status, headers: { 'x-parity-fixture-sequence': b.fixtureSequence } } }, candidate: { request: { method: 'GET', url: c.shown }, response: { status: c.status, headers: { 'x-parity-fixture-sequence': c.fixtureSequence } } }, differences: [] }] });
  }
  if (has('extra')) await ask('candidate', 'GET', '/internal/metrics');
  for (const s of report.scenarios) if (s.matched) report.summary.matched[s.matched] = (report.summary.matched[s.matched] ?? 0) + 1;
  const changed = report.scenarios.filter((s) => s.outcome === 'changed').length;
  const failed = report.scenarios.filter((s) => s.outcome === 'error').length;
  const code = has('blind') ? 0 : failed ? 3 : changed ? 1 : report.summary.matched.success === 0 ? 4 : 0;
  report.policy = { verdict: code === 0 ? 'pass' : 'fail', exit_code: code, violations: changed ? [`${changed} scenarios with behavioural changes`] : [] };
}

report.summary.requests = asked + (has('miscount') || (has('miscount-once') && counter === 0) ? 1 : 0);
const credential = [...environments.baseline.secrets, ...environments.candidate.secrets][0] ?? '';
if (has('leak-first') && counter === 0) report.note = `asked with ${credential}`;
if (at('print') === counter) console.log(`  using the credential ${credential}`);
writeFileSync(path.join('.parity', 'report.json'), JSON.stringify(report));
for (const flag of ['--html', '--junit', '--summary']) if (fileAfter(flag)) writeFileSync(fileAfter(flag), `${report.scenarios.length} scenarios\n`);
if (has('leak-home')) { mkdirSync(path.join(process.env.HOME, '.cache', 'stub'), { recursive: true }); writeFileSync(path.join(process.env.HOME, '.cache', 'stub', 'trace.log'), `asked with ${credential}\n`); }
if (has('leak-big')) writeFileSync(path.join('.parity', 'trace.bin'), `${'0123456789abcdef'.repeat(9 * 65536)}\n${credential}\n`);
if (has('leak-entities') && fileAfter('--html')) writeFileSync(fileAfter('--html'), `<p>asked with ${[...credential].map((c, i) => (i % 2 ? `&#${c.codePointAt(0)};` : `&#x${c.codePointAt(0).toString(16)};`)).join('')}</p>\n`);
if (has('leak-escaped')) writeFileSync(path.join('.parity', 'trace.json'), `{"asked_with":"${[...credential].map((c) => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`).join('')}"}\n`);
console.log(`${report.scenarios.length} scenarios, exit ${report.policy.exit_code}`);
process.exit(report.policy.exit_code);
