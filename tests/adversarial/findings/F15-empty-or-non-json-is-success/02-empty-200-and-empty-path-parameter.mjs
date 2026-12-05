// 02: an empty 200 where the description promises JSON is "unchanged on a successful response"; an empty string is still chosen for a path parameter (enum[0], default, example, and item 6's fill from a list member).
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-02`;

// ── helpers: local servers on 127.0.0.1 ephemeral ports, a scratch project, the binary ──
const servers = [];
/** handler(req, url) -> { status, headers, body }; undefined means a JSON 404. */
function serve(handler) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const out = handler(req, url) ?? { status: 404, headers: { 'content-type': 'application/json' }, body: '{"error":"not found"}' };
      res.writeHead(out.status ?? 200, out.headers ?? { 'content-type': 'application/json' });
      res.end(out.body ?? '');
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const handle = { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) };
      servers.push(handle);
      resolve(handle);
    }),
  );
}
const json = (value, status = 200) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
const html = (text, status = 200) => ({ status, headers: { 'content-type': 'text/html; charset=utf-8' }, body: text });
function run(args, cwd) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' }; // CI is deliberately not passed on
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
function project(name, files) {
  const dir = path.join(WORK, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text);
  return dir;
}
const config = (b, c, sources, extra = '', envExtra = ['', '']) =>
  `version: 1\nenvironments:\n  baseline: { url: "${b.url}"${envExtra[0]} }\n  candidate: { url: "${c.url}"${envExtra[1]} }\nsources:\n${sources.map((s) => `  - ${s}`).join('\n')}\n${extra}`;
const readReport = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8')); } catch { return null; } };
const headline = (out) => (out.stdout.split('\n').filter((l) => /^\s*[✓✗] /.test(l)).pop() ?? '(no headline)').trim(); // the verdict line is the last marked line
const show = (s) => `${s.name} => ${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.matched ? ` (matched: ${s.matched})` : ''}${s.equivalence ? ` [${s.equivalence}]` : ''} ${s.steps.map((st) => `${st.baseline?.request?.method ?? ''} ${(st.baseline?.request?.url ?? '').replace(/^https?:\/\/[^/]+/, '')} ${st.baseline?.response?.status ?? '-'}/${st.candidate?.response?.status ?? '-'}`).join(', ')}`;
const onSuccess = (r) => (r?.scenarios ?? []).filter((s) => s.outcome === 'unchanged' && s.matched === 'success');
const verdicts = [];
const check = (label, ok) => { console.log(`  ${ok ? 'REPRODUCED' : 'NOT REPRODUCED'}: ${label}`); verdicts.push(Boolean(ok)); };
async function finish() {
  for (const s of servers) await s.close();
  const ok = verdicts.length > 0 && verdicts.every(Boolean);
  console.log(ok ? '\nRESULT: defect reproduced (exit 0)' : '\nRESULT: defect NOT reproduced (exit 1)');
  process.exit(ok ? 0 : 1);
}
// ── the reproduction ──
const obj = { type: 'object', required: ['id', 'name'], properties: { id: { type: 'integer' }, name: { type: 'string' } } };
const ok = { description: 'ok', content: { 'application/json': { schema: obj } } };
const read = (parameters) => ({ get: { ...(parameters ? { parameters } : {}), responses: { 200: ok } } });
const param = (name, schema, extra = {}) => [{ name, in: 'path', required: true, schema, ...extra }];
const spec = {
  openapi: '3.0.3', info: { title: 't', version: '1' },
  paths: {
    // What the two servers answer, by address. Every operation promises 200 application/json with a schema.
    '/a/empty-typed-json': read(),
    '/a/empty-typed-html': read(),
    '/a/null': read(),
    '/a/object': read(),
    '/a/array': read(),
    '/a/no-content-204': read(),
    '/a/real': read(),
    // The round 1 shape: the first enum value is the empty string.
    '/objects/{entity}': read(param('entity', { type: 'string', enum: ['', 'products', 'chores'] })),
    '/by-default/{kind}': read(param('kind', { type: 'string', default: '' })),
    '/by-example/{kind}': read(param('kind', { type: 'string' }, { example: '' })),
    // Item 6: the parameter is filled from the member of the same name of the first listed item.
    '/codes': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: obj } } } } } } },
    '/codes/{code}': read(param('code', { type: 'string' })),
  },
};
const emptyPage = { status: 200, headers: { 'content-type': 'text/html; charset=UTF-8' }, body: '' };
const app = () => (req, url) => {
  switch (url.pathname) {
    case '/a/empty-typed-json': return { status: 200, headers: { 'content-type': 'application/json' }, body: '' };
    case '/a/empty-typed-html': return emptyPage;
    case '/a/null': return json(null);
    case '/a/object': return json({});
    case '/a/array': return json([]);
    case '/a/no-content-204': return { status: 204, headers: {}, body: '' };
    case '/a/real': return json({ id: 1, name: 'a' });
    // A framework answering the collection address with nothing: 200, text/html, zero bytes.
    case '/objects/': case '/by-default/': case '/by-example/': case '/codes/': return emptyPage;
    case '/objects/products': return json({ id: 1, name: 'products' });
    case '/codes': return json([{ id: 1, code: '', name: 'first' }, { id: 2, code: 'B2', name: 'second' }]);
    case '/codes/B2': return json({ id: 2, name: 'second' });
    default: return undefined;
  }
};
const b = await serve(app());
const c = await serve(app());
const dir = project('openapi', { 'openapi.json': JSON.stringify(spec), 'parity.yaml': config(b, c, ['openapi: ./openapi.json'], 'generation:\n  variations: [valid]\n  random_valid: 0\n') });
const out = await run(['compare'], dir);
const r = readReport(dir);
if (!r) { console.log(out.stdout, out.stderr); check('a report was written', false); await finish(); }
console.log(`exit code ${out.code}; headline: ${headline(out)}`);
console.log(`summary: total ${r.summary.total}, unchanged ${r.summary.unchanged}, inconclusive ${r.summary.inconclusive}, matched ${JSON.stringify(r.summary.matched)}`);
for (const s of r.scenarios) console.log(`  ${show(s)}`);
const by = (operation) => r.scenarios.find((s) => s.source.operation === operation);
const success = (operation) => { const s = by(operation); return Boolean(s) && s.outcome === 'unchanged' && s.matched === 'success'; };
const sentTo = (operation) => (by(operation)?.steps[0]?.baseline?.request?.url ?? '').replace(/^https?:\/\/[^/]+/, '');
console.log('\nWhat is counted as "unchanged on a successful response":');
check('200 with zero bytes, typed application/json, where a JSON object is promised', success('GET /a/empty-typed-json'));
check('200 with zero bytes, typed text/html, where a JSON object is promised', success('GET /a/empty-typed-html'));
console.log(`  (for comparison, also counted as success: null ${success('GET /a/null')}, {} ${success('GET /a/object')}, [] ${success('GET /a/array')}, 204 ${success('GET /a/no-content-204')}, a real object ${success('GET /a/real')})`);
console.log('\nThe empty string as the value of a path parameter in the "valid request":');
check(`enum [""...]: sent ${sentTo('GET /objects/{entity}')} and counted as success`, sentTo('GET /objects/{entity}') === '/objects/' && success('GET /objects/{entity}'));
check(`default "": sent ${sentTo('GET /by-default/{kind}')} and counted as success`, sentTo('GET /by-default/{kind}') === '/by-default/' && success('GET /by-default/{kind}'));
check(`example "": sent ${sentTo('GET /by-example/{kind}')} and counted as success`, sentTo('GET /by-example/{kind}') === '/by-example/' && success('GET /by-example/{kind}'));
check(`item 6, filled from the first listed item's member \`code\` (""): sent ${sentTo('GET /codes/{code}')} and counted as success`, sentTo('GET /codes/{code}') === '/codes/' && success('GET /codes/{code}'));
// The rig's S4 figure (scripts/eval/acceptance.mjs:162): read operations with a scenario unchanged on success.
const reached = new Set(onSuccess(r).filter((s) => (s.source.operation ?? '').startsWith('GET ')).map((s) => s.source.operation));
const hollow = ['GET /a/empty-typed-json', 'GET /a/empty-typed-html', 'GET /objects/{entity}', 'GET /by-default/{kind}', 'GET /by-example/{kind}', 'GET /codes/{code}'].filter((o) => reached.has(o));
console.log(`\nThe rig's S4 count ("read operations reached on success"): ${reached.size} of ${Object.keys(spec.paths).length}; ${hollow.length} of them were answered with zero bytes by both sides`);
check('exit code 0, verdict pass, no warning about any of them', out.code === 0 && r.policy.verdict === 'pass' && !(r.policy.warnings ?? []).some((w) => /empty|zero|web page/i.test(w)));
await finish();
