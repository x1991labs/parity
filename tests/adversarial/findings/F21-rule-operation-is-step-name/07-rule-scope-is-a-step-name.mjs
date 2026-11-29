#!/usr/bin/env node
// E2 (ii): for a workflow step, the "operation" a rule is keyed to is the step's display name, not
// its method and address.
//   proposal:    crates/parity-engine/src/runner.rs:656-659 (operation_of: `step.name` unless the
//                step is a generated scenario's own request)
//   application: crates/parity-engine/src/runner.rs:1055-1060, :1080 (rule_operation, same choice)
// So `parity rules show` gives a scope with no method and no address ("in the answer to `Create`"),
// and a rule accepted on the evidence of one operation is applied to every other step that happens
// to carry the same name. Here: accepted for POST /invoices (clocks 1 s apart), then applied to
// POST /refunds, where the candidate now stamps the refund 45 s late. Reported: unchanged.
// (The converse also follows: the same operation under two step names needs two rules.)
// Owner, round 2 item 1: "Every proposed rule must identify: the exact operation and response path."
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-07');
rmSync(DIR0, { recursive: true, force: true });
mkdirSync(join(DIR0, 'flows'), { recursive: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const dir = realpathSync(DIR0);
const parity = (args) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const answered = {}; // what each server last answered, by side and address
const late = { invoices: 1, refunds: 0 }; // seconds the candidate stamps each resource after the baseline
const api = (candidate) => new Promise((resolve) => {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const at = (seconds) => new Date(T0 + (candidate ? seconds * 1000 : 0)).toISOString();
      const body = req.method === 'POST' && req.url === '/invoices' ? { number: 'INV-1', created_at: at(late.invoices) }
        : req.method === 'POST' && req.url === '/refunds' ? { number: 'REF-1', amount: 5, created_at: at(late.refunds) } : null;
      if (body) answered[`${candidate ? 'candidate' : 'baseline'} ${req.url}`] = body.created_at;
      res.writeHead(body ? 201 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? { error: 'no such route' }));
    });
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(false), await api(true)];
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - workflows: ./flows/\n`);
const flow = (name, path) => `name: ${name}\nsteps:\n  - id: create\n    name: Create\n    request:\n      method: POST\n      path: ${path}\n      body: {amount: 5}\n`;
writeFileSync(join(dir, 'flows/invoice.yaml'), flow('Invoice', '/invoices'));
writeFileSync(join(dir, 'flows/refund.yaml'), flow('Refund', '/refunds'));
const report = () => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const rows = (r) => r.scenarios.map((s) => `${s.name}: ${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}${s.equivalence ? ' (' + s.equivalence + ')' : ''}`);

await parity(['compare']);
const r1 = report();
console.log('run 1 (invoices stamped 1 s apart, refunds identical):', JSON.stringify(rows(r1)));
const rule = r1.suggestions[0]?.rule;
if (!rule) { console.log('no proposal'); a.server.close(); b.server.close(); process.exit(1); }
console.log(`  proposed: ${JSON.stringify({ id: rule.id, kind: rule.kind, operation: rule.operation, path: rule.path })}; scenarios named as evidence: ${JSON.stringify(r1.suggestions[0].scenarios)}`);
const shown = await parity(['rules', 'show', rule.id]);
console.log('  $ parity rules show ' + rule.id);
console.log('  ' + (shown.all.split('\n').find((l) => l.includes('scope')) ?? '').trim());
await parity(['rules', 'accept', rule.id]);

late.refunds = 45; // a regression: the candidate now records refunds 45 seconds late
await parity(['compare']);
const r2 = report();
console.log('\nrun 2 (refunds now stamped 45 s late by the candidate):', JSON.stringify(rows(r2)));
const refund = r2.scenarios.find((s) => s.name === 'Refund');
const step = refund.steps[0];
console.log(`  Refund step: ${step.baseline.request.method} ${new URL(step.baseline.request.url).pathname}  baseline answered created_at ${answered['baseline /refunds']}, candidate ${answered['candidate /refunds']}`);
console.log(`  settled by: ${JSON.stringify(step.normalized?.approved)}; differences reported: ${step.differences.length}`);
a.server.close(); b.server.close();

const ok = rule.operation === 'Create' && !/POST|\/invoices/.test(shown.all.split('\n').find((l) => l.includes('scope')) ?? '')
  && JSON.stringify(r1.suggestions[0].scenarios) === '["workflow:invoice"]'
  && refund.outcome === 'unchanged' && refund.equivalence === 'approved' && step.normalized?.approved?.[rule.id] === 1;
console.log(`\na rule shown and accepted for one operation concealed a 45-second shift on another: ${ok}`);
process.exit(ok ? 0 : 1);
