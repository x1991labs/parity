// F04 alone: `parity init` writes two active ignores, `$.requestId` and `$.timestamp`, into the
// configuration. With that file and nothing written by hand, a fault at either location is
// reported as unchanged.
//
// Written for this record. The review's two scripts for this finding also need an answer made
// only of such members to equal `{}` on success, which a change to how ignored content is
// classed (F58) can alter while `init` still writes the two lines. Here the answer has other
// members, and only the fault under the ignore is asserted.
//
//   control: with the two lines taken out of the file `init` wrote, and nothing else changed,
//   every one of the faults is reported (changed or inconclusive).
//   Parts, one per fault (a changed, a dropped and a null `timestamp`; a changed `requestId`):
//   with the file exactly as `init` wrote it, the fault is `unchanged` and the exit code is 0.
// Exit 0 while any fault is concealed and the control holds; exit 1 when none is; exit 3 when
// the control does not hold.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { serve, project, parity, compare, verdict, controls, parts, finish } from '../../lib/isolated.mjs';

const body = { timestamp: '2026-01-28T23:22:26Z', requestId: 'req-000001', status: 'ok', data: { id: 7, name: 'x' } };
const { timestamp, ...withoutTimestamp } = body;
const FAULTS = [
  ['`$.timestamp` changed', { ...body, timestamp: `${timestamp}x` }],
  ['`$.timestamp` dropped', withoutTimestamp],
  ['`$.timestamp` null', { ...body, timestamp: null }],
  ['`$.requestId` changed', { ...body, requestId: `${body.requestId}x` }],
];
let candidate = body;
const b = await serve((r) => (r.path === '/status' ? body : undefined));
const c = await serve((r) => (r.path === '/status' ? candidate : undefined));

const dir = project('as-init-wrote-it');
const init = await parity(['init', '--no-discover', '--baseline', b.url, '--candidate', c.url], dir);
const written = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
const active = written.split('\n').filter((line) => /^\s+- \$\.(requestId|timestamp)\s*$/.test(line)).map((line) => line.trim());
console.log(`parity init: exit ${init.code}; active entries under comparison.ignore: ${active.join(' ') || 'none'}`);
const calls = 'requests:\n  - { name: status, path: /status }\n';
writeFileSync(path.join(dir, 'calls.yaml'), calls);
// The control: the same file without the two entries.
const without = project('without-the-two-lines', { 'calls.yaml': calls, 'parity.yaml': written.replace(/^(\s+ignore:)[^\n]*$/m, '$1 []').replace(/^\s+- \$\.(requestId|timestamp)\s*\n/gm, '') });

const concealed = [];
let reportedWithout = 0;
for (const [label, faulted] of FAULTS) {
  candidate = faulted;
  const asWritten = await compare(dir, { args: ['--requests', './calls.yaml'] });
  const control = await compare(without, { args: ['--requests', './calls.yaml'] });
  const [s, t] = [asWritten.report.scenarios[0], control.report.scenarios[0]];
  if (['changed', 'inconclusive'].includes(t.outcome)) reportedWithout += 1;
  concealed.push([`${label}: unchanged with the file as \`init\` wrote it`, s.outcome === 'unchanged' && asWritten.code === 0]);
  console.log(`${label}: as init wrote it exit ${asWritten.code}, ${verdict(s)}; without the two lines exit ${control.code}, ${verdict(t)}`);
}
console.log('');
const control = controls([
  ['`parity init` wrote a configuration', init.code === 0 && written.includes('comparison:')],
  [`without the two lines each of the ${FAULTS.length} faults is reported`, reportedWithout === FAULTS.length],
]);
finish(parts(concealed) && control, control);
