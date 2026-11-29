// Exploration: the rig's fault block over a synthetic API with writes, described by OpenAPI.
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { proxy, FAULT_KINDS } from '../../../../scripts/eval/harness.mjs';
import { serve, cli, fresh, readReport } from '../../lib/sweeps.mjs';
import { scratchRoot } from '../../lib/local.mjs';

const WORK = `${scratchRoot}/work-sweep-writes`;
const OPENAPI = `openapi: 3.0.3
info: { title: Things, version: "1" }
paths:
  /things:
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/Thing" } } } } } }
    post:
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/NewThing" } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /things/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    put:
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/NewThing" } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /events:
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/Event" } } } } } }
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [kind], properties: { kind: { type: string, example: deploy } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Event" } } } } }
components:
  schemas:
    NewThing: { type: object, required: [name], properties: { name: { type: string, example: widget }, size: { type: integer, example: 3 } } }
    Thing: { type: object, properties: { id: { type: integer }, name: { type: string }, size: { type: integer }, owner_id: { type: integer } } }
    Event: { type: object, properties: { id: { type: integer }, kind: { type: string }, accepted: { type: boolean } } }
`;
const app = () => {
  let next = 100;
  const things = new Map([[1, { id: 1, name: 'seed', size: 1, owner_id: 7 }], [2, { id: 2, name: 'seed two', size: 2, owner_id: 8 }]]);
  const events = [{ id: 1, kind: 'boot', accepted: true }];
  let nextEvent = 50;
  return (method, p, _q, body) => {
    let json = null;
    try { json = body ? JSON.parse(body) : null; } catch {}
    if (p === '/things' && method === 'GET') return [...things.values()];
    if (p === '/things' && method === 'POST') {
      if (!json || typeof json.name !== 'string' || json.name === '') return { status: 422, body: { error: 'name is required' } };
      const thing = { id: next++, name: json.name, size: Number.isInteger(json.size) ? json.size : 0, owner_id: 7 };
      things.set(thing.id, thing);
      return { status: 201, body: thing };
    }
    const m = /^\/things\/(\d+)$/.exec(p);
    if (m) {
      const id = Number(m[1]);
      const thing = things.get(id);
      if (!thing) return { status: 404, body: { error: 'no such thing' } };
      if (method === 'GET') return thing;
      if (method === 'PUT') {
        if (!json || typeof json.name !== 'string' || json.name === '') return { status: 422, body: { error: 'name is required' } };
        Object.assign(thing, { name: json.name, size: Number.isInteger(json.size) ? json.size : thing.size });
        return thing;
      }
      if (method === 'DELETE') { things.delete(id); return { status: 204, body: '' }; }
    }
    if (p === '/events' && method === 'GET') return events.slice(0, 5);
    if (p === '/events' && method === 'POST') {
      if (!json || typeof json.kind !== 'string' || json.kind === '') return { status: 422, body: { error: 'kind is required' } };
      const event = { id: nextEvent++, kind: json.kind, accepted: true };
      events.push(event);
      return { status: 201, body: event };
    }
    return undefined;
  };
};

const a = await serve(app());
const b = await serve(app());
const stateB = { seen: new Map() };
const pa = await proxy(a.url, {});
const pb = await proxy(b.url, stateB);
const dir = fresh(WORK);
writeFileSync(path.join(dir, 'openapi.yaml'), OPENAPI);
writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${pa.url}" }\n  candidate: { url: "${pb.url}" }\nsources:\n  - openapi: ./openapi.yaml\nexecution:\n  concurrency: ${process.env.CONCURRENCY ?? 1}\n`);
const pathOf = (url) => new URL(url ?? 'http://x/').pathname;
const made = (scenario, route) => scenario.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${pathOf(side.request.url)}` === route));
const first = await cli(['compare', '--quiet'], dir);
const r0 = readReport(dir);
if (!r0) { console.log(first.text); process.exit(2); }
const count = {};
for (const s of r0.scenarios) count[`${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}`] = (count[`${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}`] ?? 0) + 1;
console.log(`identical run: exit ${first.code}; ${r0.scenarios.length} scenarios: ${JSON.stringify(count)}`);
for (const s of r0.scenarios.filter((s) => s.outcome !== 'unchanged')) console.log(`   ${s.name}: ${s.outcome} ${s.reason_code ?? ''} ${s.steps.flatMap((t) => t.differences.map((d) => d.path)).join(',')}`);
const noisy = new Set(r0.scenarios.filter((s) => s.outcome === 'changed').map((s) => s.id));
const routes = [...stateB.seen.entries()].filter(([, info]) => info.leaves > 0).map(([route]) => route).sort();
console.log(`routes answering JSON in the candidate: ${routes.join(', ')}`);
import('node:crypto');
const { rng, IDENTITY_KINDS } = await import('../../../../scripts/eval/harness.mjs');
const FAULTS = 30;
for (const seed of (process.env.SEEDS ?? '7,8,9,10,11').split(',').map(Number)) {
  const random = rng(seed);
  const t = { detected: 0, inconclusive: 0, masked: 0, concealed: 0, not_applicable: 0 };
  const missed = [];
  for (let i = 0; i < FAULTS; i++) {
    const kinds = i % 3 === 2 ? IDENTITY_KINDS : FAULT_KINDS.filter((k) => !IDENTITY_KINDS.includes(k));
    const fault = { route: routes[Math.floor(random() * routes.length)], kind: kinds[Math.floor(random() * kinds.length)], leaf: Math.floor(random() * 1000) };
    stateB.fault = fault; stateB.applied = 0; stateB.appliedPath = undefined;
    await cli(['compare', '--quiet'], dir);
    const r = readReport(dir);
    if (!stateB.applied) { t.not_applicable++; continue; }
    const involved = (r?.scenarios ?? []).filter((s) => made(s, fault.route));
    const verdict = involved.some((s) => s.outcome === 'changed' && !noisy.has(s.id)) ? 'detected' : involved.some((s) => s.outcome === 'inconclusive') ? 'inconclusive' : involved.some((s) => s.outcome === 'changed') ? 'masked' : 'concealed';
    t[verdict]++;
    if (verdict === 'concealed') missed.push(`${fault.kind} on ${fault.route} at ${stateB.appliedPath}`);
  }
  console.log(`seed ${seed}: 30 draws as scripts/eval/acceptance.mjs makes them → ${JSON.stringify(t)}${missed.length ? '  CONCEALED: ' + missed.join('; ') : ''}`);
}
stateB.fault = null;
await pa.close(); await pb.close(); await a.close(); await b.close();
