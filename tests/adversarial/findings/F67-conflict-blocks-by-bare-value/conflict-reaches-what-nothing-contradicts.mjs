// F67 alone: when two pieces of evidence disagree about one identifier, the conflict is
// detected and reported and that resource is paired with neither, which is right. But the block
// is by bare value and by side, so it reaches what nothing contradicts.
//
// Written for this record from parts a and b of the review's 13-conflict-collateral.mjs, whose
// exit code also needs F68 (a declared key member that is absent on one side) and stops when
// F68 is fixed.
//
// A per-environment variable says the baseline's thing 1 is the candidate's 6; the declared key
// (`name`) says it is 5. Truth: thing 1 is 5 and thing 2 is 6. `/pages/1` is the same page in
// both environments and has nothing to do with things.
//   control: the conflict is reported, and thing 1 is not judged (`identity_unresolved`).
//   Parts: (a) thing 2, which the key pairs with 6 and nothing contradicts, is reported as a
//              change (it is sent as written, and the candidate's 404 is taken at its word);
//          (b) the unrelated `/pages/1` is not judged, because its address has the segment `1`.
// Exit 0 while either holds and the control does; exit 1 when neither does; exit 3 when the
// control does not hold: without a reported conflict nothing here is about this finding.
import { serve, project, environments, compare, verdict, sent, controls, parts, finish } from '../../lib/isolated.mjs';

const api = (rows) => (r) => {
  if (r.path === '/things') return rows;
  const one = /^\/things\/(\d+)$/.exec(r.path);
  if (one) return rows.find((row) => String(row.id) === one[1]);
  if (r.path === '/pages/1') return { title: 'Welcome', body: 'Hello' };
  return undefined;
};
const b = await serve(api([{ id: 1, name: 'One' }, { id: 2, name: 'Two' }]));
const c = await serve(api([{ id: 5, name: 'One' }, { id: 6, name: 'Two' }]));
const dir = project('work', {
  'calls.yaml': 'requests:\n  - { name: thing 1, path: /things/1 }\n  - { name: thing 2, path: /things/2 }\n  - { name: page 1, path: /pages/1 }\n',
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}", variables: { featured: 1 } }
  candidate: { url: "${c.url}", variables: { featured: 6 } }
sources:
  - requests: ./calls.yaml
identity:
  resources:
    - { name: things, request: GET /things, key: [name] }
`,
});
const run = await compare(dir);
const identity = run.report.identity ?? {};
const of = (name) => run.report.scenarios.find((s) => s.name === name);
for (const name of ['thing 1', 'thing 2', 'page 1']) {
  const s = of(name);
  console.log(`${name}: ${verdict(s)}; baseline ${sent(s, 'baseline')}; candidate ${sent(s, 'candidate')}`);
  if (s?.reason) console.log(`    reason: ${s.reason.slice(0, 200)}`);
}
console.log(`conflicts reported: ${JSON.stringify((identity.conflicts ?? []).map((x) => x.explanation))}`);
console.log(`only_in_baseline: ${identity.only_in_baseline} (truth: 0)`);
for (const m of identity.mappings ?? []) console.log(`mapping ${JSON.stringify(m.baseline)} -> ${JSON.stringify(m.candidate)} [${m.evidence}]`);
console.log('');
const control = controls([['the conflict is reported and thing 1 is not judged', (identity.conflicts ?? []).length > 0 && of('thing 1')?.outcome === 'inconclusive' && of('thing 1')?.reason_code === 'identity_unresolved']]);
const any = parts([
  ['(a) thing 2, which nothing contradicts, is reported as a change', of('thing 2')?.outcome === 'changed'],
  ['(b) the unrelated page 1 is not judged: `identity_unresolved`', of('page 1')?.outcome === 'inconclusive' && of('page 1')?.reason_code === 'identity_unresolved'],
]);
finish(control && any, control);
