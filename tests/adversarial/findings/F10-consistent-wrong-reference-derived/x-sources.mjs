// Exploration: what counts as "two different requests" for a derived pair.
import { serve, cli, fresh, readReport, project, outcomes, differences, mappings } from '../../lib/sweeps.mjs';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { scratchRoot } from '../../lib/local.mjs';
const WORK = `${scratchRoot}/work-x-sources`;
const tasks = (owners) => [
  { id: 1, owner_id: owners[0], title: 'Write the report', status: 'open' },
  { id: 2, owner_id: owners[1], title: 'Review the report', status: 'open' },
];
const RIGHT = ['usr_ada_0001', 'usr_bob_0002'];
// The fault is on ONE route (the list, whatever its query), as the rig's proxy plants it.
const api = (listOwners) => (method, p) => {
  if (p === '/tasks') return tasks(listOwners);
  const m = /^\/tasks\/(\d+)$/.exec(p);
  if (m) return tasks(RIGHT).find((t) => t.id === Number(m[1]));
  return undefined;
};
async function run(name, write) {
  const dir = fresh(path.join(WORK, name));
  const b = await serve(api(RIGHT));
  const c = await serve(api(['usr_eve_0666', RIGHT[1]]));
  await write(dir, b.url, c.url);
  const out = await cli(['compare', '--quiet'], dir);
  const r = readReport(dir);
  console.log(`== ${name}: exit ${out.code}\n   ${outcomes(r).join(' ')}\n   mappings: ${mappings(r).join('; ') || 'none'}\n   differences: ${differences(r).join(' | ') || 'none'}`);
  if (!r) console.log(out.text);
  await b.close(); await c.close();
  return r;
}
// 1. hand-written requests, the query written inside the path
await run('inline-query', (dir, b, c) => project(dir, b, c, ['/tasks', '/tasks?status=open', '/tasks/1']));
// 2. hand-written requests, the query written as `query:`
await run('query-member', (dir, b, c) => project(dir, b, c, ['/tasks', { path: '/tasks', query: { status: 'open' } }, '/tasks/1']));
// 3. curl import, as the rig onboards applications without a description
await run('curl-import', async (dir, b, c) => {
  writeFileSync(path.join(dir, 'calls.sh'), `curl "${b}/tasks"\ncurl "${b}/tasks?status=open"\ncurl "${b}/tasks/1"\n`);
  const init = await cli(['init', '--no-discover', '--baseline', b, '--candidate', c], dir);
  const imp = await cli(['import', 'calls.sh'], dir);
  if (imp.code !== 0) console.log(init.text, imp.text);
});
