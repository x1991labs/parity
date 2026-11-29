#!/usr/bin/env node
// Round 2 item 4 (owner: "Show the original and resolved requests in the report."): when a request
// that names the baseline's identifier is resolved for the candidate, the JSON report records it
// (`written`, `resolved` on the candidate's request), and nothing a person reads does.
//   crates/parity-cli/src/ui.rs:203-207: the terminal prints one request line per step, taken from
//   the BASELINE's record, as "step N · name · METHOD path".
//   crates/parity-engine/src/report.html:136-137: the HTML report shows one request per step,
//   `st.baseline.request || st.candidate.request`, i.e. the baseline's address.
//   crates/parity-engine/src/render.rs: no reference to `written` or `resolved` (Markdown, JUnit).
// So a difference is displayed under an address the candidate was never sent.
// Deterministic servers; the candidate's board "Launch" carries a planted difference so that the
// step is printed.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-16');
rmSync(DIR0, { recursive: true, force: true });
mkdirSync(join(DIR0, 'flows'), { recursive: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const dir = realpathSync(DIR0);
const parity = (args) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const B = ['1918620227105457158', '1918620227382281224'];
const C = ['2044731338216568269', '2044731338493392335'];
const api = (ids, candidate) => new Promise((resolve) => {
  const board = (i) => ({ id: ids[i], name: ['Launch', 'Backlog'][i], columns: candidate && i === 0 ? 2 : 3 });
  const server = createServer((req, res) => {
    const i = [0, 1].find((k) => req.url === `/api/boards/${ids[k]}`);
    const body = req.url === '/api/boards' ? { items: [0, 1].map(board) } : req.url === '/api/version' ? { version: '1.4.2' } : i !== undefined ? { item: board(i) } : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { code: 'E_NOT_FOUND' }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(B, false), await api(C, true)];
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - workflows: ./flows/\nidentity:\n  resources:\n    - { name: boards, request: GET /api/boards, key: [name] }\n`);
// Written by hand against the baseline, as a recorded or copied request is.
writeFileSync(join(dir, 'flows/launch.yaml'), `name: Launch board\nsteps:\n  - id: version\n    name: Version\n    request: GET /api/version\n  - id: read\n    name: Read the Launch board\n    request: GET /api/boards/${B[0]}\n`);
const run = await parity(['compare', '--html', 'report.html']);
const verbose = await parity(['compare', '-v']);
const markdown = await parity(['report', '--format', 'markdown']);
a.server.close(); b.server.close();
const report = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const step = report.scenarios[0].steps.find((s) => s.id === 'read');
console.log(run.all.split('\n').filter((l) => l.trim()).slice(3, 8).join('\n'));
console.log('\nJSON report, candidate request of that step:');
console.log(`  url      ${step.candidate.request.url}`);
console.log(`  written  ${step.candidate.request.written}`);
console.log(`  resolved ${JSON.stringify(step.candidate.request.resolved)}`);
const sentTo = `/api/boards/${C[0]}`;
const mentions = (text) => text.includes(sentTo) || /resolved|as written|was sent|asked for/i.test(text);
const html = readFileSync(join(dir, 'report.html'), 'utf8');
const script = html.slice(html.indexOf('(function'), html.lastIndexOf('</script>'));
console.log(`\nthe address the candidate was actually sent (${sentTo}), or any word about resolution:`);
console.log(`  terminal: ${mentions(run.all)}   terminal -v: ${mentions(verbose.all)}   markdown: ${mentions(markdown.all)}`);
console.log(`  HTML renderer refers to \`written\` or \`resolved\` of a request: ${/\.written|\.resolved\b/.test(script)}`);
const shownLine = run.all.split('\n').find((l) => /step 2/.test(l))?.trim();
console.log(`  the terminal's line for the step: "${shownLine}"`);
const ok = step.candidate.request.written?.includes(B[0]) && step.candidate.request.url.includes(C[0]) && step.candidate.request.resolved.length === 1
  && !mentions(run.all) && !mentions(verbose.all) && !mentions(markdown.all) && !/\.written|\.resolved\b/.test(script) && (shownLine ?? '').includes(B[0]);
console.log(`\nreproduced: ${Boolean(ok)}`);
process.exit(ok ? 0 : 1);
