// F12 alone: item 6 fills a path parameter from the member of the same name of a listed item.
// When that member is one the engine itself treats as a secret (`token`), its value becomes a
// path segment of the request, and the address is written in clear in report.json, in the HTML
// report and in what `parity upload` sends.
//
// Written for this record from the first case of the review's
// 01-secret-member-in-request-address.mjs. That script also needs its second case, the
// credential in use surviving percent-encoded (F54), and stops when F54 is fixed. Here the
// value is not a configured credential and has no character that is encoded, so the scrub of
// known credentials and their spellings has nothing to do with it. The two environments are
// identical: no difference is needed for the value to be written.
//
//   control: the list is read and its items carry the member (the baseline served `GET /tokens`).
//   Parts: the value is written in clear in (1) .parity/report.json, (2) `parity report --format
//   html`, (3) the upload at the default disclosure level and (4) the upload at `--upload-data
//   outline`. Whether the value was sent as a path segment is printed and decides nothing: each
//   environment is sent its own value, and the finding is what is written down.
// Exit 0 while the value is in any of the four outputs; exit 1 when it is in none; exit 3 when
// the control does not hold.
import { serve, answer, project, environments, parity, compare, verdict, sent, controls, parts, finish } from '../../lib/isolated.mjs';

const SECRET = 'Zq7hT2mV9xLp4Rw8Kd3Nf6Yb'; // not a configured credential, not a recognised key shape
const tokens = [
  { id: 1, name: 'ci', token: SECRET },
  { id: 2, name: 'ops', token: 'Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8' },
];
const api = (r) => {
  if (r.path === '/tokens') return tokens;
  if (!r.path.startsWith('/tokens/')) return undefined;
  return tokens.find((t) => t.token === decodeURIComponent(r.path.slice('/tokens/'.length))) ?? answer(404, { error: 'no such item' });
};
const [b, c] = [await serve(api), await serve(api)];
const ok = { responses: { 200: { description: 'ok', content: { 'application/json': { schema: {} } } } } };
const dir = project('work', {
  'openapi.json': JSON.stringify({ openapi: '3.0.3', info: { title: 'tokens', version: '1' }, paths: { '/tokens': { get: ok }, '/tokens/{token}': { get: { parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }], ...ok } } } }),
  'parity.yaml': environments(b, c, 'sources:\n  - openapi: ./openapi.json\ngeneration: { variations: [valid], random_valid: 0 }\n'),
});
const count = (text) => text.split(SECRET).length - 1;
const run = await compare(dir, { logs: [b.log, c.log] });
const item = run.report.scenarios.find((s) => s.id === 'openapi:GET /tokens/{token}#valid');
const html = await parity(['report', '--format', 'html'], dir);

// The uploads, captured by a local server standing in for the workspace.
let uploaded = '';
const workspace = await serve((r) => {
  if (r.method !== 'POST' || r.path !== '/api/v1/ingest') return undefined;
  uploaded = r.body;
  return { run: { url: 'http://127.0.0.1/local' } };
});
const upload = async (args) => {
  uploaded = '';
  const out = await parity(['upload', '--api-url', workspace.url, ...args], dir, { PARITY_TOKEN: 'local-capture-only' });
  return { code: out.code, bytes: uploaded.length, occurrences: count(uploaded) };
};
const byDefault = await upload([]);
const outline = await upload(['--upload-data', 'outline']);

const asked = [...b.log, ...c.log].filter((line) => line.includes(SECRET));
console.log(`item read: ${verdict(item)}; sent to the baseline: ${sent(item, 'baseline')}`);
console.log(`requests the two servers received with the value in the address: ${asked.length}`);
console.log(`occurrences in .parity/report.json: ${count(run.text)}`);
console.log(`occurrences in \`parity report --format html\` (exit ${html.code}): ${count(html.stdout)}`);
console.log(`\`parity upload\`: exit ${byDefault.code}, ${byDefault.bytes} bytes, occurrences ${byDefault.occurrences}`);
console.log(`\`parity upload --upload-data outline\`: exit ${outline.code}, ${outline.bytes} bytes, occurrences ${outline.occurrences}`);
console.log('');
const control = controls([['the list was read and carries the member `token`', b.log.includes('GET /tokens')]]);
const any = parts([
  ['the secret-named member is in clear in .parity/report.json', count(run.text) > 0],
  ['it is in clear in the HTML report', count(html.stdout) > 0],
  ['it is in clear in the upload at the default disclosure level', byDefault.occurrences > 0],
  ['it is in clear in the upload at `outline`, which carries "no returned values at all"', outline.occurrences > 0],
]);
finish(control && any, control);
