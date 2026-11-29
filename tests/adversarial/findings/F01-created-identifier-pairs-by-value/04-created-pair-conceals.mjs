// Finding 3: every generated write (POST, PUT, PATCH) extracts `$.id` of its answer and pairs
// the two values as "created by this scenario" (sources/openapi.rs:887-901, runner.rs:2519-2522).
// The pair is then honoured by VALUE, anywhere, with no regard to type or location
// (diff.rs:269-271 scalars_paired, :811, :853). Default configuration, nothing accepted.
//   A. the candidate's create answers with the identifier as a string instead of a number
//   B. the candidate's create answers with a wrong identifier (0), on a resource with no item route
//   C. a hand-written workflow: a quantity that is off by one happens to equal the created pair
//   D. the acceptance rig's own faults on the create route, through the rig's own proxy
// Exit 0 = concealment reproduced, 1 = not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-04`;

function serve(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      const out = handler(req.method, req.url.split('?')[0], json) ?? { status: 404, body: { error: 'not found' } };
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(out.status === 204 ? '' : JSON.stringify(out.body));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function compare(dir) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.CI;
  return new Promise((resolve) => {
    const child = spawn(PARITY, ['compare', '--quiet'], { cwd: dir, env });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => {
      let report = null;
      try { report = JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8')); } catch {}
      resolve({ code, text, report });
    });
  });
}
const fresh = (name) => { const dir = path.join(WORK, name); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); return dir; };
const tally = (report) => { const out = {}; for (const s of report.scenarios) out[s.outcome] = (out[s.outcome] ?? 0) + 1; return out; };
const pathOf = (url) => new URL(url ?? 'http://x/').pathname;
const made = (scenario, route) => scenario.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${pathOf(side.request.url)}` === route));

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
    delete:
      responses: { "204": { description: gone } }
  /events:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [kind], properties: { kind: { type: string, example: deploy } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Event" } } } } }
components:
  schemas:
    NewThing: { type: object, required: [name], properties: { name: { type: string, example: widget }, quantity: { type: integer, example: 3 } } }
    Thing: { type: object, properties: { id: { type: integer }, name: { type: string }, quantity: { type: integer } } }
    Event: { type: object, properties: { id: { type: integer }, kind: { type: string }, accepted: { type: boolean } } }
`;
// `bug` is the regression the candidate carries.
const app = ({ bug = null, firstId = 100 } = {}) => {
  let next = firstId;
  let nextEvent = 50;
  const things = new Map();
  return (method, p, json) => {
    if (p === '/things' && method === 'GET') return { status: 200, body: [...things.values()] };
    if (p === '/things' && method === 'POST') {
      if (!json || typeof json.name !== 'string' || json.name === '') return { status: 422, body: { error: 'name is required' } };
      const quantity = Number.isInteger(json.quantity) ? json.quantity : 0;
      const thing = { id: next++, name: json.name, quantity: bug === 'quantity-off-by-one' ? quantity + 1 : quantity };
      things.set(thing.id, thing);
      return { status: 201, body: bug === 'id-as-string' ? { ...thing, id: String(thing.id) } : thing };
    }
    const m = /^\/things\/(\d+)$/.exec(p);
    if (m) {
      const thing = things.get(Number(m[1]));
      if (!thing) return { status: 404, body: { error: 'no such thing' } };
      if (method === 'GET') return { status: 200, body: thing };
      if (method === 'DELETE') { things.delete(thing.id); return { status: 204, body: '' }; }
    }
    if (p === '/events' && method === 'POST') {
      if (!json || typeof json.kind !== 'string' || json.kind === '') return { status: 422, body: { error: 'kind is required' } };
      const id = nextEvent++;
      return { status: 201, body: { id: bug === 'create-answers-id-0' ? 0 : id, kind: json.kind, accepted: true } };
    }
    return null;
  };
};
const generated = (dir, b, c) => {
  writeFileSync(path.join(dir, 'openapi.yaml'), OPENAPI);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - openapi: ./openapi.yaml\nexecution:\n  concurrency: 1\n`);
};
const verdicts = {};

for (const [label, bug, route, what] of [
  ['A', 'id-as-string', 'POST /things', 'create answers {"id": "100"} where the baseline answers {"id": 100}'],
  ['B', 'create-answers-id-0', 'POST /events', 'create answers {"id": 0} where the baseline answers the new identifier'],
]) {
  const dir = fresh(label);
  const b = await serve(app());
  const c = await serve(app({ bug }));
  generated(dir, b.url, c.url);
  const { code, report } = await compare(dir);
  await b.close(); await c.close();
  const involved = report.scenarios.filter((s) => made(s, route));
  const differs = (t) => t.extracted && JSON.stringify(t.extracted.baseline) !== JSON.stringify(t.extracted.candidate);
  const sample = involved.find((s) => s.steps.some(differs));
  const step = sample?.steps.find(differs);
  console.log(`\n== ${label}. ${what}`);
  console.log(`   exit ${code}; all scenarios: ${JSON.stringify(tally(report))}; scenarios that sent ${route}: ${involved.length}, of which unchanged ${involved.filter((s) => s.outcome === 'unchanged').length}, changed ${involved.filter((s) => s.outcome === 'changed').length}, inconclusive ${involved.filter((s) => s.outcome === 'inconclusive').length}`);
  console.log(`   one of them: "${sample?.name}" → ${sample?.outcome}, equivalence class "${sample?.equivalence}"; the engine extracted ${JSON.stringify(step?.extracted)}; differences ${step?.differences.length}; counted as normalised: ${JSON.stringify(step?.normalized ?? null)}`);
  verdicts[label] = involved.length > 0 && involved.every((s) => s.outcome === 'unchanged');
}

// C. A hand-written workflow. The two environments number their rows independently (3 and 4),
//    which is the legitimate pair. The candidate also stores the quantity off by one.
{
  const dir = fresh('C');
  const b = await serve(app({ firstId: 3 }));
  const c = await serve(app({ firstId: 4, bug: 'quantity-off-by-one' }));
  mkdirSync(path.join(dir, 'flows'));
  writeFileSync(path.join(dir, 'flows', 'thing.yaml'), `name: Create a thing and read it back\nsteps:\n  - id: create\n    request:\n      method: POST\n      path: /things\n      body: { name: widget, quantity: 3 }\n    extract:\n      thing_id: $.id\n  - id: read\n    request: GET /things/{{thing_id}}\n`);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - workflows: ./flows/\nreport:\n  include_unchanged_bodies: true\n`);
  const { code, report, text } = await compare(dir);
  await b.close(); await c.close();
  const s = report?.scenarios?.[0];
  console.log('\n== C. a quantity that is off by one in the candidate (3 → 4), where the created identifiers are 3 and 4');
  if (!s) console.log(text);
  for (const step of s?.steps ?? []) console.log(`   step ${step.id}: baseline ${JSON.stringify(step.baseline?.response?.body ?? '(body not kept)')} / candidate ${JSON.stringify(step.candidate?.response?.body ?? '(body not kept)')}; differences ${step.differences.length}; counted as normalised: ${JSON.stringify(step.normalized ?? null)}`);
  console.log(`   exit ${code}; outcome ${s?.outcome} (${s?.equivalence})`);
  verdicts.C = s?.outcome === 'unchanged';
}

// E. A resource addressed by a name the caller chose (`/flags/{key}`): the engine takes `$.key`
//    of the create answer as the "created identifier" (openapi.rs:1088-1095, the path parameter's
//    name comes first). The candidate stores the key it was given in upper case.
{
  const FLAGS = `openapi: 3.0.3
info: { title: Flags, version: "1" }
paths:
  /flags:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [key], properties: { key: { type: string, example: new-checkout }, description: { type: string, example: the new checkout } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Flag" } } } } }
  /flags/{key}:
    parameters: [ { name: key, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Flag" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Flag: { type: object, properties: { key: { type: string }, description: { type: string }, enabled: { type: boolean } } }
`;
  const flags = (upper) => {
    const store = new Map();
    return (method, p, json) => {
      if (p === '/flags' && method === 'POST') {
        if (!json || typeof json.key !== 'string' || json.key === '') return { status: 422, body: { error: 'key is required' } };
        const key = upper ? json.key.toUpperCase() : json.key;
        if (store.has(key)) return { status: 409, body: { error: 'exists' } };
        const flag = { key, description: typeof json.description === 'string' ? json.description : '', enabled: false };
        store.set(key, flag);
        return { status: 201, body: flag };
      }
      const m = /^\/flags\/([^/]+)$/.exec(p);
      if (m) {
        const flag = store.get(decodeURIComponent(m[1]));
        if (!flag) return { status: 404, body: { error: 'no such flag' } };
        if (method === 'GET') return { status: 200, body: flag };
        if (method === 'DELETE') { store.delete(flag.key); return { status: 204, body: '' }; }
      }
      return null;
    };
  };
  const dir = fresh('E');
  const b = await serve(flags(false));
  const c = await serve(flags(true));
  writeFileSync(path.join(dir, 'openapi.yaml'), FLAGS);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - openapi: ./openapi.yaml\nexecution:\n  concurrency: 1\n`);
  const { code, report } = await compare(dir);
  await b.close(); await c.close();
  const s = report.scenarios.find((x) => x.name === 'POST /flags · valid request');
  console.log('\n== E. the candidate upper-cases the key it is given (a name the caller chose, not a generated identifier)');
  for (const step of s?.steps ?? []) console.log(`   step ${step.id}: ${step.baseline?.request?.method} ${pathOf(step.baseline?.request?.url)} / ${pathOf(step.candidate?.request?.url)}; status ${step.baseline?.response?.status}/${step.candidate?.response?.status}; extracted ${JSON.stringify(step.extracted ?? null)}; differences ${step.differences.length}; counted ${JSON.stringify(step.normalized ?? null)}`);
  console.log(`   exit ${code}; "${s?.name}" → ${s?.outcome} (${s?.equivalence}); all scenarios ${JSON.stringify(tally(report))}`);
  verdicts.E = s?.outcome === 'unchanged';
}

// F. A write that creates nothing: PUT on a fixed address. The candidate answers with another row.
{
  const SETTINGS = `openapi: 3.0.3
info: { title: Settings, version: "1" }
paths:
  /settings:
    put:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [theme], properties: { theme: { type: string, example: dark } } } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, theme: { type: string }, owner: { type: string } } } } } } }
`;
  const settings = (row) => (method, p, json) => {
    if (p === '/settings' && method === 'PUT') return typeof json?.theme === 'string' ? { status: 200, body: { id: row, theme: json.theme, owner: 'ada' } } : { status: 422, body: { error: 'theme is required' } };
    return null;
  };
  const dir = fresh('F');
  const b = await serve(settings(1));
  const c = await serve(settings(2));
  writeFileSync(path.join(dir, 'openapi.yaml'), SETTINGS);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - openapi: ./openapi.yaml\n`);
  const { code, report } = await compare(dir);
  await b.close(); await c.close();
  const s = report.scenarios.find((x) => x.name === 'PUT /settings · valid request');
  console.log('\n== F. PUT /settings answers {"id": 1, …} in the baseline and {"id": 2, …} in the candidate (nothing is created)');
  console.log(`   exit ${code}; "${s?.name}" → ${s?.outcome}, equivalence class "${s?.equivalence}"; extracted ${JSON.stringify(s?.steps[0].extracted)}; differences ${s?.steps[0].differences.length}; all scenarios ${JSON.stringify(tally(report))}`);
  verdicts.F = report.scenarios.every((x) => x.outcome === 'unchanged');
}

// D. The rig's own fault kinds on the create route, through the rig's own proxy, classified as
//    scripts/eval/acceptance.mjs classifies them.
{
  const { proxy } = await import('../../../../scripts/eval/harness.mjs');
  const dir = fresh('D');
  const b = await serve(app());
  const c = await serve(app());
  const state = { seen: new Map() };
  const pb = await proxy(b.url, {});
  const pc = await proxy(c.url, state);
  generated(dir, pb.url, pc.url);
  const identical = await compare(dir);
  console.log(`\n== D. the rig's faults (identical copies first: ${JSON.stringify(tally(identical.report))})`);
  verdicts.D = false;
  for (const fault of [
    { route: 'POST /events', kind: 'fresh_identifier', leaf: 0 },
    { route: 'POST /events', kind: 'value_change', leaf: 0 },
    { route: 'POST /events', kind: 'type_change', leaf: 0 },
    { route: 'POST /things', kind: 'type_change', leaf: 0 },
  ]) {
    state.fault = fault; state.applied = 0; state.appliedPath = undefined;
    const { report } = await compare(dir);
    const involved = report.scenarios.filter((s) => made(s, fault.route));
    const verdict = involved.some((s) => s.outcome === 'changed') ? 'detected' : involved.some((s) => s.outcome === 'inconclusive') ? 'inconclusive' : 'CONCEALED';
    console.log(`   ${fault.kind} on ${fault.route} at ${state.appliedPath} (applied ${state.applied} times): ${involved.length} scenarios made the request, ${involved.filter((s) => s.outcome === 'unchanged').length} unchanged → ${verdict}`);
    if (verdict === 'CONCEALED' && state.applied > 0) verdicts.D = true;
  }
  state.fault = null;
  await pb.close(); await pc.close(); await b.close(); await c.close();
}

console.log('\n── verdict ──');
for (const [k, v] of Object.entries(verdicts)) console.log(`${k}: ${v ? 'CONCEALED (reported unchanged by every scenario that made the request)' : 'reported'}`);
process.exit(Object.values(verdicts).some(Boolean) ? 0 : 1);
