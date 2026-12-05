// Finding: `parity import` writes a credential that travelled in the query string (and in a
// header or a body the importer has no name for) into the scenario file, under a comment that
// says credentials were left out; does not mark the request `credentials: true`; and every
// later run sends the recorded (baseline) key to the candidate as well. Round 2 item 5 was to
// record that a request carried a key "in a header or the query, without keeping the value".
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-03`;
const S = {
  query_access_token: 'QTOKEN-c3c3d4d4e5e5f6f6',
  query_auth: 'QAUTH-a7a7b8b8c9c9d0d0',
  header_x_auth: 'XAUTH-e1e1f2f2a3a3b4b4',
  body_password: 'BODYPASS-c5c5d6d6e7e7f8f8',
  header_authorization: 'HDRBEARER-a9a9b0b0c1c1d2d2',
};

function listen(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const out = handler(req) ?? { json: { ok: true } };
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function parity(args, cwd, extra = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...extra }; // CI is not passed on
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const walk = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(folder, e.name)) : [path.join(folder, e.name)]));
const where = (texts) => Object.fromEntries(Object.entries(S).map(([name, secret]) => [name, Object.entries(texts).filter(([, text]) => text.includes(secret)).map(([w]) => w)]));

let done = null;
for (let attempt = 0; attempt < 8 && !done; attempt++) {
  const [b, c, sink] = [await listen(() => null), await listen(() => null), await listen(() => ({ json: {} }))];
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n`);
  // What a person pastes from a terminal: the baseline's address and the baseline's credentials.
  writeFileSync(path.join(WORK, 'calls.sh'), [
    `curl -H 'Authorization: Bearer ${S.header_authorization}' '${b.url}/api/devices'`,
    `curl '${b.url}/api/positions?access_token=${S.query_access_token}&limit=5'`,
    `curl '${b.url}/api/reports?auth=${S.query_auth}'`,
    `curl -H 'X-Auth: ${S.header_x_auth}' '${b.url}/api/groups'`,
    `curl -X POST -H 'Content-Type: application/json' -d '{"email":"admin@example.com","password":"${S.body_password}"}' '${b.url}/api/session'`,
  ].join('\n') + '\n');
  const imported = await parity(['import', 'calls.sh'], WORK);
  // The same from a browser recording.
  writeFileSync(path.join(WORK, 'rec.har'), JSON.stringify({ log: { entries: [{ request: { method: 'GET', url: `${b.url}/api/har-positions?access_token=${S.query_access_token}`, headers: [{ name: 'Cookie', value: 'sid=whatever' }] }, response: { status: 200, content: { mimeType: 'application/json', text: '{}' } } }] } }));
  const har = await parity(['import', 'rec.har', '--stdout'], WORK);
  const run = await parity(['compare'], WORK);
  const before = sink.seen.length;
  await parity(['upload', '--api-url', sink.url], WORK, { PARITY_TOKEN: 'local-upload-token-000000' });
  const uploaded = sink.seen.slice(before).map((r) => r.body).join('');
  const candidateSaw = c.seen.map((r) => `${r.method} ${r.url}${r.headers['x-auth'] ? ` [x-auth: ${r.headers['x-auth']}]` : ''}${r.body ? ` ${r.body}` : ''}`);
  await Promise.all([b.close(), c.close(), sink.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out) || !uploaded) { await sleep(10000); continue; }
  done = { imported, har, run, uploaded, candidateSaw, baselineUrl: b.url };
}
if (!done) { console.log('could not get a run through (no free local ports)'); process.exit(2); }

console.log('-- `parity import calls.sh` printed:');
console.log(done.imported.out.trimEnd());
const written = walk(WORK).filter((f) => /\.ya?ml$/.test(f) && !f.endsWith('parity.yaml'));
const file = readFileSync(written[0], 'utf8');
console.log(`\n-- ${path.relative(WORK, written[0])} (written by the importer), the lines that matter:`);
for (const line of file.split('\n')) if (/^#|access_token|auth|password|credentials|X-Auth/i.test(line)) console.log(`   ${line}`);
console.log(`\n-- \`parity import rec.har --stdout\` printed a query key too: ${done.har.out.includes(S.query_access_token)}`);

const texts = { 'the scenario file the importer wrote': file, 'import terminal output': done.imported.out, 'compare terminal output': done.run.out, 'report.json': readFileSync(path.join(WORK, '.parity/report.json'), 'utf8'), 'upload at the default level': done.uploaded };
console.log('\n-- where each planted credential was found:');
const found = where(texts);
for (const [name, places] of Object.entries(found)) console.log(`   ${name}: ${places.length ? places.join('; ') : 'nowhere'}`);
const marked = /path: \/api\/positions[\s\S]*?(?=\n- name|$)/.exec(file)?.[0].includes('credentials: true') ?? false;
console.log(`\n-- the request that carried ?access_token is marked \`credentials: true\`: ${marked}`);
const crossed = done.candidateSaw.filter((line) => Object.values(S).some((s) => line.includes(s)));
console.log(`-- requests the CANDIDATE received that carry a credential recorded against the baseline: ${crossed.length}`);
for (const line of crossed.slice(0, 4)) console.log(`   ${line}`);

const reproduced = found.query_access_token.includes('the scenario file the importer wrote') && found.query_auth.includes('report.json');
console.log(reproduced ? '\nREPRODUCED: a query-string credential survives the import, is written to a file meant to be committed, and is sent to both environments' : '\nnot reproduced');
process.exit(reproduced ? 0 : 1);
