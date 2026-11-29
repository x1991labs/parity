/** Ingestion, project tokens and run artifacts (chunking, encryption at rest, blob stores). */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { setBlobStoreForTests, type BlobStore } from '../src/server/adapters/blob/index.ts';
import { createPostgresBlobStore } from '../src/server/adapters/blob/postgres.ts';
import { createR2BlobStore } from '../src/server/adapters/blob/r2.ts';
import { BlobStoreError } from '../src/server/adapters/blob/types.ts';
import { chunkKey, drainBlobPurgeQueue, packArtifacts } from '../src/server/artifacts.ts';
import { flushBackground } from '../src/server/background.ts';
import { dataKey, decryptJson, encryptJson } from '../src/server/crypto.ts';
import { query } from '../src/server/db.ts';
import { config } from '../src/server/env.ts';
import { canonicalJson, ingestReport, scrubCredentialShapes, stripUrlCredentials } from '../src/server/ingest.ts';
import { authenticateToken } from '../src/server/tokens.ts';
import {
  actor,
  auditActions,
  call,
  createProject,
  createToken,
  difference,
  ingest,
  makeReport,
  resetDb,
  scenario,
  setPlan,
  shutdown,
  step,
  workspace,
} from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const MARKER = 'PLAINTEXT-MARKER-7f3a9c';
const count = async (table: string): Promise<number> => (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`))[0]!.n;

/** An S3-compatible server in memory, behind an injected fetch. */
function fakeS3() {
  const objects = new Map<string, Uint8Array>();
  const requests: { method: string; url: string; headers: Headers }[] = [];
  const state = { failPutAfter: Infinity, puts: 0, failDeletes: false };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const key = new URL(req.url).pathname;
    if (req.method === 'PUT') {
      if (++state.puts > state.failPutAfter) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
      objects.set(key, new Uint8Array(await req.arrayBuffer()));
      return new Response(null, { status: 200 });
    }
    if (req.method === 'GET') {
      const value = objects.get(key);
      return value ? new Response(value as BodyInit, { status: 200 }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    }
    if (req.method === 'DELETE') {
      if (state.failDeletes) return new Response('nope', { status: 503 });
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  }) as typeof fetch;
  const store = createR2BlobStore({ accountId: 'acct123', accessKeyId: 'AKIATEST', secretAccessKey: 'secret-value', bucket: 'parity-artifacts', fetch: fetchImpl });
  return { objects, requests, state, store };
}

describe('project tokens', () => {
  test('created once, stored as a hash, listed without the secret', async () => {
    const { admin, project } = await workspace();
    const res = await call('POST', `/api/orgs/${admin.orgId}/projects/${project.id}/tokens`, { cookie: admin.cookie, body: { name: 'github' } });
    expect(res.status).toBe(201);
    expect(res.body.secret).toMatch(/^pty_[A-Za-z0-9_-]{43}$/);
    expect(res.body.token).toMatchObject({ name: 'github', scope: 'ingest', prefix: res.body.secret.slice(0, 8), last_used_at: null, revoked_at: null });
    const rows = await query<Record<string, unknown>>('SELECT * FROM parity.project_tokens WHERE id = $1', [res.body.token.id]);
    expect(JSON.stringify(rows)).not.toContain(res.body.secret);
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    const list = await call('GET', `/api/orgs/${admin.orgId}/projects/${project.id}/tokens`, { cookie: admin.cookie });
    expect(list.body.tokens).toHaveLength(2);
    expect(JSON.stringify(list.body)).not.toContain(res.body.secret.slice(8));
  });

  test('a token only ever writes to its own project', async () => {
    const { admin, project, token } = await workspace();
    const other = await createProject(admin, 'other-api');
    const res = await ingest(token.secret, makeReport());
    expect(res.status).toBe(201);
    expect(await query('SELECT project_id FROM parity.runs')).toEqual([{ project_id: project.id }]);
    const runs = await call('GET', `/api/orgs/${admin.orgId}/projects/${other.id}/runs`, { cookie: admin.cookie });
    expect(runs.body.runs).toHaveLength(0);
    // The token id of one project cannot be revoked through another project.
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/projects/${other.id}/tokens/${token.id}`, { cookie: admin.cookie })).status).toBe(404);
    expect((await ingest(token.secret, makeReport())).status).toBe(201);
  });

  test('revocation is immediate and idempotent; last_used_at is recorded', async () => {
    const { admin, project, token } = await workspace();
    expect((await ingest(token.secret, makeReport())).status).toBe(201);
    const used = await call('GET', `/api/orgs/${admin.orgId}/projects/${project.id}/tokens`, { cookie: admin.cookie });
    expect(used.body.tokens[0].last_used_at).not.toBeNull();
    const revoked = await call('DELETE', `/api/orgs/${admin.orgId}/projects/${project.id}/tokens/${token.id}`, { cookie: admin.cookie });
    expect(revoked.body.token.revoked_at).not.toBeNull();
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/projects/${project.id}/tokens/${token.id}`, { cookie: admin.cookie })).status).toBe(200);
    const res = await ingest(token.secret, makeReport());
    expect(res.status).toBe(401);
    expect((await auditActions(admin.orgId)).filter((a) => a.startsWith('token.'))).toEqual(['token.create', 'token.revoke']);
  });

  test('missing, malformed and unknown credentials are 401', async () => {
    await workspace();
    for (const secret of [null, 'nope', 'pty_' + 'A'.repeat(43), 'pty_' + 'x'.repeat(300)]) {
      expect((await ingest(secret, makeReport())).status).toBe(401);
    }
    expect((await ingest(null, makeReport(), { headers: { authorization: 'Basic abc' } })).status).toBe(401);
    expect(await count('parity.runs')).toBe(0);
  });
});

describe('ingest', () => {
  test('happy path: 201, run URL, light rows, audit entry', async () => {
    const { admin, project, token } = await workspace();
    const report = makeReport();
    const res = await ingest(token.secret, report);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ run: { id: expect.stringMatching(/^run_[0-9a-f]{16}$/), url: `http://localhost:3000/app/projects/shop-api/runs/${res.body.run.id}` }, duplicate: false });
    expect(res.headers.get('cache-control')).toBe('no-store');
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    expect(detail.body.run).toMatchObject({
      report_run_id: report.run.id,
      verdict: 'fail',
      exit_code: 1,
      seed: 42,
      baseline: { url: 'https://baseline.example.test', revision: 'base-1' },
      candidate: { revision: 'cand-1' },
      pull_request: 7,
      repository: 'x1991labs/parity',
      config_fingerprint: 'cfg-aaaa',
      summary: { total: 2, changed: 1, differences: 2 },
    });
    expect(detail.body.project).toMatchObject({ id: project.id, slug: 'shop-api' });
    expect(detail.body.scenarios.map((s: any) => [s.scenario_id, s.outcome, s.difference_count, s.review?.unreviewed ?? null])).toEqual([
      ['get-order', 'changed', 2, 2],
      ['list-orders', 'unchanged', 0, null],
    ]);
    expect(detail.body.policy.verdict).toBe('fail');
    expect(await auditActions(admin.orgId)).toContain('ingest.run');
  });

  test('same body again → 200 duplicate; key order and whitespace do not matter', async () => {
    const { token } = await workspace();
    const report = makeReport();
    const first = await ingest(token.secret, report);
    const again = await ingest(token.secret, report);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ run: first.body.run, duplicate: true });
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(report).reverse()), null, 2);
    const third = await ingest(token.secret, reordered, { headers: { 'content-type': 'application/json' } });
    expect(third.status).toBe(200);
    expect(third.body.duplicate).toBe(true);
    expect(await count('parity.runs')).toBe(1);
    expect(await count('parity.blobs')).toBe(1);
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
  });

  test('same run id with a different body → 409 run_conflict, nothing overwritten', async () => {
    const { token } = await workspace();
    const report = makeReport();
    const first = await ingest(token.secret, report);
    const changed = { ...report, summary: { ...report.summary, requests: 999 } };
    const res = await ingest(token.secret, changed);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('run_conflict');
    expect(await query('SELECT id, requests FROM parity.runs')).toEqual([{ id: first.body.run.id, requests: 4 }]);
    expect(await count('parity.blobs')).toBe(1);
  });

  test('two concurrent posts of the same report create exactly one run', async () => {
    const { token } = await workspace();
    const report = makeReport();
    const results = await Promise.all(Array.from({ length: 6 }, () => ingest(token.secret, report)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.body.run.id)).size).toBe(1);
    expect(await count('parity.runs')).toBe(1);
    expect(await count('parity.scenarios')).toBe(2);
    // The losers' artifacts were removed again.
    await flushBackground();
    expect(await count('parity.blobs')).toBe(1);
    expect(await count('parity.blob_purge_queue')).toBe(0);
  });

  test('the same run id in two projects is two runs', async () => {
    const a = await workspace();
    const b = await workspace();
    const report = makeReport();
    expect((await ingest(a.token.secret, report)).status).toBe(201);
    expect((await ingest(b.token.secret, report)).status).toBe(201);
    expect(await count('parity.runs')).toBe(2);
  });

  test('413: the body limit is enforced on the stream, with or without Content-Length', async () => {
    const { token } = await workspace();
    process.env.PARITY_INGEST_MAX_BODY_BYTES = '2048';
    const big = JSON.stringify({ ...makeReport(), padding: 'x'.repeat(5000) });
    const declared = await ingest(token.secret, big);
    expect(declared.status).toBe(413);
    expect(declared.body.error.code).toBe('payload_too_large');
    // Chunked upload without a length header: cut off while streaming.
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
        if (pulled > 200) controller.close();
      },
    });
    const streamed = await ingest(token.secret, null, { raw: stream as unknown as BodyInit });
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(50);
    expect(await count('parity.runs')).toBe(0);
  });

  test('413: more than the scenario limit', async () => {
    const { token } = await workspace();
    process.env.PARITY_INGEST_MAX_SCENARIOS = '3';
    const scenarios = Array.from({ length: 4 }, (_, i) => scenario(`s${i}`, [step('a')]));
    const res = await ingest(token.secret, makeReport({ scenarios }));
    expect(res.status).toBe(413);
    expect(config.limits.ingestScenarios).toBe(3);
    delete process.env.PARITY_INGEST_MAX_SCENARIOS;
    expect(config.limits.ingestScenarios).toBe(10_000);
  });

  test('400: invalid JSON, wrong schema, bad fields, duplicate scenario ids — without echoing the payload', async () => {
    const { token } = await workspace();
    const invalid = await ingest(token.secret, `{"schema": "parity.report/v1", "secret": "${MARKER}"`, { headers: { 'content-type': 'application/json' } });
    expect(invalid.status).toBe(400);
    expect(JSON.stringify(invalid.body)).not.toContain(MARKER);
    expect((await ingest(token.secret, '')).status).toBe(400);
    expect((await ingest(token.secret, { ...makeReport(), schema: 'parity.report/v2' })).status).toBe(400);
    const bad = makeReport();
    (bad.run as any).started_at = MARKER;
    const res = await ingest(token.secret, bad);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_request');
    expect(res.body.error.issues[0].path).toBe('run.started_at');
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    const dup = makeReport({ scenarios: [scenario('same', [step('a')]), scenario('same', [step('b')])] });
    expect((await ingest(token.secret, dup)).status).toBe(400);
    expect(await count('parity.runs')).toBe(0);
    expect(await count('parity.blobs')).toBe(0);
  });

  test('429 with Retry-After: per-token rate limit', async () => {
    const { admin, project, token } = await workspace();
    process.env.PARITY_INGEST_RATE_PER_MIN = '2';
    expect((await ingest(token.secret, makeReport())).status).toBe(201);
    expect((await ingest(token.secret, makeReport())).status).toBe(201);
    const limited = await ingest(token.secret, makeReport());
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: 'rate_limited', retry_after: expect.any(Number) });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another token has its own budget.
    const second = await createToken(admin, project.id);
    expect((await ingest(second.secret, makeReport())).status).toBe(201);
  });

  // REMEDIATION.md T2: a report from an older or modified CLI must not be able to store a secret
  // inside a difference, whether in its values, its message or a recorded body.
  test('sensitive members inside differences and bodies are redacted again on the server', async () => {
    const { admin, token } = await workspace();
    const secret = 'hunter2hunter2';
    const leaky = step('get', [
      difference('d-removed', { kind: 'field_removed', path: '$.user', baseline: { name: 'a', password: secret }, candidate: undefined, message: `\`$.user\` was removed (baseline had {"name":"a","password":"${secret}"}).` }),
      difference('d-direct', { path: '$.account.api_key', baseline: secret, candidate: 'other-secret-value', message: `\`$.account.api_key\` changed from "${secret}" to "other-secret-value".` }),
      difference('d-plain', { path: '$.total', baseline: 10, candidate: 12, message: '`$.total` changed from 10 to 12.' }),
    ]);
    leaky.baseline!.response!.body = { user: { name: 'a', password: secret }, cards: [{ card_number: '4242424242424242' }] };
    leaky.baseline!.request!.body = { login: { token: secret } };
    const res = await ingest(token.secret, makeReport({ scenarios: [scenario('leaky', [leaky])] }));
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    for (const leaked of [secret, 'other-secret-value', '4242424242424242']) expect(detail.text).not.toContain(leaked);
    const [removed, direct, plain] = detail.body.result.steps[0].differences;
    expect(removed.baseline).toEqual({ name: 'a', password: '[REDACTED]' });
    expect(removed.message).toContain('$.user');
    expect(direct).toMatchObject({ baseline: '[REDACTED]', candidate: '[REDACTED]', redacted: true });
    // A difference with nothing sensitive in it is stored exactly as it arrived.
    expect(plain).toMatchObject({ baseline: 10, candidate: 12, message: '`$.total` changed from 10 to 12.' });
    expect(detail.body.result.steps[0].baseline.response.body.user).toEqual({ name: 'a', password: '[REDACTED]' });
  });

  // REMEDIATION.md T6b: the workspace knows what a run actually showed, not only that it was "unchanged".
  test('a run records how its unchanged scenarios break down, its starting state and what was uploaded', async () => {
    const { admin, token } = await workspace();
    const report = makeReport();
    const unchanged = report.summary.unchanged;
    report.summary.matched = { success: 0, expected_error: 0, unsettled_error: 0, unexpected_error: unchanged };
    report.state = { status: 'equivalent', steps: [] };
    report.run.shared = 'differences';
    const res = await ingest(token.secret, report);
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    expect(run.body.run.coverage).toEqual({
      matched: { success: 0, expected_error: 0, unsettled_error: 0, unexpected_error: unchanged },
      state: { status: 'equivalent' },
      shared: 'differences',
    });
    expect(run.body.run.summary.matched.unexpected_error).toBe(unchanged);

    // A breakdown that does not add up to the run's own total is not stored.
    const lying = makeReport();
    lying.summary.matched = { success: lying.summary.unchanged + 5, expected_error: 0, unsettled_error: 0, unexpected_error: 0 };
    const second = await ingest(token.secret, lying);
    const stored = await call('GET', `/api/orgs/${admin.orgId}/runs/${second.body.run.id}`, { cookie: admin.cookie });
    expect(stored.body.run.coverage).toBeNull();
    expect(stored.body.run.summary.matched).toBeUndefined();

    // A report from an engine that says none of this is stored as before.
    const old = await ingest(token.secret, makeReport());
    const plain = await call('GET', `/api/orgs/${admin.orgId}/runs/${old.body.run.id}`, { cookie: admin.cookie });
    expect(plain.body.run.coverage).toBeNull();
  });

  // REMEDIATION.md T18: a credential under an unlisted name, in a URL path or quoted in a
  // message is recognised by its shape, whoever sent the report.
  test('credential-shaped values are redacted on the server wherever they appear', async () => {
    const { admin, token } = await workspace();
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const key = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
    const leaky = step('get', [
      difference('d-session', { path: '$.session', baseline: jwt, candidate: `${jwt}A`, message: `\`$.session\` changed from "${jwt}" to "${jwt}A".` }),
      difference('d-plain', { path: '$.total', baseline: 10, candidate: 12, message: '`$.total` changed from 10 to 12.' }),
    ]);
    leaky.baseline!.request!.url = `https://baseline.example.test/hooks/${key}/status`;
    leaky.baseline!.response!.body = { session: jwt, nested: [{ note: `rotate ${key} soon` }], plan: 'pk_live_51H8abcdefghijklmnopqrstuv' };
    const res = await ingest(token.secret, makeReport({ scenarios: [scenario('leaky', [leaky])] }));
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    for (const leaked of ['eyJhbGci', key]) expect(detail.text).not.toContain(leaked);
    const stored = detail.body.result.steps[0];
    expect(stored.baseline.request.url).toBe('https://baseline.example.test/hooks/[REDACTED]/status');
    expect(stored.baseline.response.body.nested[0].note).toBe('rotate [REDACTED] soon');
    // Not everything that looks like a key is a secret, and ordinary differences are untouched.
    expect(stored.baseline.response.body.plan).toBe('pk_live_51H8abcdefghijklmnopqrstuv');
    expect(stored.differences[1]).toMatchObject({ baseline: 10, candidate: 12, message: '`$.total` changed from 10 to 12.' });
    for (const ordinary of ['The basic plan includes everything in the bearer documentation', '9f86d081884c7d659a2f9eacf0b3d2c1e4a7b6d5c8f1e2d3a4b5c6d7e8f9a0b1', 'sk-and-a-long-hyphenated-slug-with-no-numbers-in-it', 'AKIAVERYLONGUPPERCASEIDENTIFIER123']) {
      expect(scrubCredentialShapes(ordinary)).toBe(ordinary);
    }
    expect(scrubCredentialShapes('Authorization: Bearer abcdefghijklmnop0123456789 (expired)')).toBe('Authorization: Bearer [REDACTED] (expired)');
    expect(scrubCredentialShapes('key AKIAIOSFODNN7EXAMPLE.')).toBe('key [REDACTED].');
  });

  test('sensitive headers are redacted again on the server, and URL credentials are stripped', async () => {
    const { admin, token } = await workspace();
    const leaky = step('get', [difference('h1', { location: 'header', path: 'Set-Cookie', baseline: 'sid=one', candidate: 'sid=two' }), difference('d1')]);
    leaky.baseline!.request!.headers = { Authorization: 'Bearer live-secret', 'X-Api-Key': 'key-1', accept: 'application/json', Cookie: 'a=b', 'Proxy-Authorization': 'Basic zzz', 'x-auth-token': 't' };
    leaky.baseline!.request!.url = 'https://user:hunter2@baseline.example.test/orders/1';
    leaky.candidate!.response!.headers = { 'set-cookie': 'sid=two', 'content-type': 'application/json' };
    const report = makeReport({ scenarios: [scenario('leaky', [leaky])] });
    report.run.baseline.url = 'https://ci:pw@baseline.example.test';
    const res = await ingest(token.secret, report);
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    expect(run.body.run.baseline.url).toBe('https://baseline.example.test/');
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    const stored = detail.body.result.steps[0];
    expect(stored.baseline.request.headers).toEqual({ Authorization: '[REDACTED]', 'X-Api-Key': '[REDACTED]', accept: 'application/json', Cookie: '[REDACTED]', 'Proxy-Authorization': '[REDACTED]', 'x-auth-token': '[REDACTED]' });
    expect(stored.baseline.request.url).toBe('https://baseline.example.test/orders/1');
    expect(stored.candidate.response.headers['set-cookie']).toBe('[REDACTED]');
    expect(stored.differences[0]).toMatchObject({ baseline: '[REDACTED]', candidate: '[REDACTED]', redacted: true });
    expect(stored.differences[1]).toMatchObject({ baseline: 10, candidate: 12 });
    for (const secret of ['live-secret', 'hunter2', 'sid=one', 'sid=two', 'key-1']) expect(detail.text).not.toContain(secret);
    expect(stripUrlCredentials('not a url @')).toBe('not a url @');
  });

  // A report can come from a newer engine than this server knows, or from anything that holds
  // a token. `request.url` is not the only place an address is recorded: newer engines add the
  // address as the scenario wrote it (`written`) and what it was resolved through (`resolved`);
  // a redirect, a referrer and a transport error quote addresses too.
  test('URL credentials are stripped from every part of an exchange that carries an address, known to this server or not', async () => {
    const { admin, token } = await workspace();
    const login = 'someone:hunter2hunter2';
    const leaky = step('get', [difference('d1')]);
    const sent = leaky.candidate!.request! as unknown as Record<string, unknown>;
    sent.url = `https://${login}@candidate.example.test/api/boards/b-7`;
    sent.written = `https://${login}@candidate.example.test/api/boards/b-11`;
    sent.resolved = [
      `\`b-11\` → \`b-7\` (boards[name=Launch], listed at https://${login}@candidate.example.test/api/boards)`,
      { through: `https://${login}@candidate.example.test/api/boards?name=Launch`, pairs: [[`https://${login}@candidate.example.test/api/boards/b-7`]] },
      '`u-1` → `u-9` (users[email=jo@example.test])',
    ];
    sent.headers = { referer: `https://${login}@candidate.example.test/app`, accept: 'application/json' };
    // A member no version of this server has heard of.
    sent.forwarded_from = `https://${login}@proxy.example.test/`;
    leaky.candidate!.response!.headers = { location: `https://${login}@candidate.example.test/api/boards/b-7/`, 'content-type': 'application/json' };
    const other = leaky.baseline! as unknown as Record<string, unknown>;
    other.error = { kind: 'connect', message: `error sending request for url (https://${login}@baseline.example.test/api/boards/b-11)` };
    other.retried_at = [`https://${login}@baseline.example.test/api/boards/b-11`];

    const res = await ingest(token.secret, makeReport({ scenarios: [scenario('leaky', [leaky])] }));
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    expect(detail.status).toBe(200);
    for (const leaked of ['hunter2hunter2', 'someone:', 'someone@']) expect(detail.text, leaked).not.toContain(leaked);

    const stored = detail.body.result.steps[0];
    expect(stored.candidate.request).toMatchObject({
      url: 'https://candidate.example.test/api/boards/b-7',
      written: 'https://candidate.example.test/api/boards/b-11',
      resolved: [
        '`b-11` → `b-7` (boards[name=Launch], listed at https://candidate.example.test/api/boards)',
        { through: 'https://candidate.example.test/api/boards?name=Launch', pairs: [['https://candidate.example.test/api/boards/b-7']] },
        // An address in a label that is not a URL is left exactly as it was.
        '`u-1` → `u-9` (users[email=jo@example.test])',
      ],
      headers: { referer: 'https://candidate.example.test/app', accept: 'application/json' },
      forwarded_from: 'https://proxy.example.test/',
    });
    expect(stored.candidate.response.headers.location).toBe('https://candidate.example.test/api/boards/b-7/');
    expect(stored.baseline.error).toEqual({ kind: 'connect', message: 'error sending request for url (https://baseline.example.test/api/boards/b-11)' });
    expect(stored.baseline.retried_at).toEqual(['https://baseline.example.test/api/boards/b-11']);
    // Bodies are content, not addresses: they keep the rules they already had (sensitive members, credential shapes).
    expect(stored.baseline.response.body).toEqual({ total: 10 });
  });

  test('stripping URL credentials: one address, an address inside a text, and what must be left alone', () => {
    // One address: as before, through the URL parser.
    expect(stripUrlCredentials('https://user:hunter2@baseline.example.test/orders/1')).toBe('https://baseline.example.test/orders/1');
    expect(stripUrlCredentials('https://ci:pw@baseline.example.test')).toBe('https://baseline.example.test/');
    expect(stripUrlCredentials('https://token-only@api.example.test/v1')).toBe('https://api.example.test/v1');
    // A password with an unencoded `@`: everything up to the last one is the login.
    expect(stripUrlCredentials('see https://user:p@ss@host.example.test/x for details')).toBe('see https://host.example.test/x for details');
    // An address the URL parser refuses is not a reason to keep its password.
    expect(stripUrlCredentials('https://user:hunter2@host.example.test:not-a-port/x')).toBe('https://host.example.test:not-a-port/x');
    // Several addresses in one text, other schemes, an address inside a query string.
    expect(stripUrlCredentials('from postgres://app:pw@db.internal:5432/app to https://u:p@[::1]:8443/ok')).toBe('from postgres://db.internal:5432/app to https://[::1]:8443/ok');
    expect(stripUrlCredentials('https://a.example.test/login?next=https://u:p@b.example.test/')).toBe('https://a.example.test/login?next=https://b.example.test/');
    // Not credentials: an `@` in a path or a query, an email address, text with no address at all.
    for (const untouched of [
      'https://candidate.example.test/@jo/profile',
      'https://candidate.example.test/search?q=jo@example.test',
      'mailto:jo@example.test',
      'users[email=jo@example.test]',
      'see https://docs.example.test and write to jo@example.test',
      'not a url @',
      '',
    ]) {
      expect(stripUrlCredentials(untouched), untouched).toBe(untouched);
    }
    // Linear in the length of the text: a megabyte of letters with one `@` at the end.
    const started = performance.now();
    expect(stripUrlCredentials(`${'a'.repeat(1_000_000)}://${'b'.repeat(1_000_000)} @`)).toHaveLength(2_000_005);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('stripping URL credentials: a doubled scheme, a password with a separator in it, an address with no scheme, an encoded address', () => {
    const PW = 'hunter2PW';
    const cases: [given: string, expected: string][] = [
      // An address pasted after a scheme, as `https://{{base}}/api` gives when `base` is an address already.
      [`https://https://user:${PW}@host.example.test/api`, 'https://https://host.example.test/api'],
      [`tried https://https://user:${PW}@host.example.test/api and gave up`, 'tried https://https://host.example.test/api and gave up'],
      [`x://y://user:${PW}@host`, 'x://y://host'],
      // A password with an unencoded `/`, `?`, `#` or `\`. No address reads `name:word` where a port
      // would be, so the login runs to the next `@`.
      [`https://user:hun/${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`https://user:hun?${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`https://user:hun#${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`https://user:hun\\${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`https://user:hun&${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`https://user:12a/${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`https://user:hun/te@${PW}@host.example.test/x`, 'https://host.example.test/x'],
      // No scheme: where an address can begin, `//` begins one.
      [`//user:${PW}@host.example.test/x`, '//host.example.test/x'],
      [`redirect to //user:${PW}@host.example.test/x now`, 'redirect to //host.example.test/x now'],
      [`url=//user:${PW}@host.example.test/x`, 'url=//host.example.test/x'],
      // More slashes than two, and slashes escaped as JSON escapes them.
      [`tried https:///user:${PW}@host.example.test/x`, 'tried https:///host.example.test/x'],
      [`{"url":"https:\\/\\/user:${PW}@host.example.test\\/x"}`, '{"url":"https:\\/\\/host.example.test\\/x"}'],
      // An address percent-encoded into a query string, in either case; and one with only its `@` encoded.
      [`https://app.example.test/login?next=https%3A%2F%2Fuser%3A${PW}%40host.example.test%2Fx&from=mail`, 'https://app.example.test/login?next=https%3A%2F%2Fhost.example.test%2Fx&from=mail'],
      [`see ?next=https%3a%2f%2fuser%3a${PW}%40host.example.test%2fx for more`, 'see ?next=https%3a%2f%2fhost.example.test%2fx for more'],
      [`https://app.example.test/login?next=https://user:${PW}%40host.example.test/x`, 'https://app.example.test/login?next=https://host.example.test/x'],
      [`https://user%40corp.example.test:${PW}@host.example.test/x`, 'https://host.example.test/x'],
      // Other schemes, a header that lists addresses, an address in brackets.
      [`redis://:${PW}@cache.internal:6379/0`, 'redis://cache.internal:6379/0'],
      [`<https://user:${PW}@host.example.test/x?page=2>; rel="next"`, '<https://host.example.test/x?page=2>; rel="next"'],
      [`[docs](https://user:${PW}@host.example.test/x)`, '[docs](https://host.example.test/x)'],
    ];
    for (const [given, expected] of cases) expect(stripUrlCredentials(given), given).toBe(expected);

    // Inside a text, whatever the password holds: the text of an address ends at white space or a
    // quote, and a login that is still open there runs on to its `@`.
    for (const odd of ['^', '[', ']', '|', '{', '}', '"', ' ', '\\', '`', '<', '>', "'", ',', ';', '(', ')', '/', '?', '#', '&', '%2F', '\t']) {
      const given = `failed: https://user:hun${odd}${PW}@host.example.test/x (timeout)`;
      expect(stripUrlCredentials(given), given).toBe('failed: https://host.example.test/x (timeout)');
      // The same address alone goes through the URL parser where it can; either way the password is gone.
      expect(stripUrlCredentials(`https://user:hun${odd}${PW}@host.example.test/x`), odd).not.toContain(PW);
    }
  });

  test('stripping URL credentials: an `@` that is not a login is left exactly as it was', () => {
    for (const untouched of [
      // A port, and an `@` further on.
      'http://localhost:8080/users/jo@example.test',
      'https://[::1]:8443/users/jo@example.test',
      'https://[2001:db8::1]/users/jo@example.test',
      'postgres://db.internal:5432/app?application_name=jo@example.test',
      'docker://registry.example.test:5000/image@sha256:0123abcd',
      // An address inside a query string, followed by another parameter.
      'https://a.example.test/cb?redirect=https://app.example.test&email=jo@example.test',
      'https://a.example.test/cb?redirect=https://app.example.test:8443&email=jo@example.test',
      'https://a.example.test/cb?redirect_uri=https%3A%2F%2Fapp.example.test%2Fcb&login_hint=jo%40example.test',
      'https://a.example.test/cb?redirect_uri=https%3A%2F%2Fapp.example.test&login_hint=jo%40example.test',
      'https://candidate.example.test/users/jo%40example.test',
      // Two slashes that do not begin an address.
      'https://a.example.test//jo@example.test',
      'a//b@c',
      '\\\\fileserver\\share\\jo@example.test',
      '// ask jo@example.test before changing this',
      // A word no port can be after two slashes that are not a scheme's: nothing reads on from there.
      'see //localhost:PORT/docs or ask jo@example.test',
      // An address followed by the punctuation of a sentence, and an `@` later in it.
      'error sending request for url (http://localhost:3000): connection refused; write to ops@example.test',
      'listening on http://127.0.0.1:8080, http://[::1]:8080. Questions: ops@example.test',
      "tried 'http://localhost:3000'; ops@example.test knows why",
      'see https://docs.example.test, or ask jo@example.test',
      // A template that has not been filled in.
      'https://candidate.example.test/users/{{email}}@example.test',
    ]) {
      expect(stripUrlCredentials(untouched), untouched).toBe(untouched);
    }
  });

  // What the text alone cannot settle is pinned here so that it is known, not discovered.
  test('stripping URL credentials: what cannot be told from a valid address is left, and what is doubtful is removed', () => {
    // `host:port/path` with an `@` in the path, and a password that starts with digits and holds a
    // `/`, are the same text. It is read as the address it is valid as.
    expect(stripUrlCredentials('https://user:123/hunter2PW@host.example.test/x')).toBe('https://user:123/hunter2PW@host.example.test/x');
    // Likewise a user name with a `/` in it: `host/path:…@…`.
    expect(stripUrlCredentials('https://us/er:hunter2PW@host.example.test/x')).toBe('https://us/er:hunter2PW@host.example.test/x');
    // The other way round, more goes than was a login: a text that says `host:word` where no
    // address can, and has an `@` later on the same line, loses what lies between.
    expect(stripUrlCredentials('use http://localhost:PORT and write to ops@example.test')).toBe('use http://example.test');
    expect(stripUrlCredentials('use http://localhost:PORT\nand write to ops@example.test')).toBe('use http://localhost:PORT\nand write to ops@example.test');
    // The same after a login that was found: what follows it has to be somewhere a request could go.
    expect(stripUrlCredentials('use http://ci:pw@localhost:PORT and write to ops@example.test')).toBe('use http://example.test');
    expect(stripUrlCredentials('use http://ci:pw@localhost:PORT and nothing more')).toBe('use http://localhost:PORT and nothing more');
    // A list of hosts, as a connection string has them, is no port either. Alone it stays as it is;
    // with an `@` later on the line it is taken for a login that is still open.
    expect(stripUrlCredentials('could not reach mongodb://app:hunter2PW@db1.internal:27017,db2.internal:27017/app')).toBe('could not reach mongodb://db1.internal:27017,db2.internal:27017/app');
    expect(stripUrlCredentials('could not reach mongodb://app:hunter2PW@db1.internal:27017,db2.internal:27017/app (ask ops@example.test)')).toBe('could not reach mongodb://example.test)');

    // A port can be empty, and anything that ends an authority can follow one. So a password that
    // begins with `/`, `?`, `#` or `\`, or has only digits before one of them, is the same text as
    // a port and then a path, a query or a fragment with an `@` in it: `http://localhost:8080/@me`.
    for (const port of ['', '123']) {
      for (const separator of ['/', '?', '#', '\\']) {
        for (const given of [`https://user:${port}${separator}hunter2PW@host.example.test/x`, `tried https://user:${port}${separator}hunter2PW@host.example.test/x twice`]) {
          expect(stripUrlCredentials(given), given).toBe(given);
        }
      }
    }
    // The same with no name before the colon. A port alone is not an address, and it is how a
    // listening address is often written; it is left, also when it was a login with no user name.
    for (const given of ['listening on http://:8080/ (ask ops@example.test)', 'redis://:123/hunter2PW@cache.internal:6379/0']) {
      expect(stripUrlCredentials(given), given).toBe(given);
    }
    // Likewise where the text of the address ends straight after the colon.
    expect(stripUrlCredentials('GET https://user: hunter2PW@host.example.test/x failed')).toBe('GET https://user: hunter2PW@host.example.test/x failed');
    // A password with an `@` in it and a `/` further on is the same text as a shorter login, a
    // host and a path: the login goes as far as that `@`.
    expect(stripUrlCredentials('tried https://user:a@b/hunter2PW@host.example.test/x twice')).toBe('tried https://b/hunter2PW@host.example.test/x twice');
    // Only after a `://` written as itself does a login run on past the authority. In an encoded
    // address (where `&` ends it too) and in one with no scheme, a password that holds what ends
    // the authority is not found.
    for (const given of [
      'next=https%3A%2F%2Fuser%3Aab%2Fhunter2PW%40host.example.test%2Fx',
      'GET https://proxy.example.test/fetch/https:%2F%2Fuser:&hunter2PW@host.example.test%2Fx 502',
      'see //user:ab/hunter2PW@host.example.test/x',
    ]) {
      expect(stripUrlCredentials(given), given).toBe(given);
    }
    // In a query string `&` ends a value, so `user:` and `user:1` there are an address with a port
    // and the rest is the next parameter. With a word no port can be, it is a login again.
    for (const given of ['https://a.example.test/cb?u=https://user:&hunter2PW@host.example.test/x', 'https://a.example.test/cb?u=https://user:1&hunter2PW@host.example.test/x', 'https://a.example.test/cb?u=https://us&er:hunter2PW@host.example.test/x']) {
      expect(stripUrlCredentials(given), given).toBe(given);
    }
    expect(stripUrlCredentials('https://a.example.test/cb?u=https://user:hun&hunter2PW@host.example.test/x')).toBe('https://a.example.test/cb?u=https://host.example.test/x');
    // And the other way round: with no `?` before it, an address followed by `&` and an `@` is read
    // as the login it is valid as, also when it was the first of two parameters.
    expect(stripUrlCredentials('redirect=https://app.example.test&email=jo@example.test')).toBe('redirect=https://example.test');
  });

  // `&` may stand unencoded in a user name and in a password. It ends an address only where it
  // ends a value: in a query string.
  test('stripping URL credentials: an `&` in a login is part of the login, unless the address stands in a query string', () => {
    const PW = 'hunter2PW';
    const cases: [given: string, expected: string][] = [
      [`failed: https://user:&${PW}@host.example.test/x (timeout)`, 'failed: https://host.example.test/x (timeout)'],
      [`failed: https://user:1&${PW}@host.example.test/x (timeout)`, 'failed: https://host.example.test/x (timeout)'],
      [`failed: https://user:!&${PW}@host.example.test/x (timeout)`, 'failed: https://host.example.test/x (timeout)'],
      [`failed: https://user:${PW}&@host.example.test/x (timeout)`, 'failed: https://host.example.test/x (timeout)'],
      [`failed: https://us&er:${PW}@host.example.test/x (timeout)`, 'failed: https://host.example.test/x (timeout)'],
      [`failed: https://&:${PW}@host.example.test/x (timeout)`, 'failed: https://host.example.test/x (timeout)'],
      [`error sending request for url (postgres://app:&${PW}@db.internal:5432/app): connection refused`, 'error sending request for url (postgres://db.internal:5432/app): connection refused'],
      [`DATABASE_URL=postgres://app:&${PW}@db.internal:5432/app`, 'DATABASE_URL=postgres://db.internal:5432/app'],
      [`https://https://user:&${PW}@host.example.test/api`, 'https://https://host.example.test/api'],
      [`redirect to //user:&${PW}@host.example.test/x now`, 'redirect to //host.example.test/x now'],
      // A query string that came earlier in the text says nothing about a later address.
      [`GET https://a.example.test/search?q=1&p=2 failed; retried https://user:&${PW}@host.example.test/x`, 'GET https://a.example.test/search?q=1&p=2 failed; retried https://host.example.test/x'],
      // The address's own query string comes after its login.
      [`failed: https://user:&${PW}@host.example.test/x?a=1&b=jo@example.test (timeout)`, 'failed: https://host.example.test/x?a=1&b=jo@example.test (timeout)'],
    ];
    for (const [given, expected] of cases) expect(stripUrlCredentials(given), given).toBe(expected);

    // In a query string the `&` ends the address, as it did.
    for (const untouched of [
      'https://a.example.test/cb?redirect=https://app.example.test&email=jo@example.test',
      'see https://a.example.test/cb?redirect=https://app.example.test&email=jo@example.test for more',
      'https://a.example.test?redirect=https://app.example.test:8443&email=jo@example.test',
      'https://a.example.test/cb?a=1&redirect=//app.example.test&email=jo@example.test',
    ]) {
      expect(stripUrlCredentials(untouched), untouched).toBe(untouched);
    }
  });

  // Whatever RFC 3986 lets a user name and a password hold unencoded, a login made of it is a
  // login to every URL parser. Quoted in a text it has to go, and nothing else with it.
  test('stripping URL credentials: a login that a URL parser accepts is removed wherever the address is quoted', () => {
    // A fixed pseudo-random sequence (mulberry32): the same cases on every run.
    let state = 0x1129;
    const next = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: T[]): T => items[Math.floor(next() * items.length)]!;
    const allowed = [..."abcXYZ019-._~!$&'()*+,;="];
    const word = (longest: number): string => Array.from({ length: Math.floor(next() * (longest + 1)) }, () => pick(allowed)).join('');
    const PW = 'hunter2PW';
    const quoted: ((address: string) => string)[] = [
      (address) => `failed: ${address} (timeout)`,
      (address) => `GET ${address}`,
      (address) => `error sending request for url (${address}): connection refused`,
      (address) => `"${address}"`,
      (address) => `<${address}>; rel="next"`,
      (address) => `tried ${address} and ${address}`,
      (address) => `{"url":"${address}","attempt":2}`,
      (address) => `DATABASE_URL=${address}`,
    ];
    let withAmpersand = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const user = next() < 0.15 ? '' : `u${word(3)}`;
      const password = `${word(3)}${PW}${word(3)}`;
      const scheme = pick(['https://', 'http://', 'postgres://', 'redis://', 'amqp://']);
      const rest = `${pick(['host.example.test', 'localhost:8080', '[::1]:8443', '10.0.0.1'])}${pick(['', '/', '/x?y=1&z=2', '/x#f', '/users/@me'])}`;
      const address = `${scheme}${user}:${password}@${rest}`;
      // It is a login to the URL parser, and alone it goes through the parser.
      const parsed = new URL(address);
      expect(decodeURIComponent(parsed.password), address).toBe(password);
      expect(stripUrlCredentials(address), address).not.toContain(PW);
      // Quoted, also behind a second scheme, exactly the login goes.
      const doubled = next() < 0.2 ? 'https://' : '';
      const wrap = pick(quoted);
      const given = wrap(`${doubled}${address}`);
      expect(stripUrlCredentials(given), given).toBe(wrap(`${doubled}${scheme}${rest}`));
      if (`${user}:${password}`.includes('&')) withAmpersand += 1;
    }
    expect(withAmpersand).toBeGreaterThan(3_000);
  });

  // Each of the three characters that open an address can be written as itself or percent-encoded,
  // and encoders differ in which they encode.
  test('stripping URL credentials: an address whose `://` is encoded in part, as different encoders write it', () => {
    const PW = 'hunter2PW';
    const cases: [given: string, expected: string][] = [
      // Python's quote() leaves `/` alone.
      [`next=https%3A//user%3A${PW}%40host.example.test/x`, 'next=https%3A//host.example.test/x'],
      [`https://a.example.test/login?next=https%3A//user%3A${PW}%40host.example.test/x&from=mail`, 'https://a.example.test/login?next=https%3A//host.example.test/x&from=mail'],
      [`next=https%3A//user%3A${PW}@host.example.test/x`, 'next=https%3A//host.example.test/x'],
      [`next=https%3A//user:${PW}@host.example.test/x`, 'next=https%3A//host.example.test/x'],
      // Go's PathEscape leaves `:` and `@` alone.
      [`GET https://proxy.example.test/fetch/https:%2F%2Fuser:${PW}@host.example.test%2Fx 502`, 'GET https://proxy.example.test/fetch/https:%2F%2Fhost.example.test%2Fx 502'],
      [`next=https:%2F%2Fuser:${PW}@host.example.test%2Fx`, 'next=https:%2F%2Fhost.example.test%2Fx'],
      [`next=https:%2F%2Fuser%3A${PW}%40host.example.test%2Fx`, 'next=https:%2F%2Fhost.example.test%2Fx'],
      [`next=https:%2f%2fuser:${PW}@host.example.test%2fx`, 'next=https:%2f%2fhost.example.test%2fx'],
      // One slash of the two, either one; backslashes; more slashes than two.
      [`next=https:/%2Fuser:${PW}@host.example.test/x`, 'next=https:/%2Fhost.example.test/x'],
      [`next=https:%2F/user:${PW}@host.example.test/x`, 'next=https:%2F/host.example.test/x'],
      [`next=https%3A%5C%5Cuser%3A${PW}%40host.example.test%2Fx`, 'next=https%3A%5C%5Chost.example.test%2Fx'],
      [`next=https%3A%2F%2F%2Fuser%3A${PW}%40host.example.test%2Fx`, 'next=https%3A%2F%2F%2Fhost.example.test%2Fx'],
      // No scheme, encoded: where an address can begin.
      [`next=%2F%2Fuser%3A${PW}%40host.example.test%2Fx`, 'next=%2F%2Fhost.example.test%2Fx'],
      [`https://a.example.test/login?next=%2F%2Fuser%3A${PW}%40host.example.test%2Fx&from=mail`, 'https://a.example.test/login?next=%2F%2Fhost.example.test%2Fx&from=mail'],
    ];
    for (const [given, expected] of cases) expect(stripUrlCredentials(given), given).toBe(expected);

    for (const untouched of [
      // An encoded address ends where its encoded `/` or the next parameter begins.
      'https://a.example.test/cb?redirect_uri=https%3A//app.example.test/cb&login_hint=jo%40example.test',
      'https://a.example.test/cb?redirect_uri=https%3A//app.example.test&login_hint=jo%40example.test',
      'https://a.example.test/cb?u=https:%2F%2Fapp.example.test%2Fusers%2Fjo@example.test',
      'https://a.example.test/cb?u=https:%2F%2Fapp.example.test&login_hint=jo@example.test',
      'https://a.example.test/cb?path=%2F%2Fserver%2Fshare%2Fjo%40example.test',
      'https://a.example.test/cb?path=%2F%2Fserver&owner=jo%40example.test',
      // A word no port can be, in an encoded address: nothing reads on from there to the next `@`.
      'https://a.example.test/cb?next=https%3A%2F%2Fapp.example.test%3A{{port}}%2Fcb&login_hint=jo%40example.test',
      // Two encoded slashes that do not begin an address.
      'q=a%2F%2Fb%40c',
      'https://a.example.test/files%2F%2Fjo%40example.test',
      'at 12%3A30 ask jo@example.test',
    ]) {
      expect(stripUrlCredentials(untouched), untouched).toBe(untouched);
    }
  });

  // An `@` ends a login only if a host follows it. `user:ab/@/pw@host` and `jo@example.test:pa/ss@host`
  // each have an `@` inside the login; taking the first for its end left the rest of the password.
  test('stripping URL credentials: a login goes on while what follows its `@` is not somewhere a request could go', () => {
    const PW = 'hunter2PW';
    const cases: [given: string, expected: string][] = [
      // No host after the `@`: the password holds an `@` and then a character that ends an authority.
      [`https://user:ab/@/${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`GET https://user:ab/@/${PW}@host.example.test/x failed (timeout)`, 'GET https://host.example.test/x failed (timeout)'],
      [`https://user:ab?@#${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`GET https://user:ab?@#${PW}@host.example.test/x failed (timeout)`, 'GET https://host.example.test/x failed (timeout)'],
      [`https://user:p@/${PW}@host.example.test/x`, 'https://host.example.test/x'],
      [`GET https://user:p@?${PW}@host.example.test/x failed`, 'GET https://host.example.test/x failed'],
      [`GET https://user:a/@/@/b@#${PW}@host.example.test/x failed`, 'GET https://host.example.test/x failed'],
      // A colon straight after the `@` is a port with no host before it, whatever the port.
      [`GET https://user:a/@:/${PW}@host.example.test/x failed`, 'GET https://host.example.test/x failed'],
      [`GET https://user:a/@:8080/${PW}@host.example.test/x failed`, 'GET https://host.example.test/x failed'],
      [`GET https://user@:8080/${PW}@host.example.test/x failed`, 'GET https://host.example.test/x failed'],
      // A word no port can be after the `@`: the user name is an e-mail address, and the password
      // holds a character that ends an authority.
      [`smtp://jo@example.test:pa/${PW}@mail.example.test:587`, 'smtp://mail.example.test:587'],
      [`could not send: smtp://jo@example.test:pa/${PW}@mail.example.test:587 (timeout)`, 'could not send: smtp://mail.example.test:587 (timeout)'],
      [`could not send: smtp://jo%40example.test:pa?${PW}@mail.example.test:587 (timeout)`, 'could not send: smtp://mail.example.test:587 (timeout)'],
      [`could not send: smtp://jo@example.test:pa ${PW}@mail.example.test:587 (timeout)`, 'could not send: smtp://mail.example.test:587 (timeout)'],
    ];
    for (const [given, expected] of cases) expect(stripUrlCredentials(given), given).toBe(expected);

    // With no further `@` on the line there is nothing more to take.
    expect(stripUrlCredentials('GET https://user:pw@/x failed')).toBe('GET https:///x failed');
    expect(stripUrlCredentials('https://user:pw@host.example.test:not-a-port/x')).toBe('https://host.example.test:not-a-port/x');
    expect(stripUrlCredentials('git clone ssh://git@git.example.test:org/repo.git')).toBe('git clone ssh://git.example.test:org/repo.git');
  });

  // After `://`, whatever stands where a login would: a login that a second pass would find is
  // one the first pass missed. (The pieces never put two slashes side by side, so the only
  // addresses in a text are the ones that begin with a scheme.)
  test('stripping URL credentials: a second pass finds nothing the first one left', () => {
    let state = 0x4711;
    const next = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: T[]): T => items[Math.floor(next() * items.length)]!;
    const pieces = ['user', 'a', '1', '80', ':', ':', '/x', '\\x', '?', '#', '&', '=', '@', '@', '%40', '%3A', '%2Fx', ' ', '"', '<', '(', ')', '[', ']', ',', ';', '.', '!', 'hunter2PW', 'x.test', '{{port}}', '+', "'"];
    const quoted: ((address: string) => string)[] = [
      (address) => address,
      (address) => `failed: ${address} (timeout)`,
      (address) => `error sending request for url (${address}): connection refused`,
      (address) => `"${address}"`,
      (address) => `tried ${address} and ${address}`,
      (address) => `https://a.example.test/cb?next=${address}&from=mail`,
    ];
    let changed = 0;
    for (let i = 0; i < 40_000; i += 1) {
      const login = Array.from({ length: 1 + Math.floor(next() * 8) }, () => pick(pieces)).join('');
      const address = `${pick(['https://', 'postgres://', 'https://https://'])}${login}@${pick(['host.example.test', 'localhost:8080', '[::1]:8443'])}${pick(['', '/x', '/x?y=1&z=2', '/users/@me'])}`;
      const text = pick(quoted)(address);
      const once = stripUrlCredentials(text);
      expect(stripUrlCredentials(once), text).toBe(once);
      if (once !== text) changed += 1;
    }
    // Not vacuous: more than half of these texts hold a login that is found.
    expect(changed).toBeGreaterThan(20_000);
  });

  test('stripping URL credentials stays linear on a text made to be slow', () => {
    const started = performance.now();
    // Every address looks like an open login, and there is no `@` on the line to close it.
    const open = `${'tried https://user:pass/word '.repeat(40_000)}\n@`;
    expect(stripUrlCredentials(open)).toBe(open);
    // The same with the `@` at the very end of the line: one login, from the first address to it.
    expect(stripUrlCredentials(`${'tried https://user:pass/word '.repeat(40_000)}@host`)).toBe('tried https://host');
    // Nothing but slashes, and nothing but encoded ones.
    const slashes = `${'//'.repeat(200_000)} ${'%3A%2F%2F'.repeat(100_000)} @`;
    expect(stripUrlCredentials(slashes)).toBe(slashes);
    expect(performance.now() - started).toBeLessThan(1_500);

    const again = performance.now();
    // Openers that are encoded in part, one after another.
    const mixed = `${'%3A//'.repeat(100_000)} ${':%2F%2F'.repeat(100_000)} ${'=%2F%2F'.repeat(100_000)} @`;
    expect(stripUrlCredentials(mixed)).toBe(mixed);
    // Every login is followed by no host, or by a word no port can be, so each runs on into the next.
    expect(stripUrlCredentials('https://a@/ '.repeat(40_000))).toBe('https:/// ');
    expect(stripUrlCredentials(`${'https://u:p@h:w/ '.repeat(40_000)}\n@`)).toBe('https://h:w/ \n@');
    // The same with no `@` left on the line after the first: each address is looked at once.
    const closed = `tried https://u:p@${'https://h:w/ '.repeat(40_000)}\n@`;
    expect(stripUrlCredentials(closed)).toBe(closed.replace('u:p@', ''));
    expect(performance.now() - again).toBeLessThan(1_500);
  });

  // One upload, a different password in every place a string can be. A list of places is what
  // left `request.written` out, so this goes through the whole report: the head, every scenario,
  // step, exchange and difference, members this server has never heard of, the names of
  // members, and what is nested deep.
  test('URL credentials are stripped from every string of a report outside the bodies it carries', async () => {
    const { admin, token } = await workspace();
    const expected = { gone: [] as string[], kept: [] as string[] };
    const login = (place: string, kept = false): string => {
      const password = `pw-${place}-${expected.gone.length + expected.kept.length}`;
      (kept ? expected.kept : expected.gone).push(password);
      return `https://someone:${password}@${place.replace(/[^a-z0-9]/gi, '-').toLowerCase()}.example.test/x`;
    };
    const nest = (levels: number, leaf: unknown): unknown => {
      let value = leaf;
      for (let i = 0; i < levels; i += 1) value = i % 2 === 0 ? { in: value } : [value];
      return value;
    };

    const leaky = step('get', [
      difference('d-header', { location: 'header', path: 'location', baseline: login('difference header baseline'), candidate: login('difference header candidate'), message: `Header \`location\` changed from "${login('difference header message')}" to something else.` }),
      difference('d-status', { location: 'status', path: login('difference path'), baseline: 200, candidate: 500, message: `status changed (${login('difference status message')})` }),
      // Taken from a body, and shown beside that body: treated as the body is.
      difference('d-body', { location: 'body', path: '$.callback', baseline: login('difference body baseline', true), candidate: login('difference body candidate', true), message: `\`$.callback\` changed from "${login('difference body message', true)}".` }),
    ]) as unknown as Record<string, any>;
    leaky.id = `step ${login('step id')}`;
    leaky.name = `GET ${login('step name')}`;
    leaky.reason = `skipped: ${login('step reason')}`;
    leaky.note = { seen: [login('step unknown member')] };
    leaky.extracted = { baseline: { next: login('extracted baseline') }, candidate: { next: { href: login('extracted candidate') }, [login('extracted name')]: 1 } };
    Object.assign(leaky.candidate.request, {
      url: login('request url'),
      written: login('request written'),
      resolved: [`listed at ${login('resolved text')}`, { [login('resolved member name')]: login('resolved member') }, nest(70, login('resolved seventy levels down'))],
      headers: { referer: login('request header'), [login('request header name')]: 'x' },
      forwarded_from: login('request unknown member'),
      body: { callback: login('request body', true) },
      body_text: `callback=${login('request body text', true)}`,
    });
    Object.assign(leaky.candidate.response, { headers: { location: login('response header') }, body: { callback: login('response body', true) }, body_text: login('response body text', true), via: login('response unknown member') });
    Object.assign(leaky.baseline, { error: { kind: 'connect', message: `error sending request for url (${login('error message')})` }, retried_at: [login('exchange unknown member')] });

    const report = makeReport({
      scenarios: [
        scenario(`request:GET ${login('scenario id')}`, [leaky as never], {
          name: `Reads ${login('scenario name')}`,
          description: `Checks ${login('scenario description')} twice.`,
          source: { kind: 'request', file: login('scenario source file'), operation: `GET ${login('scenario source operation')}`, variation: login('scenario source variation') },
          tags: ['orders', login('scenario tag').slice(0, 100)],
          reason: `changed at ${login('scenario reason')}`,
          ...({ notes: [{ [login('scenario unknown member name')]: login('scenario unknown member') }] } as object),
        }),
      ],
    }) as unknown as Record<string, any>;
    Object.assign(report.run.baseline, { url: login('baseline url'), revision: login('baseline revision') });
    report.run.candidate.url = login('candidate url');
    report.run.nonce = login('run nonce');
    report.run.git = { repository: login('git repository'), ref: login('git ref'), pull_request: 7, workflow_run_url: login('git workflow run url'), actor: login('git unknown member') };
    report.policy.violations = [`1 scenario changed at ${login('policy violation')}`];
    report.policy.warnings = [login('policy unknown member')];
    report.state = { status: 'differs', message: `state differs at ${login('state message')}` };
    report.comparison.ignore = ['$.request_id', `$['${login('comparison ignore')}']`];
    report.comparison.array_rules = [{ path: login('comparison unknown member'), order: 'ordered' }];
    report.notes = { [login('report unknown member name')]: login('report unknown member') };

    const res = await ingest(token.secret, report);
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    expect(detail.status).toBe(200);
    const rows = JSON.stringify([
      await query('SELECT to_jsonb(r) AS row FROM parity.runs r'),
      await query('SELECT to_jsonb(s) AS row FROM parity.scenarios s'),
      await query('SELECT to_jsonb(d) AS row FROM parity.run_differences d'),
    ]);
    const everywhere = `${run.text}\n${detail.text}\n${rows}`;
    expect(expected.gone.length).toBeGreaterThan(45);
    expect(expected.gone.filter((password) => everywhere.includes(password))).toEqual([]);
    // What is kept is the content of the exchange and what a difference quotes from it, and only that.
    expect(expected.kept.filter((password) => !detail.text.includes(password))).toEqual([]);
    expect(expected.kept).toHaveLength(7);
    // None of it is in a plain column or in the list of a run: no login of any kind is.
    expect(`${run.text}\n${rows}`).not.toContain('someone:');

    // Stripped, not dropped: each place still says where it pointed.
    expect(run.body.run).toMatchObject({ baseline: { url: 'https://baseline-url.example.test/x', revision: 'https://baseline-revision.example.test/x' }, candidate: { url: 'https://candidate-url.example.test/x' } });
    expect(rows).toContain('https://git-workflow-run-url.example.test/x');
    expect(rows).toContain('1 scenario changed at https://policy-violation.example.test/x');
    const stored = detail.body.result;
    expect(stored).toMatchObject({ id: 'request:GET https://scenario-id.example.test/x', name: 'Reads https://scenario-name.example.test/x', tags: ['orders', 'https://scenario-tag.example.test/x'] });
    expect(stored.steps[0]).toMatchObject({ name: 'GET https://step-name.example.test/x', extracted: { baseline: { next: 'https://extracted-baseline.example.test/x' }, candidate: { next: { href: 'https://extracted-candidate.example.test/x' }, 'https://extracted-name.example.test/x': 1 } } });
    expect(stored.steps[0].candidate.request.resolved[1]).toEqual({ 'https://resolved-member-name.example.test/x': 'https://resolved-member.example.test/x' });
    expect(JSON.stringify(stored.steps[0].candidate.request.resolved[2])).toBe(JSON.stringify(nest(70, 'https://resolved-seventy-levels-down.example.test/x')));
    expect(stored.steps[0].differences[0]).toMatchObject({ baseline: 'https://difference-header-baseline.example.test/x', candidate: 'https://difference-header-candidate.example.test/x', message: 'Header `location` changed from "https://difference-header-message.example.test/x" to something else.' });
  });

  test('sanitising a report does not change the report its sender holds, so sending the same one again is still a duplicate', async () => {
    const { token } = await workspace();
    const auth = (await authenticateToken(token.secret))!;
    const leaky = step('get', [difference('d1')]) as unknown as Record<string, any>;
    leaky.candidate.request.url = 'https://someone:hunter2hunter2@candidate.example.test/api';
    leaky.candidate.retried_at = ['https://someone:hunter2hunter2@candidate.example.test/api', { via: ['https://someone:hunter2hunter2@proxy.example.test/'] }];
    leaky.note = { seen: ['https://someone:hunter2hunter2@candidate.example.test/api'] };
    const report = makeReport({ scenarios: [scenario('leaky', [leaky as never])] }) as unknown as Record<string, any>;
    report.policy.warnings = ['see https://someone:hunter2hunter2@candidate.example.test/api'];
    report.notes = { seen: ['https://someone:hunter2hunter2@candidate.example.test/api'] };
    const before = structuredClone(report);

    const first = await ingestReport(auth, report, { origin: 'https://parity.example.test' });
    expect(first.status).toBe(201);
    expect(report).toEqual(before);
    const second = await ingestReport(auth, report, { origin: 'https://parity.example.test' });
    expect(second).toMatchObject({ status: 200, body: { duplicate: true, run: { id: first.body.run.id } } });
  });

  test('nothing is too deep to be sanitised: what the sanitiser will not follow is refused, not stored as it came', async () => {
    const { admin, token } = await workspace();
    const nest = (levels: number, leaf: unknown): unknown => {
      let value = leaf;
      for (let i = 0; i < levels; i += 1) value = { in: value };
      return value;
    };
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    // Deeper than any real response, and well within what is followed.
    const deep = step('get', [difference('d1', { baseline: nest(70, { password: 'hunter2-in-a-difference' }) as never, candidate: 12 })]);
    deep.baseline!.response!.body = nest(70, { password: 'hunter2-deep-member', note: 'Authorization: Bearer abcdefghijklmnop0123456789', [jwt]: true }) as never;
    const res = await ingest(token.secret, makeReport({ scenarios: [scenario('deep', [deep])] }));
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    for (const leaked of ['hunter2-deep-member', 'hunter2-in-a-difference', 'abcdefghijklmnop0123456789', 'eyJhbGci']) expect(detail.text, leaked).not.toContain(leaked);
    let leaf = detail.body.result.steps[0].baseline.response.body;
    for (let i = 0; i < 70; i += 1) leaf = leaf.in;
    // A credential is recognised by its shape as a member's name too, as the engine does.
    expect(leaf).toEqual({ password: '[REDACTED]', note: 'Authorization: Bearer [REDACTED]', '[REDACTED]': true });

    // Deeper than the engine can write a report at all: refused, wherever the depth is.
    const runs = await count('parity.runs');
    for (const place of ['body', 'difference', 'member', 'head'] as const) {
      const tooDeep = step('get', [difference('d1', place === 'difference' ? { baseline: nest(600, 1) as never } : {})]) as unknown as Record<string, any>;
      if (place === 'body') tooDeep.baseline.response.body = nest(600, 1);
      if (place === 'member') tooDeep.candidate.request.resolved = [nest(600, 'x')];
      const report = makeReport({ scenarios: [scenario('too-deep', [tooDeep as never])] }) as unknown as Record<string, any>;
      if (place === 'head') report.notes = nest(600, 'x');
      const refused = await ingest(token.secret, report);
      expect(refused.status, place).toBe(400);
      expect(refused.body.error, place).toMatchObject({ code: 'invalid_request', message: 'Invalid report: it is nested too deeply' });
    }
    expect(await count('parity.runs')).toBe(runs);
  });

  test('credential-shaped values in the head of a report are redacted as they are in a scenario', async () => {
    const { admin, token } = await workspace();
    const key = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
    const report = makeReport() as unknown as Record<string, any>;
    report.policy.violations = ['1 scenario changed (sent with Authorization: Bearer abcdefghijklmnop0123456789)'];
    report.policy.warnings = [`rotate ${key}`];
    report.run.git.ref = `refs/heads/${key}`;
    report.comparison.ignore = [`$['${key}']`];
    report.notes = { [key]: key };
    const res = await ingest(token.secret, report);
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const rows = JSON.stringify(await query('SELECT to_jsonb(r) AS row FROM parity.runs r'));
    for (const leaked of [key, 'abcdefghijklmnop0123456789']) expect(`${run.text}\n${rows}`, leaked).not.toContain(leaked);
    expect(rows).toContain('1 scenario changed (sent with Authorization: Bearer [REDACTED])');
    expect(rows).toContain('refs/heads/[REDACTED]');
    // An ordinary report's head is stored exactly as it was sent.
    const plain = makeReport();
    const stored = await ingest(token.secret, plain);
    const row = (await query<{ policy: unknown; comparison: unknown; repository: string; ref: string }>('SELECT policy, comparison, repository, ref FROM parity.runs WHERE id = $1', [stored.body.run.id]))[0]!;
    expect(row).toEqual({ policy: plain.policy, comparison: plain.comparison, repository: plain.run.git!.repository, ref: plain.run.git!.ref });
  });

  test('two scenarios whose identifiers are the same once sanitised are refused as duplicates, not stored as a conflict', async () => {
    const { token } = await workspace();
    const twins = [scenario('request:GET https://someone:one@host.example.test/x', [step('a')]), scenario('request:GET https://someone:two@host.example.test/x', [step('b')])];
    const res = await ingest(token.secret, makeReport({ scenarios: twins }));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'invalid_request', message: 'Invalid report: scenario ids must be unique within a run' });
    expect(await count('parity.runs')).toBe(0);
  });

  test('an over-limit scenario has its bodies stripped and is marked truncated', async () => {
    const { admin, token } = await workspace();
    process.env.PARITY_INGEST_MAX_SCENARIO_BYTES = '4096';
    const heavy = step('get', [difference('d1')]);
    heavy.baseline!.response!.body = { blob: 'x'.repeat(10_000) };
    heavy.candidate!.response!.body_text = 'y'.repeat(10_000);
    const res = await ingest(token.secret, makeReport({ scenarios: [scenario('heavy', [heavy]), scenario('light', [step('ok')])] }));
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    expect(run.body.scenarios.map((s: any) => s.truncated)).toEqual([true, false]);
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    const stored = detail.body.result;
    expect(stored.truncated).toBe(true);
    expect(stored.steps[0].baseline.response).toMatchObject({ truncated: true, status: 200 });
    expect(stored.steps[0].baseline.response.body).toBeUndefined();
    expect(stored.steps[0].candidate.response.body_text).toBeUndefined();
    expect(stored.steps[0].differences).toHaveLength(1);
  });

  test('NUL bytes in untrusted strings do not break ingestion', async () => {
    const { admin, token } = await workspace();
    const report = makeReport({ scenarios: [scenario('nul', [step('a')], { name: 'bad\u0000name', tags: ['t\u0000ag'] })] });
    const res = await ingest(token.secret, report);
    expect(res.status).toBe(201);
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    expect(run.body.scenarios[0].name).toBe('bad�name');
  });

  test('free plan: only the first project ingests; run list paginates newest first with filters', async () => {
    const { admin, project, token } = await workspace('pro');
    const second = await createProject(admin, 'second');
    const secondToken = await createToken(admin, second.id);
    await setPlan(admin.orgId, 'free');
    const blocked = await ingest(secondToken.secret, makeReport());
    expect(blocked.status).toBe(402);
    expect(blocked.body.error).toMatchObject({ code: 'plan_required', required_plan: 'pro', limit: 'max_projects' });
    for (let i = 0; i < 5; i++) {
      const res = await ingest(token.secret, makeReport({ startedAt: `2026-11-2${i}T10:00:00.000Z`, pullRequest: i < 2 ? 11 : 12, ...(i === 4 ? { scenarios: [scenario('ok', [step('a')])] } : {}) }));
      expect(res.status).toBe(201);
    }
    const base = `/api/orgs/${admin.orgId}/projects/${project.id}/runs`;
    const page1 = await call('GET', `${base}?limit=2`, { cookie: admin.cookie });
    expect(page1.body.runs.map((r: any) => r.started_at.slice(8, 10))).toEqual(['24', '23']);
    const page2 = await call('GET', `${base}?limit=2&cursor=${page1.body.next_cursor}`, { cookie: admin.cookie });
    const page3 = await call('GET', `${base}?limit=2&cursor=${page2.body.next_cursor}`, { cookie: admin.cookie });
    expect([...page2.body.runs, ...page3.body.runs].map((r: any) => r.started_at.slice(8, 10))).toEqual(['22', '21', '20']);
    expect(page3.body.next_cursor).toBeNull();
    expect((await call('GET', `${base}?verdict=pass`, { cookie: admin.cookie })).body.runs).toHaveLength(1);
    expect((await call('GET', `${base}?pr=11`, { cookie: admin.cookie })).body.runs).toHaveLength(2);
    expect((await call('GET', `${base}?verdict=maybe`, { cookie: admin.cookie })).status).toBe(400);
    expect((await call('GET', `${base}?cursor=garbage`, { cookie: admin.cookie })).status).toBe(400);
    expect((await call('GET', `${base}?limit=0`, { cookie: admin.cookie })).status).toBe(400);
  });
});

describe('artifacts', () => {
  const bigReport = (n = 12) =>
    makeReport({
      scenarios: Array.from({ length: n }, (_, i) => {
        const s = step('get', [difference(`d${i}`)]);
        s.baseline!.response!.body = { index: i, marker: MARKER, filler: `${i}`.repeat(600) };
        return scenario(`scenario-${i}`, [s]);
      }),
    });

  test('scenarios are packed into several chunks and every one reads back exactly', async () => {
    const { admin, token } = await workspace();
    process.env.PARITY_ARTIFACT_CHUNK_BYTES = '4096';
    const report = bigReport();
    const res = await ingest(token.secret, report);
    const runRow = (await query<{ artifact_prefix: string; chunk_count: number; data_key_id: string; artifact_bytes: number }>('SELECT artifact_prefix, chunk_count, data_key_id, artifact_bytes FROM parity.runs'))[0]!;
    expect(runRow.artifact_prefix).toMatch(new RegExp(`^parity/${admin.orgId}/prj_[0-9a-f]{16}/${res.body.run.id}$`));
    expect(runRow.chunk_count).toBeGreaterThan(2);
    expect(runRow.chunk_count).toBeLessThan(12);
    expect(runRow.data_key_id).toBe('k1');
    const blobs = await query<{ key: string; size: number }>('SELECT key, size FROM parity.blobs ORDER BY key');
    expect(blobs.map((b) => b.key).sort()).toEqual(Array.from({ length: runRow.chunk_count }, (_, i) => `${runRow.artifact_prefix}/${i}`).sort());
    expect(blobs.reduce((n, b) => n + b.size, 0)).toBe(runRow.artifact_bytes);
    // No payload column exists on scenario rows at all.
    const columns = (await query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'parity' AND table_name = 'scenarios'")).map((c) => c.column_name);
    expect(columns).not.toContain('payload');
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    expect(run.body.scenarios).toHaveLength(12);
    for (const [i, row] of run.body.scenarios.entries()) {
      const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${row.id}`, { cookie: admin.cookie });
      expect(detail.status).toBe(200);
      expect(detail.body.result).toEqual(JSON.parse(JSON.stringify(report.scenarios[i])));
    }
  });

  test('packing: target size respected, order preserved, an oversized scenario gets its own chunk', async () => {
    const items = [{ v: 'a'.repeat(300) }, { v: 'b'.repeat(300) }, { v: 'c'.repeat(5000) }, { v: 'd'.repeat(10) }];
    const packed = await packArtifacts('parity/o/p/r', items, 1000);
    expect(packed.placements).toEqual([
      { chunk_index: 0, chunk_offset: 0 },
      { chunk_index: 0, chunk_offset: 1 },
      { chunk_index: 1, chunk_offset: 0 },
      { chunk_index: 2, chunk_offset: 0 },
    ]);
    expect(packed.chunks.map((c) => c.key)).toEqual(['parity/o/p/r/0', 'parity/o/p/r/1', 'parity/o/p/r/2']);
    expect(await decryptJson(packed.chunks[0]!.bytes, 'parity/o/p/r/0')).toEqual(items.slice(0, 2));
    expect((await packArtifacts('p', [], 1000)).chunks).toEqual([]);
  });

  test('encryption: AES-256-GCM with a random IV, bound to its key path, tamper-evident, rotatable', async () => {
    const value = { secret: MARKER, n: 1 };
    const a = await encryptJson(value, 'parity/o/p/r/0');
    const b = await encryptJson(value, 'parity/o/p/r/0');
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(false); // random IV
    expect(Buffer.from(a.bytes).includes(MARKER)).toBe(false);
    expect(await decryptJson(a.bytes, 'parity/o/p/r/0')).toEqual(value);
    await expect(decryptJson(a.bytes, 'parity/o/p/r/1')).rejects.toThrow(); // moved to another key
    const flipped = new Uint8Array(a.bytes);
    flipped[flipped.length - 3]! ^= 1;
    await expect(decryptJson(flipped, 'parity/o/p/r/0')).rejects.toThrow();
    // Rotation: a new current key, the old one kept for reading.
    const oldKey = process.env.PARITY_DATA_KEY!;
    process.env.PARITY_DATA_KEY = Buffer.alloc(32, 9).toString('base64');
    process.env.PARITY_DATA_KEY_ID = 'k2';
    await expect(decryptJson(a.bytes, 'parity/o/p/r/0')).rejects.toThrow(/No data key with id "k1"/);
    process.env.PARITY_DATA_KEYS_PREVIOUS = `k1:${oldKey}`;
    expect(await decryptJson(a.bytes, 'parity/o/p/r/0')).toEqual(value);
    expect((await encryptJson(value, 'x')).keyId).toBe('k2');
  });

  test('the data key is mandatory in production and must be 32 bytes', () => {
    const env = process.env as Record<string, string | undefined>;
    const saved = env.PARITY_DATA_KEY;
    try {
      env.PARITY_DATA_KEY = Buffer.alloc(16).toString('base64');
      expect(() => dataKey()).toThrow(/32 bytes/);
      delete env.PARITY_DATA_KEY;
      expect(dataKey().id).toBe('dev');
      env.NODE_ENV = 'production';
      expect(() => dataKey()).toThrow(/required in production/);
    } finally {
      env.NODE_ENV = 'test';
      env.PARITY_DATA_KEY = saved;
    }
  });

  test('encryption at rest: the plaintext marker is in no stored byte — Postgres blob store', async () => {
    const { token } = await workspace();
    expect((await ingest(token.secret, bigReport(3))).status).toBe(201);
    const blobs = await query<{ data: Uint8Array }>('SELECT data FROM parity.blobs');
    expect(blobs.length).toBeGreaterThan(0);
    for (const blob of blobs) expect(Buffer.from(blob.data).includes(MARKER)).toBe(false);
    // Nor in any table row of the run.
    for (const table of ['parity.runs', 'parity.scenarios', 'parity.run_differences', 'parity.audit_log']) {
      expect(JSON.stringify(await query(`SELECT * FROM ${table}`)), table).not.toContain(MARKER);
    }
  });

  test('encryption at rest and round-trip — R2 blob store (S3 API, injected fetch)', async () => {
    const { admin, token } = await workspace();
    const s3 = fakeS3();
    setBlobStoreForTests(s3.store);
    const res = await ingest(token.secret, bigReport(3));
    expect(res.status).toBe(201);
    expect(await count('parity.blobs')).toBe(0);
    expect(s3.objects.size).toBe(1);
    for (const [key, bytes] of s3.objects) {
      expect(key).toMatch(new RegExp(`^/parity-artifacts/parity/${admin.orgId}/prj_[0-9a-f]+/${res.body.run.id}/0$`));
      expect(Buffer.from(bytes).includes(MARKER)).toBe(false);
    }
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[1].id}`, { cookie: admin.cookie });
    expect(detail.body.result.steps[0].baseline.response.body.marker).toBe(MARKER);
    // Deleting the run deletes the objects.
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie })).status).toBe(200);
    expect(s3.objects.size).toBe(0);
  });

  test('R2 adapter: SigV4-signed requests to <endpoint>/<bucket>/<key>, no credentials in the URL', async () => {
    const s3 = fakeS3();
    await s3.store.put('parity/org_1/prj 1/run_1/0', new Uint8Array([1, 2, 3]));
    expect(await s3.store.get('parity/org_1/prj 1/run_1/0')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await s3.store.get('parity/missing')).toBeNull();
    await s3.store.delete(['parity/org_1/prj 1/run_1/0', 'parity/never-existed']);
    expect(s3.objects.size).toBe(0);
    const put = s3.requests[0]!;
    expect(put.method).toBe('PUT');
    expect(put.url).toBe('https://acct123.r2.cloudflarestorage.com/parity-artifacts/parity/org_1/prj%201/run_1/0');
    const authz = put.headers.get('authorization')!;
    expect(authz).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATEST\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/);
    expect(put.headers.get('x-amz-date')).toMatch(/^\d{8}T\d{6}Z$/);
    expect(put.headers.get('x-amz-content-sha256')).toBeTruthy();
    for (const r of s3.requests) {
      expect(r.url).not.toContain('secret-value');
      expect(r.headers.get('authorization')).not.toContain('secret-value');
    }
    expect(s3.requests.map((r) => r.method)).toEqual(['PUT', 'GET', 'GET', 'DELETE', 'DELETE']);
    // R2_ENDPOINT makes any S3-compatible store work.
    const urls: string[] = [];
    const custom = createR2BlobStore({ endpoint: 'http://minio.local:9000/', accessKeyId: 'a', secretAccessKey: 'b', bucket: 'bkt', region: 'us-east-1', fetch: (async (input: Request) => { urls.push(input.url); return new Response(null, { status: 200 }); }) as never });
    await custom.put('k/1', new Uint8Array([1]));
    expect(urls).toEqual(['http://minio.local:9000/bkt/k/1']);
    expect(() => createR2BlobStore({ accessKeyId: 'a', secretAccessKey: 'b', bucket: 'c' })).toThrow(/R2_ACCOUNT_ID or R2_ENDPOINT/);
    // Errors never carry the signed request.
    s3.state.failDeletes = true;
    s3.objects.set('/parity-artifacts/x', new Uint8Array([1]));
    await expect(s3.store.delete(['x'])).rejects.toBeInstanceOf(BlobStoreError);
    const failing = createR2BlobStore({ accountId: 'a', accessKeyId: 'a', secretAccessKey: 'topsecret', bucket: 'c', fetch: (async () => { throw new Error('ECONNRESET topsecret'); }) as never });
    await expect(failing.get('k')).rejects.toThrow(/^Blob store unreachable \(GET\)$/);
  });

  test('the blob store is selected by environment variables only', async () => {
    const { getBlobStore } = await import('../src/server/adapters/blob/index.ts');
    expect(getBlobStore().name).toBe('postgres');
    process.env.BLOB_STORE = 'r2';
    expect(() => getBlobStore()).toThrow(/requires the PARITY_ARTIFACTS bucket binding \(Workers\) or R2_ACCESS_KEY_ID/);
    Object.assign(process.env, { R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'b' });
    expect(getBlobStore().name).toBe('r2');
    delete process.env.BLOB_STORE;
    expect(config.blobStore).toBe('r2'); // implied by R2_BUCKET + key
    process.env.BLOB_STORE = 'postgres';
    expect(getBlobStore().name).toBe('postgres');
    process.env.BLOB_STORE = 'ftp';
    expect(() => config.blobStore).toThrow(/BLOB_STORE must be one of/);
  });

  test('a failed blob write fails the ingest cleanly: 503, no run, no rows, no leftover chunks', async () => {
    const { admin, token } = await workspace();
    process.env.PARITY_ARTIFACT_CHUNK_BYTES = '2048';
    const s3 = fakeS3();
    s3.state.failPutAfter = 2;
    setBlobStoreForTests(s3.store);
    const report = bigReport(10);
    const res = await ingest(token.secret, report);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('storage_unavailable');
    expect(res.headers.get('retry-after')).toBe('30');
    expect(await count('parity.runs')).toBe(0);
    expect(await count('parity.scenarios')).toBe(0);
    expect(await count('parity.run_differences')).toBe(0);
    expect(s3.objects.size).toBe(0);
    expect((await auditActions(admin.orgId)).includes('ingest.run')).toBe(false);
    // The client's retry succeeds once storage is back, as a fresh run.
    s3.state.failPutAfter = Infinity;
    const retry = await ingest(token.secret, report);
    expect(retry.status).toBe(201);
    expect(retry.body.duplicate).toBe(false);
    expect(s3.objects.size).toBeGreaterThan(1);
  });

  test('a failed database write after the blobs were written removes them again', async () => {
    const { token } = await workspace();
    const report = makeReport();
    const store = createPostgresBlobStore();
    let puts = 0;
    const counting: BlobStore = { ...store, name: 'memory', put: async (k, d) => { puts++; await store.put(k, d); } };
    setBlobStoreForTests(counting);
    // Make the transaction fail after the run row was inserted: no difference row can satisfy this.
    await query('ALTER TABLE parity.run_differences ADD CONSTRAINT test_kind_short CHECK (length(kind) < 3)');
    try {
      const res = await ingest(token.secret, report);
      expect(res.status).toBe(500);
      expect(res.body.error).toEqual({ code: 'internal', message: 'Internal server error' });
      expect(puts).toBe(1);
      expect(await count('parity.runs')).toBe(0);
      expect(await count('parity.blobs')).toBe(0);
    } finally {
      await query('ALTER TABLE parity.run_differences DROP CONSTRAINT test_kind_short');
    }
  });

  test('deleting a run, a project, and unreadable artifacts', async () => {
    const { admin, project, token } = await workspace();
    const a = (await ingest(token.secret, makeReport())).body.run.id;
    const b = (await ingest(token.secret, makeReport())).body.run.id;
    expect(await count('parity.blobs')).toBe(2);
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/runs/${a}`, { cookie: admin.cookie })).status).toBe(200);
    expect((await query<{ key: string }>('SELECT key FROM parity.blobs')).map((r) => r.key)).toEqual([`parity/${admin.orgId}/${project.id}/${b}/0`]);
    expect((await call('GET', `/api/orgs/${admin.orgId}/runs/${a}`, { cookie: admin.cookie })).status).toBe(404);
    expect(await auditActions(admin.orgId)).toContain('run.delete');

    // A chunk that vanished from the store is a clean 404, not a crash.
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${b}`, { cookie: admin.cookie });
    await query('DELETE FROM parity.blobs');
    const gone = await call('GET', `/api/orgs/${admin.orgId}/runs/${b}/scenarios/${run.body.scenarios[0].id}`, { cookie: admin.cookie });
    expect(gone.status).toBe(404);
    expect(gone.body.error.code).toBe('artifact_missing');

    const c = (await ingest(token.secret, makeReport())).body.run.id;
    expect(await count('parity.blobs')).toBe(1);
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/projects/${project.id}`, { cookie: admin.cookie })).status).toBe(200);
    await flushBackground();
    expect(await count('parity.blobs')).toBe(0);
    expect(await count('parity.runs')).toBe(0);
    expect(await count('parity.blob_purge_queue')).toBe(0);
    expect(c).toMatch(/^run_/);
  });

  test('when the store cannot delete right now, the keys stay queued and the next drain removes them', async () => {
    const { admin, token } = await workspace();
    const s3 = fakeS3();
    setBlobStoreForTests(s3.store);
    const run = (await ingest(token.secret, makeReport())).body.run.id;
    s3.state.failDeletes = true;
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/runs/${run}`, { cookie: admin.cookie })).status).toBe(200);
    await flushBackground();
    expect(s3.objects.size).toBe(1);
    expect(await count('parity.blob_purge_queue')).toBe(1);
    s3.state.failDeletes = false;
    expect(await drainBlobPurgeQueue()).toBe(1);
    expect(s3.objects.size).toBe(0);
    expect(await count('parity.blob_purge_queue')).toBe(0);
    expect(chunkKey('a/b', 3)).toBe('a/b/3');
  });

  test('another organisation cannot read a scenario even with every id', async () => {
    const a = await workspace();
    const b = await actor();
    const run = (await ingest(a.token.secret, makeReport())).body.run.id;
    const row = (await call('GET', `/api/orgs/${a.org}/runs/${run}`, { cookie: a.admin.cookie })).body.scenarios[0].id;
    expect((await call('GET', `/api/orgs/${b.orgId}/runs/${run}/scenarios/${row}`, { cookie: b.cookie })).status).toBe(404);
    expect((await call('GET', `/api/orgs/${a.org}/runs/${run}/scenarios/${row}`, { cookie: b.cookie })).status).toBe(404);
  });
});
