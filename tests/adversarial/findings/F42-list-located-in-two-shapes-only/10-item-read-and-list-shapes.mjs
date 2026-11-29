// 10: item 6 decides "how many resources a list holds" from the answer itself or from its ONE array member. With two array members the count is unknown and the item read is sent for a made-up identifier; with one unrelated array member the count is that array's, and the report says the list "lists nothing" when it lists resources.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-10`;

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
const item = { type: 'object', properties: { ID: { type: 'string' }, Subject: { type: 'string' } } };
const j = (schema) => ({ description: 'ok', content: { 'application/json': { schema } } });
const list = { get: { responses: { 200: j({ type: 'object' }) } } };
const one = (name) => ({ get: { parameters: [{ name, in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: j(item) } } });
const spec = { openapi: '3.0.3', info: { title: 't', version: '1' }, paths: {
  '/messages': list, '/message/{ID}': one('ID'),          // { tags: [...], messages: [...] }: two array members
  '/empties': list, '/empties/{id}': one('id'),           // { data: [], links: [] }: an empty collection beside another array
  '/articles': list, '/articles/{slug}': one('slug'),     // { errors: [], data: { items: [...] } }: one array member that is not the list
} };
const app = (side) => (req, url) => {
  const p = url.pathname;
  // Each environment generated its own message identifiers.
  const id = side === 'baseline' ? 'kq7WmJcDp3aa' : 'Zx81LtRvYb2c';
  if (p === '/messages') return json({ total: 1, tags: ['inbox', 'billing'], messages: [{ ID: id, Subject: 'Welcome' }] });
  if (p === `/message/${id}`) return json({ ID: id, Subject: 'Welcome' });
  if (p === '/empties') return json({ data: [], links: [] });
  if (p === '/articles') return json({ errors: [], data: { items: [{ slug: 'hello-world', title: 'Hello' }, { slug: 'second-post', title: 'Second' }] } });
  if (p === '/articles/hello-world') return json({ slug: 'hello-world', title: 'Hello' });
  return undefined;
};
const b = await serve(app('baseline'));
const c = await serve(app('candidate'));
const dir = project('openapi', { 'openapi.json': JSON.stringify(spec), 'parity.yaml': config(b, c, ['openapi: ./openapi.json'], 'generation:\n  variations: [valid]\n  random_valid: 0\n') });
const out = await run(['compare'], dir);
const r = readReport(dir);
if (!r) { console.log(out.stdout, out.stderr); check('a report was written', false); await finish(); }
console.log(`exit code ${out.code}; headline: ${headline(out)}; summary ${JSON.stringify({ unchanged: r.summary.unchanged, inconclusive: r.summary.inconclusive, matched: r.summary.matched })}`);
for (const s of r.scenarios) console.log(`  ${show(s)}${s.reason ? `\n      reason: ${s.reason.slice(0, 150)}` : ''}`);
const by = (operation) => r.scenarios.find((s) => s.source.operation === operation);
const sent = (operation) => (by(operation)?.steps[0]?.baseline?.request?.url ?? '(not sent)').replace(/^https?:\/\/[^/]+/, '');
console.log('');
const message = by('GET /message/{ID}');
check(`two array members: GET /message/{ID} was sent as ${sent('GET /message/{ID}')} to both (an identifier nothing listed), answered 404/404 and counted "unchanged" (${message?.matched}), while GET /messages itself is ${by('GET /messages')?.outcome}:${by('GET /messages')?.reason_code}`,
  sent('GET /message/{ID}') === '/message/string' && message?.outcome === 'unchanged' && message?.matched === 'unexpected_error');
const empty = by('GET /empties/{id}');
check(`an empty collection beside a second array: GET /empties/{id} is not reported as a missing prerequisite; it was sent as ${sent('GET /empties/{id}')} and is ${empty?.outcome}${empty?.reason_code ? `:${empty.reason_code}` : ''} (${empty?.matched ?? '-'})`,
  empty?.reason_code !== 'prerequisite_missing' && sent('GET /empties/{id}') !== '(not sent)');
const article = by('GET /articles/{slug}');
check(`one unrelated empty array: GET /articles/{slug} is withheld as ${article?.reason_code} with "${(article?.reason ?? '').slice(0, 70)}…" although both environments list two articles`,
  article?.reason_code === 'prerequisite_missing' && /lists nothing in either environment/.test(article?.reason ?? ''));
await finish();
