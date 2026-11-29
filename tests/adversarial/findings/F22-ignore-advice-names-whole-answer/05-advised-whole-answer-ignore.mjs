// Review probe, lens "concealment through rules and proposals". Self-contained: starts its own servers on
// 127.0.0.1 (ephemeral ports), writes a scratch project in a directory of its own, runs the
// parity binary built from HEAD, prints the decisive facts, exits 0 if the defect reproduced and 1 if not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const BASE = scratchRoot;
const servers = [];
/** answer(pathname, req) -> JSON value | { __raw: { status, type, body } } | undefined (404) */
function serve(answer) {
  const server = createServer((req, res) => {
    const out = answer(req.url.split('?')[0], req);
    if (out && out.__raw) {
      res.writeHead(out.__raw.status ?? 200, { 'content-type': out.__raw.type ?? 'text/plain' });
      return res.end(out.__raw.body);
    }
    res.writeHead(out === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out === undefined ? { error: 'not found' } : out));
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}
function parity(args, cwd) {
  // CI is not passed on: rules cannot be accepted on a CI runner.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' };
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => resolve({ status, out }));
  });
}
function project(name, baselineUrl, candidateUrl, { requests, sources, extra = '', rules } = {}) {
  const dir = path.join(BASE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (requests) writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${requests.map((r, i) => `  - { name: r${i}, path: "${r}" }`).join('\n')}\n`);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${baselineUrl}" }\n  candidate: { url: "${candidateUrl}" }\nsources:\n${sources ?? '  - requests: ./calls.yaml'}\n${extra}`);
  if (rules) writeFileSync(path.join(dir, 'parity.rules.yaml'), rules);
  return dir;
}
const reportOf = (dir) => JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8'));
async function compare(dir) {
  const run = await parity(['compare', '--quiet'], dir);
  let report = null;
  try { report = reportOf(dir); } catch {}
  return { exit: run.status, out: run.out, report };
}
const verdict = (s) => `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? ` (equivalence: ${s.equivalence})` : ''}`;
const differences = (s) => s.steps.flatMap((st) => st.differences.map((d) => `${d.kind} ${d.path}${d.unsettled ? ` [unsettled: ${d.unsettled}]` : ''}${d.nondeterministic ? ' [varies]' : ''}`));
const proposals = (report) => (report.suggestions ?? []).map((s) => `${s.rule.id} ${s.rule.kind} at \`${s.rule.operation}\` ${s.rule.path ?? ''}${s.rule.key?.length ? ` key ${s.rule.key.join('+')}` : ''}`);
async function acceptAll(dir) {
  const ids = [];
  for (let pass = 0; pass < 5; pass++) {
    const { report } = await compare(dir);
    const fresh = (report?.suggestions ?? []).map((s) => s.rule.id).filter((id) => !ids.includes(id));
    if (fresh.length === 0) break;
    const out = await parity(['rules', 'accept', ...fresh], dir);
    if (out.status !== 0) throw new Error(`rules accept failed: ${out.out}`);
    ids.push(...fresh);
  }
  return ids;
}
const clone = (v) => JSON.parse(JSON.stringify(v));
let reproduced = true;
const check = (label, ok) => { console.log(`${ok ? 'REPRODUCED' : 'not reproduced'}: ${label}`); if (!ok) reproduced = false; };
function finish() {
  for (const s of servers) { s.close(); s.closeAllConnections?.(); }
  console.log(reproduced ? '\nRESULT: defect reproduced (exit 0)' : '\nRESULT: defect NOT reproduced (exit 1)');
  setTimeout(() => process.exit(reproduced ? 0 : 1), 50);
}
// ───────────────────────────────────────────────────────────────────────────────────────────────
// 05: for a page that varies as a whole the engine says "Add ignore rules for: $". Following that advice
// (`comparison.ignore: ["$"]`, accepted by the loader without a word) does nothing for the page and stops every
// JSON answer of the project from being compared: any candidate answer, `{}` included, is "unchanged", counted
// as OBSERVED equivalence.
let k = 0;
const page = () => ({ __raw: { status: 200, type: 'text/html', body: `<html><meta name="csrf" content="${Math.random().toString(16).slice(2)}${++k}"><body>Error</body></html>` } });
const product = { name: 'Widget', price: 10, owner: { id: 7 } };
let candidateProduct = product;
const b = await serve((p) => (p === '/page' ? page() : p === '/product' ? product : undefined));
const c = await serve((p) => (p === '/page' ? page() : p === '/product' ? candidateProduct : undefined));
const plain = project('work-05/default', b.url, c.url, { requests: ['/page', '/product'] });
const first = await compare(plain);
const pageScenario = first.report.scenarios[0];
console.log(`default: page ${verdict(pageScenario)}; product ${verdict(first.report.scenarios[1])}; proposals: ${proposals(first.report).join('; ') || 'none'}`);
console.log(`  what the engine tells the user about the page: ${pageScenario.reason}`);
check('the engine advises a whole-answer ignore ("Add ignore rules for: $")', /Add ignore rules for: \$\./.test(pageScenario.reason ?? ''));

const advised = project('work-05/advised', b.url, c.url, { requests: ['/page', '/product'], extra: 'comparison:\n  ignore: ["$"]\n' });
const validate = await parity(['validate'], advised);
console.log(`\nwith comparison.ignore: ["$"]: parity validate exit ${validate.status} (${validate.out.trim().split('\n').pop().trim()})`);
const outcomes = [];
for (const [label, body] of [['identical', product], ['price 10 -> 9999', { ...product, price: 9999 }], ['the answer is {}', {}], ['the answer is a list', []], ['the answer is "gone"', 'gone']]) {
  candidateProduct = body;
  const run = await compare(advised);
  const [pg, pr] = run.report.scenarios;
  console.log(`  candidate /product ${label}: exit ${run.exit}; product ${verdict(pr)}${pr.matched ? `, matched: ${pr.matched}` : ''}; page still ${verdict(pg)}; summary.equivalence ${JSON.stringify(run.report.summary.equivalence)}; warnings ${JSON.stringify((run.report.policy?.warnings ?? []).filter((w) => /ignore/i.test(w)))}`);
  outcomes.push({ label, product: pr, page: pg });
}
check('the advice does not settle the page it was given for (still inconclusive)', outcomes.every((o) => o.page.outcome === 'inconclusive'));
check('with the advised ignore, a changed price, `{}`, a list and a string in place of the object are all "unchanged"', outcomes.every((o) => o.product.outcome === 'unchanged'));
check('and they are classed as observed equivalence ("the two answers are the same, value for value")', outcomes.every((o) => o.product.equivalence === 'observed'));
finish();
