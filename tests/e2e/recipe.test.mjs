// Exercise the public command with a recipe originally learned on native PocketBase.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute } from '../differential/lib/engine.mjs';

const fixture = fileURLToPath(new URL('../recipe-slice/evidence/checkout.recipe.json', import.meta.url));
const binary = process.env.PARITY_BIN || fileURLToPath(new URL('../../target/debug/parity', import.meta.url));

async function copies(t, config = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'parity-proof-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  let candidateRequests = 0;
  const urls = {};
  for (const side of ['baseline', 'candidate']) {
    let subject;
    const selected = { collectionName: 'parity_equipment', id: 'pxactiveequip01', code: 'STUDIO-7', active: true };
    const server = createServer(async (req, res) => {
      if (side === 'candidate') candidateRequests++;
      requests.push([side, req.method, req.url]);
      const route = new URL(req.url, 'http://fixture.invalid').pathname;
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (config.auth && req.headers.authorization !== 'Bearer ' + side + '-fixture-credential') {
        return send(401, {});
      }
      if (config.standIn) return send(200, {});
      if (config.httpError) return send(config.httpError, {});
      if (route.endsWith('/parity_equipment/records'))
        return send(200, { page: 1, totalItems: 1, totalPages: 1, items: [selected] });
      if (route.endsWith('/' + selected.id)) return send(200, selected);
      if (req.method === 'POST' || req.method === 'PATCH') {
        let raw = '';
        for await (const piece of req) raw += piece;
        subject = { ...subject, ...JSON.parse(raw), collectionName: 'parity_checkouts' };
        return send(200, subject);
      }
      if (!subject) return send(404, { status: 404, message: 'Record absent' });
      if (config.wrongSubject && subject.status === 'checked_out') {
        return send(200, { ...subject, id: 'differentrow001', expand: { equipment: selected } });
      }
      return send(200, { ...subject, expand: { equipment: selected } });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    urls[side] = { url: 'http://127.0.0.1:' + server.address().port, allow_mutations: config.allow !== false };
  }
  if (config.auth) {
    for (const [side, env] of Object.entries(urls)) env.auth = { bearer: side + '-fixture-credential' };
  }
  await writeFile(
    path.join(dir, 'parity.yaml'),
    JSON.stringify({ version: 1, environments: urls, generation: { methods: config.methods } }),
  );
  return {
    dir,
    requests,
    candidateRequests: () => candidateRequests,
    run: (artifact = fixture) => execute(binary, ['recipe', 'compare', '--recipe', artifact, '--json'], dir),
  };
}

test('equal 200 responses for a different subject cannot earn a workflow verdict', async (t) => {
  const api = await copies(t, { wrongSubject: true });
  const result = await api.run();
  assert.equal(result.code, 4);
  const report = JSON.parse(result.stdout);
  assert.equal(report.outcome, 'inconclusive');
  assert.equal(report.baseline.stopped.stage, 'read_after');
  assert.equal(report.baseline.receipts.at(-1).status, 200);
  assert.equal(report.candidate, null);
  assert.equal(api.candidateRequests(), 0);
});

test('an empty JSON object and unavailable service have distinct outcomes', async (t) => {
  for (const [config, code, outcome] of [
    [{ standIn: true }, 4, 'inconclusive'],
    [{ httpError: 503 }, 2, 'infrastructure_error'],
    [{ httpError: 500 }, 4, 'inconclusive'],
  ]) {
    const api = await copies(t, config);
    const result = await api.run();
    assert.equal(result.code, code);
    assert.equal(JSON.parse(result.stdout).outcome, outcome);
    assert.equal(api.requests.length, 1);
  }
});

test('disabled writes and a modified frozen contract stop before any requests', async (t) => {
  const denied = await copies(t, { allow: false });
  assert.equal((await denied.run()).code, 3);
  assert.equal(denied.requests.length, 0);
  const readOnly = await copies(t, { methods: ['GET'] });
  assert.equal((await readOnly.run()).code, 3);
  assert.equal(readOnly.requests.length, 0);
  const allowed = await copies(t);
  const recipe = JSON.parse(await readFile(fixture));
  recipe.plan.to = 'unexpected';
  const file = path.join(allowed.dir, 'edited.json');
  await writeFile(file, JSON.stringify(recipe));
  assert.equal((await allowed.run(file)).code, 3);
  assert.equal(allowed.requests.length, 0);
});

test('frozen replay uses each side’s own credential and keeps it out of the report', async (t) => {
  const api = await copies(t, { auth: true });
  const result = await api.run();
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).outcome, 'equivalent');
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-credential/);
});
