// Measures what scenario discovery is worth, on three independent sample APIs:
//
//     cargo build --release -p parity-cli
//     node scripts/measure-discovery.mjs [--json out.json]
//
//   shop        described by an OpenAPI 3 file in the repository; bearer token; stateful
//   inventory   described by a Swagger 2 document it serves itself; HTTP Basic; numeric ids
//   notes       no description at all; API-key header; known only from a recording
//
// For each, the script does what a new user would do — the commands are in ONBOARDING
// below, and nothing is edited by hand except the credentials — and then reports, from
// real runs of the binary against real servers:
//
//   time to first result   wall-clock time of those commands, including the first comparison
//   operations reached     routes that at least one scenario exercised with a successful response
//   matched                how the unchanged scenarios break down on two identical versions
//   false positives        scenarios reported as changed although the code is identical, and
//                          although only identifiers differ
//   regressions found      seeded regressions that produce at least one changed scenario
//
// These are measurements of three small samples written for this purpose. They say how the
// tool behaves on APIs of these shapes; they are not a coverage guarantee for any other API,
// and "operations reached" is not business-workflow coverage.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop, CHANGES as SHOP_CHANGES } from '../examples/shop-api/server.mjs';
import { createNotes, recordSession, CHANGES as NOTES_CHANGES, ROUTES as NOTES_ROUTES } from '../tests/fixtures/apis/notes.mjs';
import { createInventory, CHANGES as INVENTORY_CHANGES, ROUTES as INVENTORY_ROUTES } from '../tests/fixtures/apis/inventory.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/release/parity');
const REPEATS = Number(process.env.PARITY_MEASURE_REPEATS || 10);
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

function parity(args, cwd, env = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out, ms: performance.now() - started }));
  });
}

/** Adds one line of credentials under each environment. This is the only manual edit. */
function addAuth(dir, line) {
  const file = path.join(dir, 'parity.yaml');
  const text = readFileSync(file, 'utf8').replace(/^(    url: .*)$/gm, `$1\n    ${line}`);
  writeFileSync(file, text);
  return 2; // lines written by hand: one per environment
}

const shopRoutes = () => {
  const text = readFileSync(path.join(ROOT, 'examples/shop-api/openapi.yaml'), 'utf8');
  const routes = [];
  let current = null;
  for (const line of text.split('\n')) {
    const pathMatch = /^  (\/\S*):/.exec(line);
    if (pathMatch) current = pathMatch[1];
    const method = /^    (get|post|put|patch|delete):/.exec(line);
    if (method && current) routes.push(`${method[1].toUpperCase()} ${current}`);
  }
  return routes;
};

/** One entry per sample API: how it starts, and exactly what a new user does to get a first result. */
const APIS = [
  {
    name: 'shop',
    shape: 'OpenAPI 3 file, bearer token, stateful',
    env: {},
    routes: shopRoutes(),
    regressions: Object.keys(SHOP_CHANGES).filter((flag) => !['product_currency', 'random_ids'].includes(flag)),
    noise: 'random_ids',
    start: (flags) => listen(createShop({ variant: 'baseline', flags }).server),
    variants: {
      'before phase 2 (chaining off)': async (dir, urls) => {
        cpSync(path.join(ROOT, 'examples/shop-api/openapi.yaml'), path.join(dir, 'openapi.yaml'));
        const init = await parity(['init', '--baseline', urls.baseline, '--candidate', urls.candidate], dir);
        const file = path.join(dir, 'parity.yaml');
        writeFileSync(file, readFileSync(file, 'utf8').replace(/^generation:\n/m, 'generation:\n  chain: false\n'));
        return { commands: ['parity init', 'parity compare'], manualLines: 1, ms: init.ms };
      },
      'parity init': async (dir, urls) => {
        cpSync(path.join(ROOT, 'examples/shop-api/openapi.yaml'), path.join(dir, 'openapi.yaml'));
        const init = await parity(['init', '--baseline', urls.baseline, '--candidate', urls.candidate], dir);
        return { commands: ['parity init', 'parity compare'], manualLines: 0, ms: init.ms };
      },
      // The offline rule-based provider, with every proposal accepted exactly as written. A
      // real reviewer would read them first; this measures what the proposals reach, not review.
      'parity init + proposals from built-in rules, accepted unedited': async (dir, urls) => {
        cpSync(path.join(ROOT, 'examples/shop-api/openapi.yaml'), path.join(dir, 'openapi.yaml'));
        const init = await parity(['init', '--baseline', urls.baseline, '--candidate', urls.candidate], dir);
        const proposed = await parity(['propose'], dir);
        const from = path.join(dir, '.parity/proposed');
        mkdirSync(path.join(dir, 'tests/parity'), { recursive: true });
        for (const name of readdirSync(from)) cpSync(path.join(from, name), path.join(dir, 'tests/parity', name));
        const file = path.join(dir, 'parity.yaml');
        const text = readFileSync(file, 'utf8');
        if (!/workflows:/.test(text.replace(/^\s*#.*$/gm, ''))) writeFileSync(file, text.replace(/^sources:\n/m, 'sources:\n  - workflows: ./tests/parity/\n'));
        return { commands: ['parity init', 'parity propose', 'mv .parity/proposed/*.yaml tests/parity/', 'parity compare'], manualLines: 1, ms: init.ms + proposed.ms, note: proposed.out };
      },
    },
  },
  {
    name: 'inventory',
    shape: 'Swagger 2 served by the API, HTTP Basic, numeric ids',
    env: { STOCK_PASSWORD: 'stock-demo-password' },
    routes: INVENTORY_ROUTES,
    regressions: Object.keys(INVENTORY_CHANGES),
    noise: 'id_offset',
    start: (flags) => listen(createInventory({ flags }).server),
    variants: {
      'parity init (description discovered)': async (dir, urls) => {
        const init = await parity(['init', '--baseline', urls.baseline, '--candidate', urls.candidate], dir);
        const manualLines = addAuth(dir, 'auth: { basic: { username: stock, password: "${STOCK_PASSWORD}" } }');
        return { commands: ['parity init', 'parity compare'], manualLines, ms: init.ms, note: init.out };
      },
      'parity init + proposals from built-in rules, accepted unedited': async (dir, urls) => {
        const init = await parity(['init', '--baseline', urls.baseline, '--candidate', urls.candidate], dir);
        const manualLines = addAuth(dir, 'auth: { basic: { username: stock, password: "${STOCK_PASSWORD}" } }');
        const proposed = await parity(['propose'], dir, { STOCK_PASSWORD: 'stock-demo-password' });
        const from = path.join(dir, '.parity/proposed');
        mkdirSync(path.join(dir, 'tests/parity'), { recursive: true });
        for (const name of existsSync(from) ? readdirSync(from) : []) cpSync(path.join(from, name), path.join(dir, 'tests/parity', name));
        const file = path.join(dir, 'parity.yaml');
        const text = readFileSync(file, 'utf8');
        if (!/workflows:/.test(text.replace(/^\s*#.*$/gm, ''))) writeFileSync(file, text.replace(/^sources:\n/m, 'sources:\n  - workflows: ./tests/parity/\n'));
        return { commands: ['parity init', 'parity propose', 'mv .parity/proposed/*.yaml tests/parity/', 'parity compare'], manualLines: manualLines + 1, ms: init.ms + proposed.ms, note: proposed.out };
      },
    },
  },
  {
    name: 'notes',
    shape: 'no description, API-key header, stateful',
    env: { NOTES_KEY: 'notes-demo-key' },
    routes: NOTES_ROUTES.filter((route) => !route.includes('/admin/')),
    regressions: Object.keys(NOTES_CHANGES),
    noise: 'random_ids',
    start: (flags) => listen(createNotes({ flags }).server),
    variants: {
      'parity import session.har': async (dir, urls) => {
        // The recording is made against a separate copy, as a developer would record their own environment.
        const recorded = await listen(createNotes({}).server);
        writeFileSync(path.join(dir, 'session.har'), await recordSession(recorded.url));
        await recorded.close();
        const init = await parity(['init', '--baseline', urls.baseline, '--candidate', urls.candidate], dir);
        const imported = await parity(['import', 'session.har'], dir);
        const manualLines = addAuth(dir, 'auth: { header: { name: X-API-Key, value: "${NOTES_KEY}" } }');
        return { commands: ['parity init', 'parity import session.har', 'parity compare'], manualLines, ms: init.ms + imported.ms, note: imported.out };
      },
    },
  },
];

const routePattern = (route) => {
  const [method, template] = route.split(' ');
  return { route, method, pattern: new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`) };
};

/** Routes that some scenario matched on, with a successful response from both versions. */
function reached(report, routes) {
  const patterns = routes.map(routePattern);
  const hit = new Set();
  for (const scenario of report.scenarios) {
    if (scenario.outcome !== 'unchanged' || scenario.matched !== 'success') continue;
    for (const step of scenario.steps) {
      const request = step.baseline?.request;
      const status = step.baseline?.response?.status;
      if (!request || !step.compared || step.phase !== 'step' || !(status < 400)) continue;
      const pathname = new URL(request.url).pathname;
      const match = patterns.find((p) => p.method === request.method && p.pattern.test(pathname));
      if (match) hit.add(match.route);
    }
  }
  return hit;
}

async function compare(api, dir, flags) {
  const [baseline, candidate] = await Promise.all([api.start([]), api.start(flags)]);
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--quiet'], dir, api.env);
  await Promise.all([baseline.close(), candidate.close()]);
  try {
    return { report: JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8')), ms: run.ms, code: run.code };
  } catch {
    return { report: null, ms: run.ms, code: run.code, out: run.out };
  }
}

const rows = [];
for (const api of APIS) {
  for (const [variant, onboard] of Object.entries(api.variants)) {
    const dir = mkdtempSync(path.join(tmpdir(), `parity-measure-${api.name}-`));
    // Onboarding happens against running servers, as it would for a user.
    const [baseline, candidate] = await Promise.all([api.start([]), api.start([])]);
    const onboarding = await onboard(dir, { baseline: baseline.url, candidate: candidate.url });
    await Promise.all([baseline.close(), candidate.close()]);

    let attempted = 0;
    let completed = 0;
    const run = async (flags) => {
      attempted += 1;
      const result = await compare(api, dir, flags);
      if (result.report) completed += 1;
      else console.error(`${api.name}: no report (exit ${result.code})\n${result.out}`);
      return result;
    };
    const same = await run([]);
    if (!same.report) continue;
    const hit = reached(same.report, api.routes);
    // One clean run proves little: a race between scenarios only shows up sometimes. The
    // identical pair is compared repeatedly and every run that reports a change is counted.
    let flaky = same.report.summary.changed > 0 ? 1 : 0;
    for (let i = 1; i < REPEATS; i += 1) {
      const again = await run([]);
      if (!again.report || again.report.summary.changed > 0) {
        flaky += 1;
        for (const scenario of again.report?.scenarios ?? []) {
          if (scenario.outcome !== 'changed') continue;
          const lines = scenario.steps.flatMap((step) => step.differences.map((d) => `    ${step.name}: ${d.message}`));
          console.error(`${api.name} · ${variant}: identical versions reported a change in "${scenario.name}"\n${lines.join('\n')}\n    ${scenario.reason ?? ''}`);
        }
      }
    }
    const noise = await run([api.noise]);
    const found = [];
    for (const flag of api.regressions) {
      const result = await run([flag]);
      if (result.report?.summary.changed > 0) found.push(flag);
    }
    const s = same.report.summary;
    rows.push({
      api: api.name,
      shape: api.shape,
      variant,
      commands: onboarding.commands,
      manual_lines: onboarding.manualLines,
      seconds_to_first_result: Number(((onboarding.ms + same.ms) / 1000).toFixed(2)),
      scenarios: s.total,
      requests: s.requests,
      operations: api.routes.length,
      operations_reached: hit.size,
      operations_not_reached: api.routes.filter((route) => !hit.has(route)),
      matched: s.matched,
      inconclusive: s.inconclusive,
      false_positives_identical: s.changed,
      identical_runs_reporting_a_change: `${flaky} of ${REPEATS}`,
      false_positives_ids_only: noise.report?.summary.changed ?? null,
      regressions: api.regressions.length,
      regressions_found: found.length,
      regressions_missed: api.regressions.filter((flag) => !found.includes(flag)),
      runs_completed: `${completed} of ${attempted}`,
    });
  }
}

console.log('| API | Scenarios from | Commands · lines by hand | First result | Scenarios | Operations reached | Matched: success / expected error / edge-case error / not exercised | False positives: identical / ids only | Identical runs reporting a change | Regressions found |');
console.log('|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
for (const row of rows) {
  console.log(
    `| ${row.api} (${row.shape}) | ${row.variant} | ${row.commands.length} · ${row.manual_lines} | ${row.seconds_to_first_result} s | ${row.scenarios} | ${row.operations_reached} of ${row.operations} | ${row.matched.success} / ${row.matched.expected_error} / ${row.matched.unsettled_error ?? 0} / ${row.matched.unexpected_error} | ${row.false_positives_identical} / ${row.false_positives_ids_only} | ${row.identical_runs_reporting_a_change} | ${row.regressions_found} of ${row.regressions} |`,
  );
}
for (const row of rows) {
  if (row.regressions_missed.length) console.log(`\n${row.api} · ${row.variant} missed: ${row.regressions_missed.join(', ')}`);
  if (row.operations_not_reached.length) console.log(`${row.api} · ${row.variant} did not reach: ${row.operations_not_reached.join(', ')}`);
}
if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify({ measured_at: new Date().toISOString(), binary: BIN, rows }, null, 2)}\n`);
