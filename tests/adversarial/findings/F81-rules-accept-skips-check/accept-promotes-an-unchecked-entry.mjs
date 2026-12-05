// F81 alone: `parity rules accept` takes an entry from `rejected:` and writes it under `rules:`
// without the check every rule under `rules:` must pass. A rules file that loaded becomes one
// that does not load.
//
// Written for this record from part (a) of the review's 13-loader-checks-spelling-only.mjs,
// which also needs F47 and, in the same part, F76 (that no `parity rules` command can repair
// the file afterwards): it stops when either is fixed. Nothing here depends on what the
// commands do after the file has stopped loading.
//
//   control: a `clock` rule at `$`, the whole answer, written under `rules:` is refused by
//   `parity validate`: the check exists.
//   The part: the same rule under `rejected:` loads, `parity rules accept <id>` exits 0, and
//   the file no longer loads.
// Exit 0 while that holds; exit 1 when the entry is refused under `rejected:`, or `accept`
// refuses it, or the file still loads afterwards; exit 3 when the control does not hold.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { serve, project, environments, parity, controls, parts, finish } from '../../lib/isolated.mjs';

const body = { name: 'x', when: '2026-01-28T23:22:26Z' };
const [b, c] = [await serve((r) => (r.path === '/thing' ? body : undefined)), await serve((r) => (r.path === '/thing' ? body : undefined))];
const RULE = '{ id: r-broad, kind: clock, operation: "GET /thing", path: "$", seconds: 60 }';
const files = (rules) => ({ 'calls.yaml': 'requests:\n  - { name: thing, path: /thing }\n', 'parity.yaml': environments(b, c, 'sources:\n  - requests: ./calls.yaml\n'), 'parity.rules.yaml': rules });
const first = (out) => out.trim().split('\n')[0]?.trim().slice(0, 170) ?? '';

const direct = await parity(['validate'], project('under-rules', files(`version: 1\nrules:\n  - ${RULE}\n`)));
console.log(`the rule under \`rules:\`: parity validate exit ${direct.code}: ${first(direct.out)}`);

const dir = project('under-rejected', files(`version: 1\nrules: []\nrejected:\n  - ${RULE}\n`));
const before = await parity(['validate'], dir);
const accept = await parity(['rules', 'accept', 'r-broad'], dir);
const after = await parity(['validate'], dir);
console.log(`the rule under \`rejected:\`: parity validate exit ${before.code}`);
console.log(`parity rules accept r-broad: exit ${accept.code}: ${first(accept.out)}`);
console.log(`parity.rules.yaml now: ${readFileSync(path.join(dir, 'parity.rules.yaml'), 'utf8').split('\n').filter((l) => /^rules|^rejected|id:|path:/.test(l)).map((l) => l.trim()).join(' ')}`);
console.log(`parity validate: exit ${after.code}: ${first(after.out)}`);
console.log('');
const control = controls([['a whole-answer `clock` rule under `rules:` is refused at load', direct.code !== 0]]);
const any = parts([['`rules accept` promoted the same rule from `rejected:` unchecked, and the file no longer loads', before.code === 0 && accept.code === 0 && after.code !== 0]]);
finish(control && any, control);
