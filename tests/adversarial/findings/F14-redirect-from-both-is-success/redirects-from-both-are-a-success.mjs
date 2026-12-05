// F14 alone: when both environments answer a compared step with a 3xx, the scenario is
// `unchanged` with `matched: success`, and a run made only of such answers passes.
//
// Written for this record beside the review's 01-redirect-to-sign-in.mjs, whose exit code also
// needs F07 (the credential check reporting "accepted" on a 302). That script stopped when the
// credential check was changed, with every redirect still compared as a success.
//
// Both environments send every request to their sign-in page (302, `Location: /login`). No
// credentials are configured and the description declares no security, so the credential check
// has nothing to say and nothing here depends on it. The scenarios come from a description that
// promises 200 with JSON, from a recording, from cURL commands and from a request file.
//   controls: in every source, every scenario was run and every step was answered 302 by both
//             environments (the answers reached the comparison); and 200 against 302 is a change
//             (the status is compared).
//   Parts, for each source: (1) scenarios answered 302 by both are `unchanged` with
//          `matched: success`; (2) the run made only of such answers ends with exit code 0 and
//          verdict pass.
// Exit 0 while any part holds for any source; exit 1 when none does; exit 3 when a control does
// not hold.
import { serve, answer, project, environments, compare, verdict, controls, parts, finish } from '../../lib/isolated.mjs';

const wall = () => serve(() => answer(302, '', 'text/html; charset=utf-8', { location: '/login' }));
const item = { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } };
const json = (schema) => ({ description: 'ok', content: { 'application/json': { schema } } });
const description = JSON.stringify({
  openapi: '3.0.3', info: { title: 't', version: '1' },
  paths: {
    '/users': { get: { responses: { 200: json({ type: 'array', items: item }) } } },
    '/users/{id}': { get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: json(item) } } },
    '/orders': { get: { responses: { 200: json({ type: 'array', items: item }) } } },
  },
});
const paths = ['/users', '/users/1', '/orders'];
const sources = {
  description: [{ 'openapi.json': description }, 'openapi: ./openapi.json'],
  recording: [{ 'session.har': JSON.stringify({ log: { version: '1.2', entries: paths.map((p) => ({ request: { method: 'GET', url: `http://api.example.test${p}`, headers: [] }, response: { status: 200, content: { mimeType: 'application/json', text: '{"ok":true}' } } })) } }) }, 'har: ./session.har'],
  curl: [{ 'calls.sh': paths.map((p) => `curl -s http://api.example.test${p}`).join('\n') + '\n' }, 'curl: ./calls.sh'],
  requests: [{ 'calls.yaml': `requests:\n${paths.map((p) => `  - { name: "GET ${p}", path: ${p} }`).join('\n')}\n` }, 'requests: ./calls.yaml'],
};

const statuses = (s) => (s.steps ?? []).flatMap((step) => [step.baseline?.response?.status, step.candidate?.response?.status]);
const redirected = (s) => statuses(s).length > 0 && statuses(s).every((status) => status === 302);
const held = [];
const found = [];
for (const [name, [files, source]] of Object.entries(sources)) {
  const [b, c] = [await wall(), await wall()];
  const dir = project(`redirects-${name}`, { ...files, 'parity.yaml': environments(b, c, `sources:\n  - ${source}\n`) });
  const run = await compare(dir);
  const scenarios = run.report.scenarios;
  console.log(`${name}: exit code ${run.code}, verdict ${run.report.policy.verdict}, ${scenarios.length} scenarios, matched ${JSON.stringify(run.report.summary.matched)}`);
  for (const s of scenarios.slice(0, 3)) console.log(`    ${s.name}: ${verdict(s)}; answers ${statuses(s).join('/') || 'none'}`);
  const reached = scenarios.length > 0 && scenarios.every(redirected) && !run.report.preflight;
  held.push([`${name}: every one of the ${scenarios.length} scenarios was answered 302 by both environments, and nothing stopped the run`, reached]);
  const success = scenarios.filter((s) => redirected(s) && s.outcome === 'unchanged' && s.matched === 'success');
  found.push([`${name}: (1) ${success.length} of ${scenarios.length} scenarios answered 302 by both are "unchanged" with "matched: success"`, reached && success.length > 0]);
  found.push([`${name}: (2) the run, in which every answer was a redirect to the sign-in page, ends with exit code ${run.code} and verdict ${run.report.policy.verdict}`, reached && run.code === 0 && run.report.policy.verdict === 'pass']);
}

// The status is compared: a candidate that answers where the baseline redirects is a change.
{
  const b = await wall();
  const c = await serve(({ path }) => (path === '/users/1' ? { id: 1, name: 'first' } : [{ id: 1, name: 'first' }]));
  const dir = project('redirects-against-answers', { 'calls.yaml': sources.requests[0]['calls.yaml'], 'parity.yaml': environments(b, c, 'sources:\n  - requests: ./calls.yaml\n') });
  const run = await compare(dir);
  const changed = run.report.scenarios.filter((s) => s.outcome === 'changed').length;
  console.log(`302 against 200: exit code ${run.code}, ${changed} of ${run.report.scenarios.length} scenarios changed`);
  held.push([`302 from the baseline against 200 from the candidate is a change (${changed} of ${run.report.scenarios.length} scenarios)`, changed === run.report.scenarios.length && changed > 0]);
}

console.log('');
const judged = controls(held);
const reproduced = parts(found);
finish(judged && reproduced, judged);
