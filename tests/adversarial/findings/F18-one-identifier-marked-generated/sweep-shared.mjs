// Exploration: a miniature of the acceptance rig's fault block (scripts/eval/acceptance.mjs `inject`)
// over a synthetic API whose two environments are identical copies. Uses the rig's own proxy and
// fault implementations. Prints every fault that is not detected.
import path from 'node:path';
import { proxy, FAULT_KINDS, IDENTITY_KINDS } from '../../../../scripts/eval/harness.mjs';
import { serve, cli, fresh, readReport, project } from '../../lib/sweeps.mjs';
import { scratchRoot } from '../../lib/local.mjs';

const WORK = `${scratchRoot}/work-sweep-shared`;
const U = ['7c1f0b0e-1111-4a6b-9c1d-000000000001', '7c1f0b0e-1111-4a6b-9c1d-000000000002', '7c1f0b0e-1111-4a6b-9c1d-000000000003'];
const users = [
  { id: 1, uuid: U[0], email: 'ada@example.com', name: 'Ada', team_id: 'team_alpha', created_at: '2026-01-02T10:00:00Z', last_login: 1795951736, active: true },
  { id: 2, uuid: U[1], email: 'bob@example.com', name: 'Bob', team_id: 'team_beta', created_at: '2026-01-03T10:00:00Z', last_login: 1795951999, active: true },
  { id: 3, uuid: U[2], email: 'cyd@example.com', name: 'Cyd', team_id: 'team_alpha', created_at: '2026-01-04T10:00:00Z', last_login: 1795952222, active: false },
];
const projects = [
  { id: 'prj_alpha', name: 'Alpha', owner_id: 1, ownerUuid: U[0], tags: ['core', 'q1'], budget: 1200.5, created: '2026-01-05 09:00:00', archived: null },
  { id: 'prj_beta', name: 'Beta', owner_id: 2, ownerUuid: U[1], tags: ['infra'], budget: 80, created: '2026-01-06 09:00:00', archived: null },
];
const members = { prj_alpha: [{ user_id: 1, userUuid: U[0], role: 'admin' }, { user_id: 3, userUuid: U[2], role: 'viewer' }], prj_beta: [{ user_id: 2, userUuid: U[1], role: 'admin' }] };
const app = () => (method, p) => {
  if (method !== 'GET') return undefined;
  if (p === '/api/users') return users;
  let m = /^\/api\/users\/(\d+)$/.exec(p);
  if (m) return users.find((u) => u.id === Number(m[1]));
  if (p === '/api/projects') return { data: projects, total: projects.length };
  m = /^\/api\/projects\/([a-z_]+)$/.exec(p);
  if (m) return projects.find((x) => x.id === m[1]);
  m = /^\/api\/projects\/([a-z_]+)\/members$/.exec(p);
  if (m) return members[m[1]];
  if (p === '/api/settings') return { theme: 'dark', limits: { max_users: 10, max_projects: 5 }, locale: 'en', updated_at: '2026-02-01T00:00:00Z' };
  if (p === '/api/health') return { status: 'ok', version: '1.2.3' };
  return undefined;
};
const PATHS = ['/api/users', '/api/users/1', '/api/users/2', '/api/projects', '/api/projects/prj_alpha', '/api/projects/prj_beta', '/api/projects/prj_alpha/members', '/api/projects/prj_beta/members', '/api/settings', '/api/health'];

const a = await serve(app());
const b = await serve(app());
const stateB = { seen: new Map() };
const pa = await proxy(a.url, {});
const pb = await proxy(b.url, stateB);
const dir = fresh(WORK);
project(dir, pa.url, pb.url, PATHS, process.env.EXTRA_CONFIG ?? '');
const pathOf = (url) => new URL(url ?? 'http://x/').pathname;
const made = (scenario, route) => scenario.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${pathOf(side.request.url)}` === route));

const first = await cli(['compare', '--quiet'], dir);
const r0 = readReport(dir);
console.log(`identical run: exit ${first.code}; ${r0.scenarios.map((s) => `${s.name}=${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}`).join(' ')}`);
console.log(`identity: ${r0.identity?.environments} (${r0.identity?.basis}); mappings ${r0.identity?.mappings_total}`);
const routes = [...stateB.seen.entries()].filter(([, info]) => info.leaves > 0).map(([route]) => route).sort();
const tally = { detected: 0, inconclusive: 0, concealed: 0, not_applicable: 0 };
const rows = [];
const LEAVES = Number(process.env.LEAVES ?? 12);
for (const route of routes) {
  for (const kind of FAULT_KINDS) {
    const seenPaths = new Set();
    for (let leaf = 0; leaf < LEAVES; leaf++) {
      stateB.fault = { route, kind, leaf };
      stateB.applied = 0;
      stateB.appliedPath = undefined;
      await cli(['compare', '--quiet'], dir);
      const r = readReport(dir);
      if (!stateB.applied) { tally.not_applicable++; continue; }
      const key = `${kind} ${stateB.appliedPath ?? ''}`;
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      const involved = (r?.scenarios ?? []).filter((s) => made(s, route));
      const detected = involved.some((s) => s.outcome === 'changed');
      const inconclusive = involved.some((s) => s.outcome === 'inconclusive');
      const verdict = detected ? 'detected' : inconclusive ? 'inconclusive' : 'concealed';
      tally[verdict]++;
      if (verdict !== 'detected') rows.push(`${verdict.toUpperCase()}: ${kind} on ${route} at ${stateB.appliedPath ?? '(whole answer)'} → ${involved.map((s) => `${s.name}=${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}`).join(' ') || 'no scenario made the request'}`);
      if (kind === 'status_change' || kind === 'array_truncate') break;
    }
  }
}
stateB.fault = null;
console.log(rows.join('\n'));
console.log(`\ndistinct faults applied: ${tally.detected + tally.inconclusive + tally.concealed}; detected ${tally.detected}; inconclusive ${tally.inconclusive}; CONCEALED ${tally.concealed}`);
await pa.close(); await pb.close(); await a.close(); await b.close();
