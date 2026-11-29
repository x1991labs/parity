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
//
// State, in the manner of the product's `state.reset` (crates/parity-engine/src/runner.rs,
// `prepare_state`), as far as the rig depends on it: when `parity.yaml` has a `state:` section
// with `reset:`, its steps are carried out in order BEFORE the credentials are checked and
// before any scenario, each on the baseline and then on the candidate. A step is `- request:
// METHOD /path`, sent with the environment's credentials and failed by an answer of 400 or
// above, or `- command: TEXT`, run through `sh -c` from the project's directory with
// PARITY_ENVIRONMENT (`baseline` or `candidate`) and PARITY_URL exported and no input, and
// failed by any exit status but 0. The report then says `state.status: prepared`. A step
// that fails stops the run with status 2: nothing more is sent, the credentials are not
// checked, every scenario is `skipped` (`state_preparation_failed`) and the report says
// `state.status: failed` and which step failed on which environment. An operation the
// description gives a `post` is one more scenario, made after the reads, that changes
// something (`mutating: true`); and an item whose list is empty on either side is
// `inconclusive` (`prerequisite_missing`). So a description with a list, an item and a create
// gives a scenario whose outcome depends on what earlier runs left behind.
//
// `compare --filter PATTERN` keeps the scenarios whose name or id holds PATTERN (`*` for
// anything), as the product's does; when none is kept the state is prepared all the same and
// nothing is compared. `--output FILE` writes the report there instead of `.parity/report.json`.
// As on the engine's branches that hold the pending fixes (crates/parity-cli/src/main.rs,
// `holds_a_run`), a comparison that selected nothing does not write over the report of a run
// that compared something, unless it is told where to write.
//
// More modes, for the tests of what must not read as a pass: STAND_IN_PANICS_AGAINST_A_STAND_IN
// stops with status 101 and no report whenever `--candidate` names another candidate;
// STAND_IN_FABRICATES reports `GET /status` as unchanged on success in such a run whatever
// was answered; STAND_IN_LEAKS_ON_TERMINAL prints the baseline's credential while comparing;
// STAND_IN_FLICKERS=/route reports the scenario of that route as changed in every second
// comparison (it needs STAND_IN_COUNTER); STAND_IN_PANICS_WITHOUT_STATE stops with status 101
// and no report when `parity.yaml` has no `state:` section; STAND_IN_SKIPS_RESET_AT=2 leaves
// the reset out in its second comparison, and its report then says `state.status: not_verified`.
//
// With STAND_IN_LOG naming a file, every comparison adds a line to it: its arguments, what its
// report says of the state, and the outcome of every scenario as the rig reads it (outcome and
// reason code). A test compares what the rig made of a block with what was reported, run by run.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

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
/**
 * `fetch`, made again when the machine has no local port to give at that moment
 * (EADDRNOTAVAIL: a machine that runs many tests at once runs out of them for seconds at a
 * time). Nothing was sent, so nothing is sent twice; any other failure is the stand-in's own
 * and ends it, as before.
 */
const reach = async (url, init) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (error?.cause?.code !== 'EADDRNOTAVAIL' || attempt >= 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
};

if (argv[0] === '--version') {
  console.log('parity-stand-in 0.0.0 (not Parity: a stand-in for testing the rig)');
} else if (argv[0] === 'init') {
  const [baseline, candidate] = [valueOf('--baseline'), valueOf('--candidate')];
  writeFileSync('parity.yaml', `version: 1\n\nenvironments:\n  baseline:\n    url: ${baseline}\n  candidate:\n    url: ${candidate}\n\nsources:\n  - workflows: ./tests/parity/\n\ngeneration:\n  seed: 42\n`);
  const description = await reach(`${baseline}/openapi.json`).then((res) => (res.ok ? res.json() : null)).catch(() => null);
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
  if (process.env.STAND_IN_PANICS_AGAINST_A_STAND_IN && valueOf('--candidate')) {
    console.error("thread 'main' panicked at stand-in-engine.mjs: a crash against a stand-in candidate, for the test of the rig");
    process.exit(101);
  }
  if (process.env.STAND_IN_LEAKS_ON_TERMINAL) console.log(`comparing as Bearer ${sides[0].token}`);
  if (process.env.STAND_IN_PANICS_WITHOUT_STATE && !/^state:/m.test(config)) {
    console.error("thread 'main' panicked at stand-in-engine.mjs: a crash when there is no state section, for the test of the rig");
    process.exit(101);
  }
  const rules = readRules();
  const applied = Object.fromEntries(rules.map((rule) => [rule.id, 0]));
  const described = JSON.parse(readFileSync('openapi.json', 'utf8')).paths;
  const operations = Object.keys(described).map((route) => `GET ${route}`);
  // The operations that create something, after the reads.
  const creations = Object.keys(described).filter((route) => described[route].post).map((route) => `POST ${route}`);
  let requests = 0;
  const send = async (from, method, route, body) => {
    requests += 1;
    const res = await reach(`${from.url}${route}`, { method, headers: { ...(from.token ? { authorization: `Bearer ${from.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let answer = text;
    try { answer = JSON.parse(text); } catch {}
    return { request: { method, url: `${from.url}${route}` }, response: { status: res.status, body: answer } };
  };
  const get = (from, route) => send(from, 'GET', route);
  // `state.reset`, as far as the stand-in understands it: `- request: METHOD /path` and `- command: TEXT` lines.
  const stateSection = /^state:\n((?: .*\n?)*)/m.exec(config)?.[1] ?? null;
  const resets = stateSection === null ? [] : [...stateSection.matchAll(/^ {4}- (?:request: ([A-Z]+) (\S+)|command: (.+))$/gm)].map(([, method, route, command]) => (command ? { command: command.trim() } : { method, route }));
  const report = { schema: 'parity.report/v1', summary: null, identity: { mappings: [], mappings_total: 0 }, rules: [], suggestions: [], scenarios: [] };
  // The starting state, before anything else: each step on the baseline, then on the candidate.
  const resetLeftOut = numbered('STAND_IN_SKIPS_RESET_AT');
  let notPrepared = null;
  if (resets.length > 0 && !resetLeftOut) {
    report.state = { status: 'prepared', steps: [] };
    for (const step of resets) {
      const recorded = { phase: 'reset', name: step.command ?? `${step.method} ${step.route}`, baseline: null, candidate: null, ok: true };
      report.state.steps.push(recorded);
      for (const from of sides) {
        if (step.command) {
          const ran = spawnSync('sh', ['-c', step.command], { cwd: process.cwd(), env: { ...process.env, PARITY_ENVIRONMENT: from.name, PARITY_URL: from.url }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
          const last = String(ran.stderr ?? '').split('\n').map((line) => line.trim()).filter(Boolean).at(-1);
          recorded[from.name] = ran.status === 0 ? 'exit 0' : `exit ${ran.status ?? 'by signal'}${last ? `: ${last.slice(0, 200)}` : ''}`;
          if (ran.status !== 0) notPrepared = `\`${recorded.name}\` failed for the ${from.name} environment: ${recorded[from.name]}`;
        } else {
          const answered = await send(from, step.method, step.route);
          recorded[from.name] = String(answered.response.status);
          if (answered.response.status >= 400) notPrepared = `\`${recorded.name}\` did not succeed on the ${from.name} environment (${answered.response.status})`;
        }
        if (notPrepared) break;
      }
      if (notPrepared) { recorded.ok = false; break; }
    }
    if (notPrepared) Object.assign(report.state, { status: 'failed', message: notPrepared });
  } else if ((stateSection === null || resetLeftOut) && creations.length > 0) {
    report.state = { status: 'not_verified' };
  }
  // Then the credentials: an environment that refuses them stops the run. Not looked at when the state could not be prepared.
  const rejected = [];
  if (!notPrepared) for (const from of sides) if ((await get(from, operations.find((o) => !o.includes('{') && !o.endsWith('/status')).slice(4))).response.status === 401) rejected.push(from.name);
  if (numbered('STAND_IN_STOPS_AT') && rejected.length === 0 && !notPrepared) rejected.push('candidate');
  // `--filter`: only the scenarios whose name or id holds the pattern.
  const pattern = valueOf('--filter');
  const kept = (operation) => {
    if (pattern === null) return true;
    const glob = new RegExp(`^${(pattern.includes('*') ? pattern : `*${pattern}*`).split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return glob.test(`${operation} · valid request`) || glob.test(`openapi:${operation}#valid`);
  };
  const scenarios = [];
  for (const operation of operations.filter(kept)) {
    const id = `openapi:${operation}#valid`;
    if (notPrepared) { scenarios.push({ id, name: id, outcome: 'skipped', reason_code: 'state_preparation_failed', source: { kind: 'openapi', operation }, steps: [] }); continue; }
    if (rejected.length > 0) { scenarios.push({ id, name: id, outcome: 'skipped', source: { kind: 'openapi', operation }, steps: [] }); continue; }
    // An item is read by the identifier its own environment lists first.
    const answers = [];
    let missing = false;
    for (const from of sides) {
      let route = operation.slice(4);
      if (route.includes('{')) {
        const listed = (await get(from, route.split('/{')[0])).response.body?.items;
        // A list with nothing in it: there is no item to read, on this side at least.
        if (Array.isArray(listed) && listed.length === 0) { missing = true; break; }
        route = route.replace(/\{[^}]+\}/, listed?.[0]?.id ?? 'none');
      }
      answers.push(await get(from, route));
    }
    if (missing) { scenarios.push({ id, name: `${operation} · valid request`, outcome: 'inconclusive', reason_code: 'prerequisite_missing', mutating: false, source: { kind: 'openapi', operation }, steps: [] }); continue; }
    const [a, b] = answers;
    const differences = [];
    const normalized = { approved: {} };
    if (a.response.status !== b.response.status) differences.push({ kind: 'status_changed', location: 'status', path: '' });
    const [left, right] = [scalars(a.response.body), scalars(b.response.body)];
    let scalarsDiffer = false;
    for (const location of new Set([...left.keys(), ...right.keys()])) {
      if (JSON.stringify(left.get(location)) === JSON.stringify(right.get(location)) && left.has(location) === right.has(location)) continue;
      scalarsDiffer = true;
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
    // Two answers without a differing scalar can still differ: an empty list against nothing at all.
    if (!scalarsDiffer && JSON.stringify(a.response.body) !== JSON.stringify(b.response.body)) differences.push({ kind: 'value_changed', location: 'body', path: '$' });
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
    // Modes of the tests: a success made up against a stand-in candidate, and a verdict that will not stay.
    const fabricated = Boolean(process.env.STAND_IN_FABRICATES) && Boolean(valueOf('--candidate')) && operation === 'GET /status';
    const flickers = process.env.STAND_IN_FLICKERS === operation.slice(4) && nth % 2 === 0;
    const changed = fabricated ? false : flickers || differences.length > 0;
    scenarios.push({ id, name: `${operation} · valid request`, outcome: changed ? 'changed' : 'unchanged', matched: changed ? undefined : fabricated || success ? 'success' : 'expected_error', equivalence: Object.keys(normalized.approved).length > 0 ? 'approved' : 'observed', source: { kind: 'openapi', operation }, steps: [{ compared: true, baseline: a, candidate: b, differences, normalized }] });
  }
  // What creates something, once per run and on both sides: what the next run will find there.
  for (const operation of creations.filter(kept)) {
    const id = `openapi:${operation}#valid`;
    if (notPrepared) { scenarios.push({ id, name: id, outcome: 'skipped', reason_code: 'state_preparation_failed', mutating: true, source: { kind: 'openapi', operation }, steps: [] }); continue; }
    if (rejected.length > 0) { scenarios.push({ id, name: id, outcome: 'skipped', mutating: true, source: { kind: 'openapi', operation }, steps: [] }); continue; }
    const [a, b] = [await send(sides[0], 'POST', operation.slice(5), { text: 'a note of the stand-in' }), await send(sides[1], 'POST', operation.slice(5), { text: 'a note of the stand-in' })];
    const same = a.response.status === b.response.status && JSON.stringify(a.response.body) === JSON.stringify(b.response.body);
    scenarios.push({ id, name: `${operation} · valid request`, outcome: same ? 'unchanged' : 'changed', matched: same ? (a.response.status < 300 ? 'success' : 'expected_error') : undefined, equivalence: 'observed', mutating: true, source: { kind: 'openapi', operation }, steps: [{ compared: true, baseline: a, candidate: b, differences: same ? [] : [{ kind: 'value_changed', location: 'body', path: '$' }], normalized: { approved: {} } }] });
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
  const holdsARun = () => { try { return JSON.parse(readFileSync('.parity/report.json', 'utf8')).scenarios.length > 0; } catch { return false; } };
  if (valueOf('--output')) writeFileSync(valueOf('--output'), JSON.stringify(report));
  else if (!(scenarios.length === 0 && holdsARun())) writeFileSync('.parity/report.json', JSON.stringify(report));
  if (process.env.STAND_IN_LOG) appendFileSync(process.env.STAND_IN_LOG, `${JSON.stringify({ argv: argv.slice(1), state: report.state?.status ?? null, preflight: Boolean(report.preflight), outcomes: Object.fromEntries(scenarios.map((s) => [s.id, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`])) })}\n`);
  process.exitCode = notPrepared ? 2 : report.summary.changed > 0 || rejected.length > 0 ? 1 : 0;
} else if (argv[0] === 'rules' && argv[1] === 'accept') {
  const suggestions = JSON.parse(readFileSync('.parity/report.json', 'utf8')).suggestions;
  let text = existsSync(RULES) ? readFileSync(RULES, 'utf8') : 'version: 1\nrules:\n';
  for (const id of argv.slice(2)) {
    const rule = suggestions.find((s) => s.rule.id === id)?.rule;
    if (!rule) { console.error(`no proposed rule ${id}`); process.exit(2); }
    text += `- id: ${rule.id}\n  kind: ${rule.kind}\n  operation: ${rule.operation}\n  path: ${rule.path}\n`;
  }
  writeFileSync(RULES, text);
  if (process.env.STAND_IN_LOG) appendFileSync(process.env.STAND_IN_LOG, `${JSON.stringify({ argv })}\n`);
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
