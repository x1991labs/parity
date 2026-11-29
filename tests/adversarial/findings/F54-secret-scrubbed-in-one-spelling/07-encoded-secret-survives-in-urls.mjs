// Finding: a secret the run knows (substituted from `${ENV}`) is scrubbed as a literal only. When
// it holds a character a URL escapes (`+`, `/`, `=`, a space: any base64 key), the recorded
// request URL holds its percent-encoded form, which the scrub does not match: the report, every
// rendering of it and the upload at every level carry the key, one `decodeURIComponent` away.
// It needs the key to travel in the path, or under a query name the redactor has no entry for
// (`auth`, `code`, `appid`, `sid`, `pwd`, …). Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-07`;
const QUERY_KEY = 'Qk+b64/9fA3x==Zm9vYmFy0123';
const PATH_KEY = 'Hk/7d+Pq=ZXhhbXBsZQ4567';
const PLAIN_KEY = 'PLAINKEY-0123456789abcdef';

function listen() {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function sink() {
  const bodies = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => { bodies.push(body); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, bodies, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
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

let done = null;
for (let attempt = 0; attempt < 8 && !done; attempt++) {
  const [b, c, up] = [await listen(), await listen(), await sink()];
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  const environment = (url) => `{ url: "${url}", query: { auth: "\${QUERY_KEY}", sid: "\${PLAIN_KEY}" }, variables: { hook: "\${PATH_KEY}" } }`;
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: ${environment(b.url)}\n  candidate: ${environment(c.url)}\nsources:\n  - requests:\n      - { name: deliveries, path: "/hooks/{{hook}}/deliveries" }\n`);
  const run = await parity(['compare', '--html', 'report.html'], WORK, { QUERY_KEY, PATH_KEY, PLAIN_KEY });
  await parity(['upload', '--api-url', up.url, '--upload-data', 'outline'], WORK, { PARITY_TOKEN: 'local-upload-token-000000' });
  const uploaded = up.bodies.join('');
  await Promise.all([b.close(), c.close(), up.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out) || !uploaded) { await sleep(10000); continue; }
  done = { run, uploaded };
}
if (!done) { console.log('could not get a run through (no free local ports)'); process.exit(2); }

const json = readFileSync(path.join(WORK, '.parity/report.json'), 'utf8');
const report = JSON.parse(json);
const url = report.scenarios[0].steps[0].baseline.request.url;
console.log(`compare exit ${done.run.code}`);
console.log(`recorded request URL: ${url}`);
const parsed = new URL(url);
const fromQuery = parsed.searchParams.get('auth');
const fromPath = decodeURIComponent(parsed.pathname.split('/')[2]);
console.log(`decoded query value of \`auth\`:  ${fromQuery}   (the planted key: ${fromQuery === QUERY_KEY})`);
console.log(`decoded path segment:          ${fromPath}   (the planted key: ${fromPath === PATH_KEY})`);
console.log(`the key without such characters, under \`sid\`: ${parsed.searchParams.get('sid')}`);
const encoded = encodeURIComponent(QUERY_KEY);
const places = { 'report.json': json, 'report.html': readFileSync(path.join(WORK, 'report.html'), 'utf8'), 'upload at `outline`': done.uploaded };
for (const [where, text] of Object.entries(places)) console.log(`   ${where}: literal key ${text.includes(QUERY_KEY) ? 'present' : 'absent'}, encoded key (${encoded}) ${text.includes(encoded) ? 'PRESENT' : 'absent'}`);

// The other direction: a password written percent-encoded in the environment URL (the only way
// to write one that holds `/`, `#`, `?` or `@`). The spelling in the URL is what gets registered;
// the decoded password, which is what is sent, is not, so an answer that quotes it is recorded as is.
const DECODED = 'p@ss/w0rd-SECRET-123456';
const ENCODED = 'p%40ss%2Fw0rd-SECRET-123456';
function echo() {
  const server = createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    const basic = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString() : '(none)';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ user: basic.split(':')[0], debug: `signed in with ${basic}` }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
let second = null;
for (let attempt = 0; attempt < 8 && second === null; attempt++) {
  const [b, c] = [await echo(), await echo()];
  const dir = `${WORK}-userinfo`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "http://ci:\${STAGING_PASSWORD}@127.0.0.1:${b.port}" }\n  candidate: { url: "http://ci:\${STAGING_PASSWORD}@127.0.0.1:${c.port}" }\nsources:\n  - requests:\n      - { name: whoami, path: /whoami }\nreport: { include_unchanged_bodies: true }\n`);
  const run = await parity(['compare'], dir, { STAGING_PASSWORD: ENCODED });
  await Promise.all([b.close(), c.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out)) { await sleep(10000); continue; }
  const text = readFileSync(path.join(dir, '.parity/report.json'), 'utf8');
  const body = JSON.parse(text).scenarios[0].steps[0].baseline.response.body;
  console.log(`\nURL userinfo written as ci:${ENCODED}; the recorded answer: ${JSON.stringify(body)}`);
  second = text.includes(DECODED);
}
console.log(`the password as sent (${DECODED}) is in report.json: ${second}`);
const reproduced = fromQuery === QUERY_KEY && fromPath === PATH_KEY && done.uploaded.includes(encoded);
console.log(reproduced ? 'REPRODUCED: a known secret is in the report and the upload in percent-encoded form' : 'not reproduced');
process.exit(reproduced ? 0 : 1);
