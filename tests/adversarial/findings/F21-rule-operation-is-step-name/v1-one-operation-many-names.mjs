// F21, verification probe 1: ONE operation (GET /orders/{id}) with a stable 1 s clock skew at $.created_at.
// Generated OpenAPI scenarios only (no hand-written workflow). Deterministic: the candidate stamps
// every order exactly 1 s after the baseline.
// Questions: under how many `operation` strings is the same member of the same operation proposed;
// how many accept passes does it take; does a rule accepted for `GET /orders/{id}` settle the
// read-back step of the creating scenario.
import { serve, closeAll, fresh, put, compare, parity, rows, proposals, diffs, verdict } from '../../lib/rule-scope.mjs';

const T0 = Date.parse('2026-11-01T10:00:00.000Z');
function shop(candidate) {
  let n = 0;
  const orders = new Map();
  const stamp = () => new Date(T0 + (candidate ? 1000 : 0)).toISOString();
  return (method, p, body) => {
    if (method === 'POST' && p === '/orders') {
      if (!body || typeof body.note !== 'string') return { status: 422, json: { error: 'note is required' } };
      const id = `ord_${++n}`;
      const order = { id, note: body.note, discount: 0, created_at: stamp() };
      orders.set(id, order);
      return { status: 201, json: order };
    }
    const m = /^\/orders\/([^/]+)(\/discount)?$/.exec(p);
    if (m && orders.has(m[1])) {
      const order = orders.get(m[1]);
      if (method === 'GET' && !m[2]) return { json: order };
      if (method === 'POST' && m[2]) {
        if (!body || typeof body.percent !== 'number') return { status: 422, json: { error: 'percent is required' } };
        order.discount = body.percent;
        return { json: order };
      }
    }
    if (m) return { status: 404, json: { error: 'no such order' } };
    return undefined;
  };
}
const OPENAPI = `openapi: 3.0.3
info: { title: Orders, version: 1.0.0 }
paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [note]
              properties:
                note: { type: string, example: hello }
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Order" }
  /orders/{id}:
    get:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        "200":
          description: The order
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Order" }
        "404": { description: Unknown }
  /orders/{id}/discount:
    post:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [percent]
              properties:
                percent: { type: integer, example: 5 }
      responses:
        "200":
          description: The order
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Order" }
components:
  schemas:
    Order:
      type: object
      properties:
        id: { type: string }
        note: { type: string }
        discount: { type: integer }
        created_at: { type: string, format: date-time }
`;
const b = await serve(shop(false));
const c = await serve(shop(true));
const dir = fresh('work-v1');
put(dir, 'openapi.yaml', OPENAPI);
put(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - openapi: ./openapi.yaml\nexecution:\n  concurrency: 1\n`);

const first = await compare(dir);
console.log(`run 1, no rule: exit ${first.exit}; ${first.report.summary.total} scenarios; inconclusive ${first.report.summary.inconclusive}, changed ${first.report.summary.changed}, unchanged ${first.report.summary.unchanged}`);
const created = first.report.suggestions.filter((s) => s.rule.path === '$.created_at');
console.log('proposals for $.created_at (the one member of the one Order schema):');
for (const p of proposals({ suggestions: created })) console.log('  ' + p);
const names = created.map((s) => s.rule.operation);
const forGetOrder = names.filter((n) => /^GET \/orders\/(\{id\}|\{\{[a-z_]+\}\})$/.test(n));
console.log(`distinct "operation" strings that all mean GET /orders/{id}: ${JSON.stringify(forGetOrder)}`);

// Accept ONLY the rule whose operation is the description's own `GET /orders/{id}`.
const own = created.find((s) => s.rule.operation === 'GET /orders/{id}');
console.log(`\naccept only ${own.rule.id} (\`${own.rule.operation}\` ${own.rule.path})`);
const acc = await parity(['rules', 'accept', own.rule.id], dir);
console.log(`  exit ${acc.status}`);
const second = await compare(dir);
const still = second.report.scenarios.filter((s) => s.steps.some((st) => st.differences.some((d) => d.path === '$.created_at' && /^GET$/.test(st.baseline?.request?.method ?? ''))));
console.log(`run 2: scenarios still reporting $.created_at on a GET /orders/<id> request although the rule for \`GET /orders/{id}\` is in force: ${still.length}`);
for (const s of still.slice(0, 4)) console.log(`  ${s.name}: ${verdict(s)}\n    ${diffs(s).filter((d) => /created_at/.test(d)).join('\n    ')}`);
console.log(`  rules in force: ${JSON.stringify(second.report.rules.map((r) => [r.operation, r.path, `applied ${r.applied}`]))}`);

// Now the rig's loop: accept everything proposed, up to five passes.
let passes = 0; const accepted = [own.rule.id];
for (let pass = 0; pass < 5; pass++) {
  const { report } = await compare(dir);
  const ids = (report.suggestions ?? []).map((s) => s.rule.id).filter((id) => !accepted.includes(id));
  if (ids.length === 0) break;
  await parity(['rules', 'accept', ...ids], dir);
  accepted.push(...ids); passes++;
}
const last = await compare(dir);
console.log(`\naccept-all loop: ${passes} further pass(es), ${accepted.length} rules accepted in all`);
console.log(`rules file operations for $.created_at: ${JSON.stringify(last.report.rules.filter((r) => r.path === '$.created_at').map((r) => `${r.operation} (applied ${r.applied})`))}`);
console.log(`final: inconclusive ${last.report.summary.inconclusive}, changed ${last.report.summary.changed}, unchanged ${last.report.summary.unchanged}`);
closeAll();
const ok = forGetOrder.length >= 2 && still.length > 0;
console.log(`\none operation needs one rule per name it appears under: ${ok}`);
setTimeout(() => process.exit(ok ? 0 : 1), 50);
