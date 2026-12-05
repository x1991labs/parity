// F68 alone: the member a resource is declared to be keyed by does not exist on any resource of
// the candidate. Nothing can then be said about which resource is which. The engine concludes
// that every baseline resource has no counterpart, sends the baseline's identifier to the
// candidate, reports the 404 as a change, and reports no problem with the key.
//
// Written for this record from part c of the review's 13-conflict-collateral.mjs, whose exit
// code also needs F67 (what a detected conflict blocks) and stops when F67 is fixed.
//
// `GET /things` is keyed by `name`. The identifiers differ between the environments.
//   control: with `name` on both sides, the item read is sent to the candidate under the
//   candidate's own identifier and is unchanged.
//   Parts, with `name` called `label` on the candidate:
//     (1) the item read is reported as a change;
//     (2) both baseline resources are counted as existing in the baseline only, and no problem
//         with the key is reported.
// Exit 0 while either holds and the control does; exit 1 when neither does; exit 3 when the
// control does not hold.
import { serve, project, environments, compare, verdict, sent, controls, parts, finish } from '../../lib/isolated.mjs';

const api = (rows) => (r) => {
  if (r.path === '/things') return rows;
  const one = /^\/things\/([^/]+)$/.exec(r.path);
  return one ? rows.find((row) => row.id === one[1]) : undefined;
};
const things = (ids, member) => [{ id: ids[0], [member]: 'One' }, { id: ids[1], [member]: 'Two' }];
const BASELINE = ['thg_a1b2c3d4e5f6', 'thg_b1b2c3d4e5f6'];
const CANDIDATE = ['thg_x9y8z7w6v5u4', 'thg_y9y8z7w6v5u4'];
async function run(name, candidateMember) {
  const b = await serve(api(things(BASELINE, 'name')));
  const c = await serve(api(things(CANDIDATE, candidateMember)));
  const dir = project(name, {
    'calls.yaml': `requests:\n  - { name: thing one, path: /things/${BASELINE[0]} }\n`,
    'parity.yaml': environments(b, c, 'sources:\n  - requests: ./calls.yaml\nidentity:\n  resources:\n    - { name: things, request: GET /things, key: [name] }\n'),
  });
  const { report } = await compare(dir);
  const s = report.scenarios[0];
  const identity = report.identity ?? {};
  console.log(`the candidate's resources have \`${candidateMember}\`: thing one ${verdict(s)}; candidate ${sent(s, 'candidate')}`);
  console.log(`    only_in_baseline ${identity.only_in_baseline}, only_in_candidate ${identity.only_in_candidate}; problems ${JSON.stringify(identity.problems ?? [])}; ambiguous ${JSON.stringify((identity.ambiguous ?? []).map((a) => a.shared))}`);
  return { s, identity, asked: sent(s, 'candidate') };
}
const present = await run('key-on-both-sides', 'name');
const absent = await run('key-absent-on-the-candidate', 'label');
console.log('');
const control = controls([['with the key member on both sides the item read goes to the candidate under its own identifier and is unchanged', present.s.outcome === 'unchanged' && present.asked.includes(`/things/${CANDIDATE[0]}`)]]);
const any = parts([
  ['(1) with the key member absent on the candidate, the item read is reported as a change', absent.s.outcome === 'changed'],
  ['(2) both baseline resources are counted as existing in the baseline only, and no problem with the key is reported', absent.identity.only_in_baseline === 2 && (absent.identity.problems ?? []).length === 0],
]);
finish(control && any, control);
