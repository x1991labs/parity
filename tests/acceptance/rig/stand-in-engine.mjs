#!/usr/bin/env node
// A STAND-IN FOR THE ENGINE, for testing the rig. THIS IS NOT PARITY and shares no code with
// it: about a hundred lines that fetch the same addresses from two servers and compare the
// JSON they get, writing a report with the members the rig reads. It exists so that the
// acceptance program (scripts/eval/acceptance.mjs) can be run from end to end in a test
// without the engine and without any application: see end-to-end.test.mjs.
//
// It understands: `--version`; `init --baseline URL --candidate URL`; `compare --quiet
// [--candidate URL]`; `rules accept ID…`; `report --format X`.
//
// A scenario whose two answers differ is asked of the baseline once more: if the baseline does
// not agree with itself there, the scenario is `inconclusive` (`nondeterministic`), otherwise
// `changed`. With STAND_IN_PANICS_WITH_RULES set it stops with exit status 101 and writes no
// report once a rule has been accepted, as an engine that crashes would; with
// STAND_IN_PANICS_AT=4,5 it does so in its 4th and 5th comparison (counted in the file
// STAND_IN_COUNTER names), after it has made its requests; with STAND_IN_STOPS_AT=2 its
// second comparison is stopped as if the candidate had rejected the credentials; with
// STAND_IN_LEAKS it prints the candidate's credential in `report --format junit`.
//
// It always reports one applied pair of identifiers (a → b), and a second one (c → x) once a
// rule is in force: enough for the rig's judging of pairs to have something to judge.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
const RULES = 'parity.rules.yaml';
const readRules = () => {
  if (!existsSync(RULES)) return [];
  const rules = [];
  for (const line of readFileSync(RULES, 'utf8').split('\n')) {
    if (line.startsWith('- id: ')) rules.push({ id: line.slice(6).trim() });
    else if (/^ {2}(kind|operation|path): /.test(line)) rules.at(-1)[line.trim().split(': ')[0]] = line.trim().split(': ').slice(1).join(': ');
  }
  return rules;
};
/** Every scalar of a JSON value with its location, lists entered as `[*]`. */
const scalars = (value, at = '$', out = new Map()) => {
  if (Array.isArray(value)) value.forEach((item, i) => scalars(item, `${at}[${i}]`, out));
  else if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) scalars(value[key], `${at}.${key}`, out);
  else out.set(at, value);
  return out;
};
const general = (location) => location.replace(/\[\d+\]/g, '[*]');

if (argv[0] === '--version') {
  console.log('parity-stand-in 0.0.0 (not Parity: a stand-in for testing the rig)');
} else if (argv[0] === 'init') {
  const [baseline, candidate] = [valueOf('--baseline'), valueOf('--candidate')];
  writeFileSync('parity.yaml', `version: 1\n\nenvironments:\n  baseline:\n    url: ${baseline}\n  candidate:\n    url: ${candidate}\n\nsources:\n  - workflows: ./tests/parity/\n\ngeneration:\n  seed: 42\n`);
  const description = await fetch(`${baseline}/openapi.json`).then((res) => (res.ok ? res.json() : null)).catch(() => null);
  if (description) {
    writeFileSync('openapi.json', JSON.stringify(description));
    console.log(`Found the OpenAPI 3 description at ${baseline}/openapi.json (${Object.keys(description.paths).length} operations)`);
  } else {
    console.log('This API publishes no description.');
  }
} else if (argv[0] === 'compare') {
  if (process.env.STAND_IN_PANICS_WITH_RULES && existsSync(RULES)) {
    console.error("thread 'main' panicked at stand-in-engine.mjs: a crash, for the test of the rig");
    process.exit(101);
  }
  // Which comparison this is, for the modes that act on a numbered one.
  let nth = 0;
  if (process.env.STAND_IN_COUNTER) {
    nth = (existsSync(process.env.STAND_IN_COUNTER) ? Number(readFileSync(process.env.STAND_IN_COUNTER, 'utf8')) : 0) + 1;
    writeFileSync(process.env.STAND_IN_COUNTER, String(nth));
  }
  const numbered = (name) => (process.env[name] ?? '').split(',').filter(Boolean).map(Number).includes(nth);
  const config = readFileSync('parity.yaml', 'utf8');
  const side = (name) => {
    const block = new RegExp(`  ${name}:\\n((?:    .*\\n)+)`).exec(config)?.[1] ?? '';
    const variable = /\$\{([A-Z_]+)\}/.exec(block)?.[1];
    return { name, url: /url: (\S+)/.exec(block)[1], token: variable ? process.env[variable] : null };
  };
  const sides = [side('baseline'), side('candidate')];
  if (valueOf('--candidate')) sides[1].url = valueOf('--candidate');
  const rules = readRules();
  const applied = Object.fromEntries(rules.map((rule) => [rule.id, 0]));
  const operations = Object.keys(JSON.parse(readFileSync('openapi.json', 'utf8')).paths).map((route) => `GET ${route}`);
  let requests = 0;
  const get = async (from, route) => {
    requests += 1;
    const res = await fetch(`${from.url}${route}`, { headers: from.token ? { authorization: `Bearer ${from.token}` } : {} });
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch {}
    return { request: { method: 'GET', url: `${from.url}${route}` }, response: { status: res.status, body } };
  };
  const report = { schema: 'parity.report/v1', summary: null, identity: { mappings: [], mappings_total: 0 }, rules: [], suggestions: [], scenarios: [] };
  // The credentials, first: an environment that refuses them stops the run.
  const rejected = [];
  for (const from of sides) if ((await get(from, operations.find((o) => !o.includes('{') && !o.endsWith('/status')).slice(4))).response.status === 401) rejected.push(from.name);
  if (numbered('STAND_IN_STOPS_AT') && rejected.length === 0) rejected.push('candidate');
  const scenarios = [];
  for (const operation of operations) {
    const id = `openapi:${operation}#valid`;
    if (rejected.length > 0) { scenarios.push({ id, name: id, outcome: 'skipped', source: { kind: 'openapi', operation }, steps: [] }); continue; }
    // An item is read by the identifier its own environment lists first.
    const answers = [];
    for (const from of sides) {
      let route = operation.slice(4);
      if (route.includes('{')) route = route.replace(/\{[^}]+\}/, (await get(from, route.split('/{')[0])).response.body?.items?.[0]?.id ?? 'none');
      answers.push(await get(from, route));
    }
    const [a, b] = answers;
    const differences = [];
    const normalized = { approved: {} };
    if (a.response.status !== b.response.status) differences.push({ kind: 'status_changed', location: 'status', path: '' });
    const [left, right] = [scalars(a.response.body), scalars(b.response.body)];
    for (const location of new Set([...left.keys(), ...right.keys()])) {
      if (JSON.stringify(left.get(location)) === JSON.stringify(right.get(location)) && left.has(location) === right.has(location)) continue;
      const rule = rules.find((r) => r.operation === operation && r.path === general(location));
      const sameType = left.has(location) && right.has(location) && typeof left.get(location) === typeof right.get(location) && left.get(location) !== null && right.get(location) !== null;
      if (rule && sameType) { applied[rule.id] += 1; normalized.approved[rule.id] = (normalized.approved[rule.id] ?? 0) + 1; continue; }
      const difference = { kind: 'value_changed', location: 'body', path: location };
      if (!rule && sameType && typeof left.get(location) === 'string' && a.response.status === 200) {
        const proposed = { id: `r-${createHash('sha256').update(`${operation} ${general(location)}`).digest('hex').slice(0, 8)}`, kind: 'volatile', operation, path: general(location) };
        difference.proposal = proposed.id;
        const known = report.suggestions.find((s) => s.rule.id === proposed.id);
        if (known) known.scenarios.push(id);
        else report.suggestions.push({ rule: proposed, scenarios: [id] });
      }
      differences.push(difference);
    }
    const success = a.response.status >= 200 && a.response.status < 300;
    // Does the baseline agree with itself where the two differ?
    let varies = false;
    if (differences.length > 0) {
      const again = scalars((await get(sides[0], new URL(a.request.url).pathname)).response.body);
      varies = differences.some((d) => d.location === 'body' && JSON.stringify(again.get(d.path)) !== JSON.stringify(left.get(d.path)));
    }
    if (varies) {
      scenarios.push({ id, name: `${operation} · valid request`, outcome: 'inconclusive', reason_code: 'nondeterministic', source: { kind: 'openapi', operation }, steps: [{ compared: true, baseline: a, candidate: b, differences, normalized }] });
      continue;
    }
    scenarios.push({ id, name: `${operation} · valid request`, outcome: differences.length > 0 ? 'changed' : 'unchanged', matched: differences.length > 0 ? undefined : success ? 'success' : 'expected_error', equivalence: Object.keys(normalized.approved).length > 0 ? 'approved' : 'observed', source: { kind: 'openapi', operation }, steps: [{ compared: true, baseline: a, candidate: b, differences, normalized }] });
  }
  const of = (outcome) => scenarios.filter((s) => s.outcome === outcome).length;
  report.scenarios = scenarios;
  report.rules = rules.map((rule) => ({ ...rule, applied: applied[rule.id] }));
  report.identity.mappings = [{ baseline: 'a', candidate: 'b', evidence: 'natural_key' }, ...(rules.length > 0 ? [{ baseline: 'c', candidate: 'x', evidence: 'position' }] : [])];
  report.identity.mappings_total = report.identity.mappings.length;
  report.summary = { total: scenarios.length, unchanged: of('unchanged'), changed: of('changed'), errors: 0, inconclusive: of('inconclusive'), skipped: of('skipped'), requests, matched: { success: scenarios.filter((s) => s.matched === 'success').length, expected_error: scenarios.filter((s) => s.matched === 'expected_error').length, unsettled_error: 0, unexpected_error: 0 }, equivalence: { observed: scenarios.filter((s) => s.outcome === 'unchanged' && s.equivalence === 'observed').length, verified: 0, approved: scenarios.filter((s) => s.outcome === 'unchanged' && s.equivalence === 'approved').length } };
  if (rejected.length > 0) report.preflight = { rejected, message: `${rejected.join(' and ')} rejected the credentials. No scenario was run.` };
  if (numbered('STAND_IN_PANICS_AT')) {
    console.error("thread 'main' panicked at stand-in-engine.mjs: a crash after the requests, for the test of the rig");
    process.exit(101);
  }
  mkdirSync('.parity', { recursive: true });
  writeFileSync('.parity/report.json', JSON.stringify(report));
  process.exitCode = report.summary.changed > 0 || rejected.length > 0 ? 1 : 0;
} else if (argv[0] === 'rules' && argv[1] === 'accept') {
  const suggestions = JSON.parse(readFileSync('.parity/report.json', 'utf8')).suggestions;
  let text = existsSync(RULES) ? readFileSync(RULES, 'utf8') : 'version: 1\nrules:\n';
  for (const id of argv.slice(2)) {
    const rule = suggestions.find((s) => s.rule.id === id)?.rule;
    if (!rule) { console.error(`no proposed rule ${id}`); process.exit(2); }
    text += `- id: ${rule.id}\n  kind: ${rule.kind}\n  operation: ${rule.operation}\n  path: ${rule.path}\n`;
  }
  writeFileSync(RULES, text);
} else if (argv[0] === 'report') {
  console.log(`stand-in report, format ${valueOf('--format')}: ${JSON.parse(readFileSync('.parity/report.json', 'utf8')).summary.total} scenarios`);
  if (process.env.STAND_IN_LEAKS && valueOf('--format') === 'junit') {
    const variable = /candidate:\n(?:    .*\n)*?    auth: .*\$\{([A-Z_]+)\}/.exec(readFileSync('parity.yaml', 'utf8'))?.[1];
    console.log(`<property name="authorization" value="Bearer ${process.env[variable]}"/>`);
  }
} else {
  console.error(`the stand-in does not understand: ${argv.join(' ')}`);
  process.exit(2);
}
