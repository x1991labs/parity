#!/usr/bin/env node
// `parity import` says it left credentials out, and writes a credential that travels in the query
// string (`?api_key=…`, `?access_token=…`) into the scenario file it generates, in clear. The file
// is headed "Credentials were left out on purpose", is registered as a source, and is what the
// documentation says to commit. No note is printed, and the request is not marked `credentials: true`.
//   crates/parity-engine/src/sources/import.rs:114-123 (`is_credential`) is applied to header names
//   only (:278 HAR, :480-488 and :560 curl); query pairs are copied as they are (:691-696).
//   ROUND2_PLAN.md R5 / owner item 5: record that a request carried a credential "in a header or the
//   query, without the value"; "Ensure credentials remain redacted throughout discovery, execution
//   and reporting."
// Reports and terminal output of the run that follows do redact the value; the leak is the file.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-21');
rmSync(DIR0, { recursive: true, force: true });
mkdirSync(DIR0, { recursive: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const dir = realpathSync(DIR0);
const parity = (args) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const SECRET = 'qs3cr3t-7f3a9c1e5b2d4f60'; // a synthetic value, planted in both environments
const api = () => new Promise((resolve) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const ok = url.pathname === '/orders/42' && [url.searchParams.get('api_key'), url.searchParams.get('access_token')].includes(SECRET);
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { number: 42, status: 'pending' } : { error: 'unauthorized' }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(), await api()];
// What the user has: a curl command and a browser recording, each with the key in the address.
writeFileSync(join(dir, 'calls.sh'), `curl '${a.url}/orders/42?api_key=${SECRET}'\n`);
writeFileSync(join(dir, 'session.har'), JSON.stringify({ log: { version: '1.2', entries: [{
  request: { method: 'GET', url: `${a.url}/orders/42?access_token=${SECRET}&expand=items`, headers: [{ name: 'Accept', value: 'application/json' }], queryString: [{ name: 'access_token', value: SECRET }, { name: 'expand', value: 'items' }] },
  response: { status: 200, headers: [{ name: 'content-type', value: 'application/json' }], content: { mimeType: 'application/json', text: '{"number":42,"status":"pending"}' } },
}] } }));
await parity(['init', '--no-discover', '--baseline', a.url, '--candidate', b.url]);
const curl = await parity(['import', 'calls.sh']);
const har = await parity(['import', 'session.har']);
const compare = await parity(['compare', '--html', 'report.html', '--junit', 'junit.xml', '--summary', 'summary.md']);
a.server.close(); b.server.close();

console.log('$ parity import calls.sh');
console.log(curl.all.trimEnd());
console.log('$ parity import session.har');
console.log(har.all.trimEnd());
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const written = walk(dir).filter((f) => !/calls\.sh$|session\.har$/.test(f)); // everything Parity wrote
const leaking = written.filter((f) => readFileSync(f, 'utf8').includes(SECRET)).map((f) => f.replace(dir + '/', ''));
console.log(`\nfiles written by parity that contain the key: ${JSON.stringify(leaking)}`);
console.log(`files written by parity that do not: ${JSON.stringify(written.filter((f) => !readFileSync(f, 'utf8').includes(SECRET)).map((f) => f.replace(dir + '/', '')))}`);
console.log(`terminal output of import or compare contains the key: ${(curl.all + har.all + compare.all).includes(SECRET)}`);
const yaml = readFileSync(join(dir, 'tests/parity/requests/calls.yaml'), 'utf8');
console.log('\ntests/parity/requests/calls.yaml:');
console.log(yaml.trimEnd().split('\n').map((l) => '  ' + l).join('\n'));
const noted = /credentials were not imported/.test(curl.all + har.all);
console.log(`\nthe import printed a note about credentials: ${noted}; the request is marked \`credentials: true\`: ${/credentials: true/.test(yaml)}`);

// The same for a password in a recorded sign-in request (printed, not written: --stdout).
writeFileSync(join(dir, 'login.sh'), `curl -X POST http://127.0.0.1:9/login -H 'content-type: application/json' -d '{"username":"admin","password":"hunter2-hunter2-hunter2"}'\n`);
const login = await parity(['import', 'login.sh', '--stdout']);
console.log('\n$ parity import login.sh --stdout');
console.log(login.all.trimEnd().split('\n').map((l) => '  ' + l).join('\n'));
const passwordKept = login.all.includes('hunter2-hunter2-hunter2') && /Credentials were left out on purpose/.test(login.all);
console.log(`a recorded password is written under the same heading: ${passwordKept}`);

const ok = passwordKept && leaking.length === 2 && leaking.every((f) => f.startsWith('tests/parity/requests/')) && /Credentials were left out on purpose/.test(yaml) && !noted && !/credentials: true/.test(yaml);
console.log(`reproduced: ${ok}`);
process.exit(ok ? 0 : 1);
