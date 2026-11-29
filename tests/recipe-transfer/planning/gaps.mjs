import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execute } from '../../differential/lib/engine.mjs';

const [old, exe, out] = process.argv.slice(2);
assert(out, 'usage: node gaps.mjs 00FD508_BINARY CURRENT_BINARY OUTPUT.json');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const schedule = {
  count: ['stable', 'stable', 'off-by-one', 'missing', 'activation'],
  calendar: ['stable', 'off-by-one'],
  clock: ['stable', 'offset', 'later', 'coarse'],
};
async function native(name) {
  let row, mode, reads, seed, actionCorrect, writes, finalRead;
  const startVal = { count: 9, calendar: '2030-08-02', clock: '2030-09-10T10:00:00Z' }[name];
  const endVal = { count: 13, calendar: '2030-08-09', clock: '2030-09-10T10:01:00Z' }[name];
  const altVal = { count: 12, calendar: '2030-08-08', clock: '2030-09-10T10:02:00Z' }[name];
  const reset = (m, n) => {
    mode = m;
    seed = n;
    row = null;
    reads = 0;
    actionCorrect = false;
    writes = 0;
    finalRead = false;
  };
  const show = () => ({ ...row, reads });
  function exchange(method, uri, input) {
    if (uri === '/items') {
      if (method === 'GET') return [200, row ? [show()] : []];
      if (method === 'POST' && !row) {
        row = {
          id: input.id ?? 'gap-subject-' + seed,
          label: input.label,
          active: false,
          value: mode === 'offset' ? '2030-09-11T10:00:00Z' : startVal,
        };
        return [201, show()];
      }
      return [409, {}];
    }
    if (!row || uri !== '/items/' + row.id) return [404, { reason: 'missing' }];
    if (method === 'GET') {
      reads++;
      if (writes) finalRead = true;
      return [200, show()];
    }
    if (method === 'PATCH' && input.active === true && !writes) {
      writes++;
      row.active = true;
      row.value =
        name === 'count'
          ? row.value + 4
          : name === 'calendar'
            ? new Date(Date.parse(row.value) + 7 * 86400000).toISOString().slice(0, 10)
            : mode === 'offset'
              ? '2030-09-11T10:01:00Z'
              : endVal;
      actionCorrect = row.active && (mode === 'offset' || row.value === endVal);
      const ack = show();
      if (mode === 'later' || mode === 'off-by-one') row.value = altVal;
      if (mode === 'missing') delete row.value;
      if (mode === 'coarse') row.value = startVal;
      if (mode === 'activation') {
        row.active = false;
        row.value = altVal;
      }
      return [200, ack];
    }
    return [422, {}];
  }
  const server = createServer(async (req, res) => {
    const buf = [];
    for await (const chunk of req) buf.push(chunk);
    const txt = Buffer.concat(buf).toString();
    const [status, data] = exchange(req.method, req.url, txt ? JSON.parse(txt) : null);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  reset('stable', 10);
  return {
    url,
    reset,
    oracle: () => ({ actionCorrect, finalRead, writes, row }),
    async record() {
      reset('stable', 10);
      const entries = [];
      async function call(method, uri, body) {
        const r = await fetch(url + uri, {
          method,
          headers: { 'content-type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        });
        assert(r.ok);
        const t = await r.text();
        entries.push({
          request: {
            method,
            url: 'http://synthetic.example' + uri,
            headers: [],
            ...(body ? { postData: { text: JSON.stringify(body) } } : {}),
          },
          response: { status: r.status, headers: [], content: { text: t } },
        });
        return JSON.parse(t);
      }
      const first = await call('POST', '/items', { label: 'Activation marker' });
      const item = '/items/' + first.id;
      await call('GET', item);
      await call('PATCH', item, { active: true });
      await call('GET', item);
      return { log: { version: '1.2', entries } };
    },
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
const scratch = await mkdtemp(path.join(tmpdir(), 'observed-gaps-'));
const output = { protocol: sha(await readFile(new URL('GAPS-PROTOCOL.md', import.meta.url))), runs: [] };
try {
  for (const [app, trials] of Object.entries(schedule)) {
    const [a, b] = await Promise.all([native(app), native(app)]);
    try {
      const har = JSON.stringify(await a.record());
      await writeFile(path.join(scratch, 's.har'), har);
      await writeFile(
        path.join(scratch, 'parity.yaml'),
        JSON.stringify({
          version: 1,
          environments: {
            baseline: { url: a.url, allow_mutations: true },
            candidate: { url: b.url, allow_mutations: true },
          },
        }),
      );
      for (const [arm, binary] of [
        ['released', old],
        ['ordinary', exe],
        ['strict', exe],
      ]) {
        const recipe = app + '-' + arm + '.json';
        a.reset('stable', 46);
        b.reset('stable', 89);
        const learn = await execute(
          path.resolve(binary),
          ['recipe', 'learn', '--recording', 's.har', '--recipe', recipe],
          scratch,
        );
        assert.equal(learn.code, 0, learn.stderr);
        for (const [i, mode] of trials.entries()) {
          a.reset('stable', 104 + i);
          b.reset(mode, 209 + i);
          const r = await execute(
            path.resolve(binary),
            ['recipe', 'compare', '--recipe', recipe, '--json', ...(arm === 'strict' ? ['--strict-observations'] : [])],
            scratch,
          );
          const report = JSON.parse(r.stdout);
          assert(a.oracle().actionCorrect && b.oracle().actionCorrect && a.oracle().finalRead && b.oracle().finalRead);
          output.runs.push({
            app,
            mode,
            arm,
            hash: sha(await readFile(binary)),
            har: sha(har),
            exit: r.code,
            outcome: report.outcome,
            scope: report.unverified_observations ?? null,
            differences: report.differences,
            baseline: a.oracle(),
            candidate: b.oracle(),
          });
        }
      }
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  }
  output.summary = {};
  for (const arm of ['released', 'ordinary', 'strict']) {
    const cases = output.runs.filter((r) => r.arm === arm);
    const clean = cases.filter((r) => ['stable', 'offset', 'later', 'coarse'].includes(r.mode));
    const faults = cases.filter((r) => !clean.includes(r));
    output.summary[arm] = {
      clean: clean.length,
      cleanAlerts: clean.filter((r) => r.exit === 1).length,
      cleanNonzero: clean.filter((r) => r.exit !== 0).length,
      faults: faults.length,
      qualified: faults.filter((r) => r.exit === 1 && r.differences.some((d) => d.field === '/active' && d.step === 4))
        .length,
      namedUncontractedFaults: faults.filter((r) =>
        r.scope?.some((s) => s.field === '/value' && s.step === 4 && s.status === 'candidate_endpoint_diverged'),
      ).length,
      inconclusiveFaults: faults.filter((r) => r.exit === 4).length,
    };
  }
  await writeFile(out, JSON.stringify(output, null, 2) + '\n');
  console.log(output.summary);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
