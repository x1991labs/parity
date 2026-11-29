/**
 * Managed execution, control-plane side: the gate, admission, the executor's
 * protocol, leases, cancellation, idempotent results and settlement.
 *
 * Everything goes through the real route handlers. The executor is a stand-in
 * that signs as the crate does (managed-helpers.ts); the real binary is in
 * managed-e2e.test.ts. Keys are generated here.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { Lexer } from 'yaml';
import { runCron } from '../src/server/cron.ts';
import { exec, query } from '../src/server/db.ts';
import { CHECK_ASKED_NOTHING, CREDENTIALS_NOT_CHECKED, classifyResult, credentialCheck, preflightRejection, reportDisclosure } from '../src/server/managed/executor.ts';
import { MAX_PLAN_CONFIG_BYTES, PLAN_READ_BLANK_LINES, PLAN_READ_DEPTH, PLAN_READ_LEXEMES, PREFLIGHT_NOT_BOOLEAN, PREFLIGHT_REQUIRED, planPreflight, sweepManagedRuns, timingIsConsistent } from '../src/server/managed/runs.ts';
import { EXECUTOR_PATH, b64, cancelPayload, fromUtf8, jobPayload, openSealed, randomBytes, sha256Hex, signEnvelope, signRequest, unb64, utf8, type Envelope, type WireJob } from '../src/server/managed/wire.ts';
import { setInternalTokenForTests } from '../src/server/queue-protocol.ts';
import { heldOpen, spentInPeriod, periodOf, verifyOpenReservations, type LedgerEntry } from '../src/server/usage-ledger.ts';
import { ROUTE_PATTERNS, actor, auditActions, call, colleague, createProject, makeReport, resetDb, routeMethods, setPlan, setRoleOverride, shutdown, type Actor, type Result } from './helpers.ts';
import {
  EXECUTOR_ID,
  ageHandOut,
  challenge,
  check,
  destinationsPath,
  enableManaged,
  executorPost,
  newKeys,
  openCredentials,
  openJob,
  poll,
  pollBody,
  postResult,
  postResultMessage,
  probeResultMessage,
  publish,
  resultMessage,
  runRow,
  verified,
} from './managed-helpers.ts';

const KEYS = newKeys();
const BASE = 'https://api.acme-shop.com';
const CAND = 'https://staging.acme-shop.com:8443';
const RATE = 50; // µ$ per runner-second
const SECRET = 'tok_live_SECRET_do_not_store_1234567890';
const PLAN = { config: 'version: 1\nenvironments:\n  baseline:\n    url: https://api.acme-shop.com\n    auth:\n      bearer: ${BASELINE_TOKEN}\n  candidate:\n    url: https://staging.acme-shop.com:8443\n', files: { 'requests.yaml': '- {name: orders, path: /orders}\n' } };

function lexemesIn(text: string): number {
  let count = 0;
  for (const _lexeme of new Lexer().lex(text)) count += 1;
  return count;
}

beforeEach(async () => {
  await resetDb();
  enableManaged(KEYS);
});
afterAll(shutdown);

interface Scene {
  admin: Actor;
  project: any;
  runs: string;
}

async function scene(plan: 'pro' | 'team' = 'pro'): Promise<Scene> {
  const admin = await actor();
  await setPlan(admin.orgId, plan);
  const project = await createProject(admin);
  await verified(admin, BASE);
  await verified(admin, CAND);
  return { admin, project, runs: `/api/orgs/${admin.orgId}/managed/runs` };
}

const runBody = (s: Scene, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ project: s.project.id, baseline: BASE, candidate: CAND, plan: PLAN, ...extra });
const admit = (s: Scene, extra: Record<string, unknown> = {}, who: Actor = s.admin): Promise<Result> => call('POST', s.runs, { cookie: who.cookie, body: runBody(s, extra) });

async function admitted(s: Scene, extra: Record<string, unknown> = {}): Promise<any> {
  const res = await admit(s, extra);
  if (res.status !== 201) throw new Error(`not admitted: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.run;
}

/** Admits a run and collects it as the executor would. */
async function dispatched(s: Scene, extra: Record<string, unknown> = {}): Promise<{ run: any; job: WireJob; envelope: Envelope }> {
  const run = await admitted(s, extra);
  const res = await poll(KEYS);
  if (res.status !== 200 || res.body.jobs.length !== 1) throw new Error(`not handed out: ${res.status} ${JSON.stringify(res.body)}`);
  const envelope = res.body.jobs[0] as Envelope;
  return { run, job: openJob(KEYS, envelope), envelope };
}

const ledger = (orgId: string): Promise<LedgerEntry[]> => query<LedgerEntry>('SELECT * FROM x1991.usage_ledger WHERE org_id = $1 ORDER BY seq', [orgId]);
const kinds = async (orgId: string): Promise<string[]> => (await ledger(orgId)).map((e) => e.kind);
const closing = async (orgId: string, runId: string): Promise<LedgerEntry> => (await ledger(orgId)).find((e) => e.subject_id === runId && (e.kind === 'settlement' || e.kind === 'release'))!;
const getRun = (s: Scene, id: string, who: Actor = s.admin): Promise<Result> => call('GET', `${s.runs}/${id}`, { cookie: who.cookie });

const INTERNAL = 'internal-test-token';
const operator = (method: 'GET' | 'POST', body?: unknown): Promise<Result> => {
  setInternalTokenForTests(INTERNAL);
  return call(method, '/api/internal/managed/dispatch', { headers: { authorization: `Bearer ${INTERNAL}` }, origin: null, ...(body === undefined ? {} : { body }) });
};

// ---- the gate -------------------------------------------------------------------------------

describe('managed execution stays off', () => {
  /** Every route file that touches the managed modules, found by reading the source, so a new one cannot be forgotten. */
  const managedPatterns = ROUTE_PATTERNS.filter((pattern) => readFileSync(new URL(`../src/app${pattern}/route.ts`, import.meta.url), 'utf8').includes('@/server/managed/'));

  test('the routes this work added are exactly these', () => {
    expect(managedPatterns).toEqual([
      '/api/internal/managed/dispatch',
      '/api/orgs/[org]/managed/destinations',
      '/api/orgs/[org]/managed/destinations/[destination]',
      '/api/orgs/[org]/managed/destinations/[destination]/check',
      '/api/orgs/[org]/managed/runs',
      '/api/orgs/[org]/managed/runs/[run]',
      '/api/orgs/[org]/managed/runs/[run]/cancel',
      '/api/v1/executor/poll',
      '/api/v1/executor/probe-results',
      '/api/v1/executor/progress',
      '/api/v1/executor/results',
    ]);
  });

  test('with the gate shut every one of them answers "not available", to a fully authorised caller, and nothing is written', async () => {
    // Everything a caller could bring: an admin of a Team workspace with verified destinations and a
    // queued run, the operator's credentials, and a correctly signed executor request.
    const s = await scene('team');
    const run = await admitted(s, { credentials: { BASELINE_TOKEN: SECRET } });
    const destinations = (await call('GET', destinationsPath(s.admin), { cookie: s.admin.cookie })).body.destinations;
    setInternalTokenForTests(INTERNAL);
    const before = JSON.stringify(await query('SELECT * FROM parity.managed_runs UNION ALL SELECT * FROM parity.managed_runs WHERE false'));
    const beforeLedger = (await ledger(s.admin.orgId)).length;
    const beforeAudit = (await auditActions(s.admin.orgId)).length;

    for (const shut of [undefined, '0', 'true', 'yes', ' 1 2']) {
      if (shut === undefined) delete process.env.PARITY_MANAGED_EXECUTION;
      else process.env.PARITY_MANAGED_EXECUTION = shut;
      let handlers = 0;
      for (const pattern of managedPatterns) {
        for (const method of await routeMethods(pattern)) {
          handlers++;
          const path = pattern.replace('[org]', s.admin.orgId).replace('[destination]', destinations[0].id).replace('[run]', run.id);
          let res: Result;
          if (pattern.startsWith('/api/v1/executor/')) {
            const protocolPath = pattern.replace('/api', '');
            const body =
              protocolPath === EXECUTOR_PATH.results
                ? JSON.stringify(signEnvelope('result', utf8(JSON.stringify(resultMessage({ job_id: run.id, tenant_id: s.admin.orgId, nonce: 'n'.repeat(32) }))), KEYS.executorSeed))
                : protocolPath === EXECUTOR_PATH.probeResults
                  ? // A well-formed, correctly signed probe result: the gate answers before it is even opened.
                    JSON.stringify(signEnvelope('probe_result', utf8(JSON.stringify(probeResultMessage({ version: 1, probe_id: 'prb_x', tenant_id: s.admin.orgId, executor_id: EXECUTOR_ID, issued_at: 0, expires_at: 0, nonce: 'n'.repeat(32), origin: { scheme: 'https', host: 'api.acme-shop.com', port: 443 }, challenge_id: '0'.repeat(32), expected_body_sha256: '0'.repeat(64), timeout_ms: 5000, max_body_bytes: 1024 }, { answered: true, matched: true, address: '93.184.216.34', failure: 'none' }))), KEYS.executorSeed))
                  : pollBody({ capabilities: ['probe'] });
            res = await executorPost(KEYS, protocolPath, body);
          } else if (pattern.startsWith('/api/internal/')) {
            res = await call(method, path, { headers: { authorization: `Bearer ${INTERNAL}` }, origin: null, ...(method === 'POST' ? { body: { paused: true } } : {}) });
          } else {
            res = await call(method, path, { cookie: s.admin.cookie, ...(method === 'POST' ? { body: pattern.endsWith('/runs') ? runBody(s) : { url: 'https://new.acme-shop.com' } } : {}) });
          }
          expect(res.status, `${method} ${pattern} with PARITY_MANAGED_EXECUTION=${shut}`).toBe(503);
          expect(res.body.error.code, `${method} ${pattern}`).toBe('managed_execution_disabled');
        }
      }
      expect(handlers).toBe(14);
    }
    // Also without any credentials at all: the same answer, so the gate says nothing about who is asking.
    expect((await call('GET', s.runs)).status).toBe(503);
    expect((await call('POST', '/api/v1/executor/poll', { raw: '{}', origin: null })).status).toBe(503);

    expect(JSON.stringify(await query('SELECT * FROM parity.managed_runs UNION ALL SELECT * FROM parity.managed_runs WHERE false'))).toBe(before);
    expect((await ledger(s.admin.orgId)).length).toBe(beforeLedger);
    expect((await auditActions(s.admin.orgId)).length).toBe(beforeAudit);
    expect(await query('SELECT * FROM parity.managed_settings')).toEqual([]);
    expect(await query('SELECT * FROM parity.managed_executors')).toEqual([]);
    expect(await query('SELECT * FROM parity.managed_probes')).toEqual([]);
  });

  test('Free has no managed execution, whatever the gate says', async () => {
    const free = await actor();
    const project = await createProject(free);
    for (const res of [
      await call('POST', `/api/orgs/${free.orgId}/managed/runs`, { cookie: free.cookie, body: { project: project.id, baseline: BASE, candidate: CAND, plan: PLAN } }),
      await call('GET', `/api/orgs/${free.orgId}/managed/runs`, { cookie: free.cookie }),
    ]) {
      expect(res.status).toBe(402);
      expect(res.body.error).toMatchObject({ code: 'plan_required', capability: 'managed_execution', current_plan: 'free' });
    }
    expect(await query('SELECT id FROM parity.managed_runs')).toEqual([]);
  });

  test('with the gate open but no keys configured, nothing can be admitted or handed out', async () => {
    const s = await scene();
    for (const name of ['PARITY_MANAGED_DISPATCH_SIGNING_KEY', 'PARITY_MANAGED_EXECUTOR_SEALING_PUBLIC_KEY', 'PARITY_MANAGED_EXECUTOR_SIGNING_PUBLIC_KEYS', 'PARITY_MANAGED_EXECUTOR_ID']) {
      const saved = process.env[name];
      delete process.env[name];
      const res = await admit(s);
      expect(res.status, name).toBe(503);
      expect(res.body.error.code, name).toBe('managed_execution_unconfigured');
      expect(res.body.error.message, name).toContain(name);
      expect((await poll(KEYS)).status, name).toBe(503);
      process.env[name] = saved;
    }
    process.env.PARITY_MANAGED_DISPATCH_SIGNING_KEY = 'not-a-key';
    const bad = await admit(s);
    expect(bad.body.error.code).toBe('managed_execution_unconfigured');
    expect(JSON.stringify(bad.body)).not.toContain('not-a-key');
    expect(await kinds(s.admin.orgId)).toEqual([]);
  });

  test('the time limits fit inside a reservation, so the ledger never releases a run that is still going', () => {
    expect(timingIsConsistent()).toBe(true);
    process.env.PARITY_MANAGED_QUEUE_TTL_S = '900';
    expect(timingIsConsistent()).toBe(false);
  });
});

// ---- admission ---------------------------------------------------------------------------------

describe('admission', () => {
  test('a run for two verified origins is reserved for its maximum duration and queued', async () => {
    const s = await scene();
    const res = await admit(s, { credentials: { BASELINE_TOKEN: SECRET } });
    expect(res.status).toBe(201);
    expect(res.body.run).toMatchObject({ status: 'queued', baseline: BASE, candidate: CAND, credential_names: ['BASELINE_TOKEN'], max_duration_ms: 900_000, usage: null, run_id: null });
    expect(res.body.run.id).toMatch(/^mrun_[0-9a-f]{24}$/);
    // 900 runner-seconds at the provisional rate: $0.045 held, nothing spent.
    expect(res.body.cost).toMatchObject({ status: 'reserved', reserved_units: 900, reserved_micro_usd: 900 * RATE, billed_units: 0, billable_micro_usd: 0 });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(900 * RATE);
    expect(await kinds(s.admin.orgId)).toEqual(['reservation']);
    const row = await runRow(res.body.run.id);
    expect(row).toMatchObject({ org_id: s.admin.orgId, project_id: s.project.id, executor_id: EXECUTOR_ID, allow_mutations: false, handed_out_at: null, lease_expires_at: null });
    expect(row.limits).toMatchObject({ max_duration_ms: 900_000, max_requests: 10_000, max_response_bytes: 1_048_576, max_scenarios: 1_000, requests_per_second: 20 });
    expect((await auditActions(s.admin.orgId)).at(-1)).toBe('managed.run.created');
  });

  test('a shorter maximum reserves less; a longer one is cut to the plan\'s', async () => {
    const s = await scene();
    const short = await admit(s, { max_duration_s: 60 });
    expect(short.body.run.max_duration_ms).toBe(60_000);
    expect(short.body.cost.reserved_micro_usd).toBe(60 * RATE);
    const long = await admit(s, { max_duration_s: 86_400 });
    expect(long.body.run.max_duration_ms).toBe(900_000);
    expect(long.body.cost.reserved_micro_usd).toBe(900 * RATE);
  });

  test('credentials never reach the database, the audit log, the response or an error: only a sealed box and names do', async () => {
    const s = await scene();
    const res = await admit(s, { credentials: { BASELINE_TOKEN: SECRET, CANDIDATE_TOKEN: `${SECRET}-cand` } });
    expect(res.status).toBe(201);
    expect(res.text).not.toContain('SECRET');
    const everything = JSON.stringify([
      await query('SELECT * FROM parity.managed_runs'),
      await query('SELECT * FROM parity.audit_log'),
      await query('SELECT * FROM x1991.usage_ledger'),
      await query('SELECT * FROM parity.managed_settings'),
    ]);
    expect(everything).not.toContain('SECRET');
    expect(everything).not.toContain(Buffer.from(SECRET).toString('base64').slice(0, 24));
    const row = await runRow(res.body.run.id);
    expect(row.credential_names).toEqual(['BASELINE_TOKEN', 'CANDIDATE_TOKEN']);
    expect(Buffer.from(unb64(row.sealed_credentials!)!).includes(Buffer.from('SECRET'))).toBe(false);
    // The control plane's own key does not open it; the executor's does.
    expect(openSealed(KEYS.dispatchSeed, unb64(row.sealed_credentials!)!)).toBeNull();
    expect(JSON.parse(fromUtf8(openSealed(KEYS.sealingSecret, unb64(row.sealed_credentials!)!)!))).toEqual({
      job_id: row.id,
      tenant_id: s.admin.orgId,
      nonce: row.nonce,
      values: { BASELINE_TOKEN: SECRET, CANDIDATE_TOKEN: `${SECRET}-cand` },
    });
    expect((await getRun(s, row.id)).text).not.toContain('SECRET');
    expect((await call('GET', s.runs, { cookie: s.admin.cookie })).text).not.toContain('sealed');

    // A refused request does not echo what it was given either.
    for (const bad of [{ credentials: { 'BAD NAME': SECRET } }, { credentials: { TOKEN: SECRET }, plan: { config: '' } }, { credentials: { TOKEN: SECRET }, baseline: 'https://10.0.0.1' }, { credentials: { TOKEN: `${SECRET}${'x'.repeat(9000)}` } }]) {
      const refused = await admit(s, bad);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.text).not.toContain('SECRET');
    }
  });

  test('a run that needs no credentials carries none', async () => {
    const s = await scene();
    const run = await admitted(s);
    expect((await runRow(run.id)).sealed_credentials).toBeNull();
    const { job } = { job: openJob(KEYS, (await poll(KEYS)).body.jobs[0]) };
    expect('sealed_credentials' in job).toBe(false);
  });

  test('an unverified host, an expired verification, a revoked one and another workspace\'s verified host are all refused, and nothing is reserved', async () => {
    const s = await scene();
    const other = await scene();
    // Verified by the OTHER workspace only.
    await verified(other.admin, 'https://partner.example.org');
    const cases: [Record<string, unknown>, string][] = [
      [{ candidate: 'https://unverified.acme-shop.com' }, 'destination_not_verified'],
      [{ baseline: 'https://partner.example.org' }, 'destination_not_verified'],
      [{ candidate: 'https://staging.acme-shop.com' }, 'destination_not_verified'], // the verified origin is :8443
      [{ baseline: 'https://v2.api.acme-shop.com' }, 'destination_not_verified'],
    ];
    for (const [extra, code] of cases) {
      const res = await admit(s, extra);
      expect(res.status, JSON.stringify(extra)).toBe(403);
      expect(res.body.error.code, JSON.stringify(extra)).toBe(code);
    }
    // A challenge that was issued but never met.
    const pending = await challenge(s.admin, 'https://pending.acme-shop.com');
    expect((await admit(s, { candidate: pending.origin })).body.error.code).toBe('destination_not_verified');
    // Expired.
    await exec(`UPDATE parity.managed_destinations SET verified_until = $1 WHERE org_id = $2 AND host = 'staging.acme-shop.com'`, [Date.now() - 1000, s.admin.orgId]);
    expect((await admit(s)).body.error).toMatchObject({ code: 'destination_expired', origin: CAND });
    // Revoked.
    const list = (await call('GET', destinationsPath(s.admin), { cookie: s.admin.cookie })).body.destinations;
    await call('DELETE', `${destinationsPath(s.admin)}/${list.find((d: any) => d.host === 'api.acme-shop.com').id}`, { cookie: s.admin.cookie });
    expect((await admit(s)).body.error.code).toBe('destination_revoked');
    for (const bad of ['https://10.0.0.1', 'https://localhost', 'https://api.acme-shop.com/v1']) expect((await admit(s, { baseline: bad })).status).toBe(400);
    // Plain http is not a managed-execution destination, even for a host this workspace verified over https.
    for (const side of ['baseline', 'candidate']) {
      const plain = await admit(s, { [side]: 'http://api.acme-shop.com' });
      expect(plain.status).toBe(400);
      expect(plain.body.error).toMatchObject({ code: 'destination_refused', reason: 'plaintext_unsupported' });
    }

    expect(await query('SELECT id FROM parity.managed_runs WHERE org_id = $1', [s.admin.orgId])).toEqual([]);
    expect(await kinds(s.admin.orgId)).toEqual([]);
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
  });

  test('the hard spending limit admits exactly the runs it can cover, however many arrive at once', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '100';
    // Room for exactly three maximum-length runs: 3 × 900 s × 50 µ$.
    const limit = await call('PUT', `/api/orgs/${s.admin.orgId}/managed-usage/limit`, { cookie: s.admin.cookie, body: { limit_micro_usd: 3 * 900 * RATE } });
    expect(limit.status).toBe(200);
    const results = await Promise.all(Array.from({ length: 12 }, () => admit(s)));
    const ok = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status !== 201);
    expect(ok).toHaveLength(3);
    expect(refused).toHaveLength(9);
    for (const r of refused) {
      expect(r.status).toBe(402);
      expect(r.body.error.code).toBe('spending_limit_reached');
    }
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(3 * 900 * RATE);
    expect((await query('SELECT id FROM parity.managed_runs WHERE org_id = $1', [s.admin.orgId])).length).toBe(3);
    expect(await verifyOpenReservations()).toEqual([]);
    // A limit of zero switches it off for the workspace.
    const zero = await scene();
    await call('PUT', `/api/orgs/${zero.admin.orgId}/managed-usage/limit`, { cookie: zero.admin.cookie, body: { limit_micro_usd: 0 } });
    expect((await admit(zero)).body.error.code).toBe('spending_limit_zero');
  });

  test('the concurrency limit is named, and a refused run leaves no reservation behind', async () => {
    const s = await scene();
    for (let i = 0; i < 3; i++) expect((await admit(s, { max_duration_s: 10 })).status).toBe(201);
    const fourth = await admit(s, { max_duration_s: 10 });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error).toMatchObject({ code: 'concurrency_limit', limit: 'concurrent_runs', value: 3 });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(3 * 10 * RATE);
    expect((await kinds(s.admin.orgId)).filter((k) => k === 'reservation')).toHaveLength(3);
    // Racing for the last place: exactly one gets it.
    const t = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '1';
    const race = await Promise.all(Array.from({ length: 6 }, () => admit(t, { max_duration_s: 10 })));
    expect(race.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await heldOpen(t.admin.orgId, 'parity')).toBe(10 * RATE);
  });

  test('the daily ceilings are named: per workspace and for the whole service', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_RUNS_PER_DAY = '2';
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '100';
    expect((await admit(s, { max_duration_s: 5 })).status).toBe(201);
    expect((await admit(s, { max_duration_s: 5 })).status).toBe(201);
    const third = await admit(s, { max_duration_s: 5 });
    expect(third.status).toBe(429);
    expect(third.body.error).toMatchObject({ code: 'quota_exceeded', limit: 'managed_runs_per_day' });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(2 * 5 * RATE);

    process.env.PARITY_MANAGED_RUNS_PER_DAY = '200';
    process.env.PARITY_MANAGED_GLOBAL_RUNS_PER_DAY = '2';
    const other = await scene();
    const blocked = await admit(other, { max_duration_s: 5 });
    expect(blocked.status).toBe(503);
    expect(blocked.body.error).toMatchObject({ code: 'service_limit_reached', limit: 'global_managed_runs_per_day' });
    expect(await kinds(other.admin.orgId)).toEqual([]);
  });

  test('a plan may not name files outside the job, and the request is bounded', async () => {
    const s = await scene();
    for (const name of ['../etc/passwd', '/etc/passwd', '.env', 'a/../../b', 'a/b/c/d/e.yaml', 'sp ace.yaml', '', 'a//b.yaml', 'dir/.hidden']) {
      const res = await admit(s, { plan: { config: PLAN.config, files: { [name]: 'x' } } });
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
    expect((await admit(s, { plan: { config: PLAN.config, files: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${i}.yaml`, 'x'])) } })).status).toBe(400);
    expect((await admit(s, { plan: { config: PLAN.config, files: { 'big.yaml': 'x'.repeat(2 * 1024 * 1024) } } })).status).toBe(400);
    expect((await admit(s, { credentials: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`T${i}`, 'v'])) })).status).toBe(400);
    expect((await admit(s, { project: 'prj_nope' })).status).toBe(404);
    expect(await kinds(s.admin.orgId)).toEqual([]);
  });

  test('a member may start and cancel a run; a viewer may only look; another workspace sees nothing', async () => {
    const s = await scene('team');
    const member = await colleague(s.admin);
    const viewer = await colleague(s.admin);
    await setRoleOverride(s.admin.orgId, viewer.userId, 'viewer');
    const run = (await admit(s, {}, member)).body.run;
    expect(run.status).toBe('queued');
    expect((await admit(s, {}, viewer)).status).toBe(403);
    expect((await getRun(s, run.id, viewer)).status).toBe(200);
    expect((await call('POST', `${s.runs}/${run.id}/cancel`, { cookie: viewer.cookie })).status).toBe(403);

    const outsider = await scene('team');
    expect((await call('GET', `${outsider.runs}/${run.id}`, { cookie: outsider.admin.cookie })).status).toBe(404);
    expect((await call('GET', `${s.runs}/${run.id}`, { cookie: outsider.admin.cookie })).status).toBe(404);
    expect((await call('POST', `${outsider.runs}/${run.id}/cancel`, { cookie: outsider.admin.cookie })).status).toBe(404);
    expect((await call('GET', outsider.runs, { cookie: outsider.admin.cookie })).body.runs).toEqual([]);
    // A project of another workspace cannot be named.
    expect((await admit(outsider, { project: s.project.id })).status).toBe(404);
    expect((await runRow(run.id)).status).toBe('queued');
  });
});

// ---- the executor is who it says it is --------------------------------------------------------------

describe('executor requests are authenticated by signature, timestamp and nonce', () => {
  test('an unsigned, mis-signed, mis-addressed or altered request is given nothing', async () => {
    const s = await scene();
    await admitted(s);
    const impostor = newKeys();
    const body = pollBody();
    const refused: Promise<Result>[] = [
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { headers: { 'x-parity-signature': null } }),
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { headers: { 'x-parity-key-id': null } }),
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { headers: { 'x-parity-executor': null } }),
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { seed: impostor.executorSeed }),
      // The dispatch key is not the executor's key.
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { seed: KEYS.dispatchSeed }),
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { executorId: 'exec-other' }),
      // A signature made for another endpoint, or for this application's route path instead of the protocol path.
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { signedPath: EXECUTOR_PATH.results }),
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { signedPath: '/api/v1/executor/poll' }),
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { headers: { 'x-parity-signature': b64(randomBytes(64)) } }),
      executorPost(KEYS, EXECUTOR_PATH.poll, body, { headers: { 'x-parity-signature': 'AAAA' } }),
    ];
    for (const res of await Promise.all(refused)) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('executor_unauthenticated');
    }
    // Signed correctly, then the body is changed on the way.
    const signed = signRequest('POST', EXECUTOR_PATH.poll, utf8(body), KEYS.executorSeed);
    const altered = await call('POST', '/api/v1/executor/poll', {
      raw: body.replace('"free_slots":2', '"free_slots":9'),
      origin: null,
      headers: { 'x-parity-executor': EXECUTOR_ID, 'x-parity-key-id': signed.keyId, 'x-parity-signature': signed.signature },
    });
    expect(altered.status).toBe(401);
    // The body names another executor than the header.
    expect((await poll(KEYS, { executorId: 'exec-other', headers: { 'x-parity-executor': EXECUTOR_ID } })).status).toBe(401);
    // Nothing was handed out, nothing recorded as a poll.
    expect((await query(`SELECT status FROM parity.managed_runs`)).map((r: any) => r.status)).toEqual(['queued']);
    expect(await query('SELECT * FROM parity.managed_executors')).toEqual([]);
    // The real executor still gets its job.
    expect((await poll(KEYS)).body.jobs).toHaveLength(1);
  });

  test('a request whose clock is more than a minute off is refused, and the answer names both clocks', async () => {
    await scene();
    const now = Math.floor(Date.now() / 1000);
    for (const sentAt of [now - 62, now + 62, 0]) {
      const res = await poll(KEYS, { sentAt });
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({ code: 'stale_request', sent_at: sentAt, tolerance_s: 60 });
      expect(Math.abs(res.body.error.server_time - now)).toBeLessThanOrEqual(2);
    }
    for (const sentAt of [now - 55, now + 55]) expect((await poll(KEYS, { sentAt })).status).toBe(204);
    // The skew at the last accepted poll is on record for the operator.
    const status = await operator('GET');
    expect(status.body.executors).toHaveLength(1);
    expect(status.body.executors[0]).toMatchObject({ executor_id: EXECUTOR_ID, version: '0.1.0', free_slots: 2 });
    expect(Math.abs(status.body.executors[0].clock_skew_s - 55)).toBeLessThanOrEqual(2);
  });

  test('a repeated request is refused: the nonce is single-use', async () => {
    const s = await scene();
    const body = pollBody({ freeSlots: 0 });
    expect((await executorPost(KEYS, EXECUTOR_PATH.poll, body)).status).toBe(204);
    const replay = await executorPost(KEYS, EXECUTOR_PATH.poll, body);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('replayed_request');
    // A nonce is the executor's, not global, and a new one works.
    expect((await poll(KEYS, { freeSlots: 0 })).status).toBe(204);
    // Progress reports are fresh in the same way.
    const { job } = await dispatched(s);
    const progress = JSON.stringify({ executor_id: EXECUTOR_ID, sent_at: Math.floor(Date.now() / 1000), nonce: 'progress-nonce-1', job_id: job.job_id, tenant_id: job.tenant_id, completed: 1, total: 4 });
    expect((await executorPost(KEYS, EXECUTOR_PATH.progress, progress)).body).toEqual({ accepted: true });
    expect((await executorPost(KEYS, EXECUTOR_PATH.progress, progress)).status).toBe(401);
  });

  test('a malformed body from the real executor key is a 400, not a crash', async () => {
    await scene();
    for (const body of ['', 'not json', '[]', '{"executor_id":"exec-test-1"}', JSON.stringify({ executor_id: EXECUTOR_ID, sent_at: 'now', nonce: 'x'.repeat(12), free_slots: 1 })]) {
      expect((await executorPost(KEYS, EXECUTOR_PATH.poll, body)).status, body).toBe(400);
    }
    expect((await executorPost(KEYS, EXECUTOR_PATH.results, 'not json')).status).toBe(400);
    expect((await executorPost(KEYS, EXECUTOR_PATH.poll, 'x'.repeat(70 * 1024))).status).toBe(413);
  });
});

// ---- hand-out ---------------------------------------------------------------------------------------

describe('hand-out', () => {
  test('a job is signed when it is handed out and carries exactly what the run was admitted with', async () => {
    const s = await scene();
    const before = Math.floor(Date.now() / 1000);
    const run = await admitted(s, { credentials: { BASELINE_TOKEN: SECRET }, max_duration_s: 120 });
    const res = await poll(KEYS);
    expect(res.status).toBe(200);
    expect(res.body.cancels).toEqual([]);
    expect(res.body.jobs).toHaveLength(1);
    expect(res.text).not.toContain('SECRET');
    const envelope = res.body.jobs[0] as Envelope;
    expect(Object.keys(envelope).sort()).toEqual(['key_id', 'payload', 'signature']);
    const job = openJob(KEYS, envelope);
    const row = await runRow(run.id);
    expect(job).toMatchObject({ version: 1, job_id: run.id, tenant_id: s.admin.orgId, executor_id: EXECUTOR_ID, nonce: row.nonce, allow_mutations: false, share: 'differences', plan: PLAN });
    expect(job.issued_at).toBeGreaterThanOrEqual(before);
    expect(job.expires_at - job.issued_at).toBe(60);
    expect(job.limits).toEqual({ max_duration_ms: 120_000, max_requests: 10_000, max_response_bytes: 1_048_576, max_total_response_bytes: 536_870_912, max_scenarios: 1_000, concurrency: 8, requests_per_second: 20, request_timeout_ms: 30_000 });
    // Exactly the two origins this workspace verified, each with the moment its verification ends.
    const until = (host: string): Promise<number> => query<{ verified_until: number }>('SELECT verified_until FROM parity.managed_destinations WHERE org_id = $1 AND host = $2', [s.admin.orgId, host]).then((r) => Math.floor(r[0]!.verified_until / 1000));
    expect(job.destinations).toEqual([
      { scheme: 'https', host: 'api.acme-shop.com', port: 443, verified_until: await until('api.acme-shop.com'), method: 'dns' },
      { scheme: 'https', host: 'staging.acme-shop.com', port: 8443, verified_until: await until('staging.acme-shop.com'), method: 'dns' },
    ]);
    expect(openCredentials(KEYS, job)).toEqual({ job_id: run.id, tenant_id: s.admin.orgId, nonce: row.nonce, values: { BASELINE_TOKEN: SECRET } });
    // The bytes are the canonical serialisation the vector test pins against the crate.
    expect(fromUtf8(unb64(envelope.payload)!)).toBe(fromUtf8(jobPayload(job)));

    expect(row).toMatchObject({ status: 'dispatched', dispatch_key_id: envelope.key_id, job_issued_at: job.issued_at * 1000, job_expires_at: job.expires_at * 1000 });
    // The lease: the job's validity, its maximum duration, time to stop, and the margin.
    expect(row.lease_expires_at! - row.handed_out_at!).toBe(60_000 + 120_000 + 30_000 + 300_000);
    expect((await getRun(s, run.id)).body.run).toMatchObject({ status: 'dispatched' });
    expect(await auditActions(s.admin.orgId)).toContain('managed.run.dispatched');
  });

  test('a job is handed out once', async () => {
    const s = await scene();
    await admitted(s);
    const polls = await Promise.all(Array.from({ length: 6 }, () => poll(KEYS)));
    expect(polls.filter((r) => r.status === 200)).toHaveLength(1);
    expect(polls.filter((r) => r.status === 204)).toHaveLength(5);
    expect((await poll(KEYS)).status).toBe(204);
  });

  test('never more jobs than the executor has room for, oldest first', async () => {
    const s = await scene();
    const first = await admitted(s, { max_duration_s: 5 });
    const second = await admitted(s, { max_duration_s: 5 });
    const third = await admitted(s, { max_duration_s: 5 });
    expect((await poll(KEYS, { freeSlots: 0 })).status).toBe(204);
    const one = await poll(KEYS, { freeSlots: 1 });
    expect(one.body.jobs.map((e: Envelope) => openJob(KEYS, e).job_id)).toEqual([first.id]);
    process.env.PARITY_MANAGED_MAX_JOBS_PER_POLL = '1';
    expect((await poll(KEYS, { freeSlots: 50 })).body.jobs.map((e: Envelope) => openJob(KEYS, e).job_id)).toEqual([second.id]);
    delete process.env.PARITY_MANAGED_MAX_JOBS_PER_POLL;
    expect((await poll(KEYS, { freeSlots: 50 })).body.jobs.map((e: Envelope) => openJob(KEYS, e).job_id)).toEqual([third.id]);
  });

  test('issued_at is never before the executor\'s own clock, so a job cannot predate the executor\'s start', async () => {
    const s = await scene();
    await admitted(s);
    const ahead = Math.floor(Date.now() / 1000) + 40;
    const job = openJob(KEYS, (await poll(KEYS, { sentAt: ahead })).body.jobs[0]);
    expect(job.issued_at).toBe(ahead);
    expect(job.expires_at).toBe(ahead + 60);
    // And when the executor's clock is behind, the control plane's own clock is used.
    await admitted(s);
    const behind = Math.floor(Date.now() / 1000) - 40;
    const later = openJob(KEYS, (await poll(KEYS, { sentAt: behind })).body.jobs[0]);
    expect(later.issued_at).toBeGreaterThan(behind + 30);
    expect(later.issued_at - behind).toBeLessThanOrEqual(60);
  });

  test('two tenants: each job carries only its own tenant, destinations, plan and credentials', async () => {
    const a = await scene();
    const b = await scene();
    await verified(b.admin, 'https://api.other-corp.org');
    const runA = await admitted(a, { credentials: { BASELINE_TOKEN: 'tok_A_SECRET_aaaaaaaa' } });
    const runB = (await call('POST', b.runs, { cookie: b.admin.cookie, body: { project: b.project.id, baseline: 'https://api.other-corp.org', candidate: 'https://api.other-corp.org', plan: { config: 'version: 1\n# B' }, credentials: { BASELINE_TOKEN: 'tok_B_SECRET_bbbbbbbb' } } })).body.run;
    const jobs = (await poll(KEYS, { freeSlots: 4 })).body.jobs.map((e: Envelope) => openJob(KEYS, e)) as WireJob[];
    const jobA = jobs.find((j) => j.job_id === runA.id)!;
    const jobB = jobs.find((j) => j.job_id === runB.id)!;
    expect(jobA.tenant_id).toBe(a.admin.orgId);
    expect(jobB.tenant_id).toBe(b.admin.orgId);
    expect(jobA.destinations.map((d) => d.host)).toEqual(['api.acme-shop.com', 'staging.acme-shop.com']);
    // The same origin on both sides is listed once.
    expect(jobB.destinations.map((d) => d.host)).toEqual(['api.other-corp.org']);
    expect(JSON.stringify(jobA)).not.toContain('other-corp');
    expect(JSON.stringify(jobB)).not.toContain('acme-shop');
    expect(openCredentials(KEYS, jobA)).toMatchObject({ tenant_id: a.admin.orgId, job_id: runA.id, values: { BASELINE_TOKEN: 'tok_A_SECRET_aaaaaaaa' } });
    expect(openCredentials(KEYS, jobB)).toMatchObject({ tenant_id: b.admin.orgId, job_id: runB.id, values: { BASELINE_TOKEN: 'tok_B_SECRET_bbbbbbbb' } });
    expect(jobA.nonce).not.toBe(jobB.nonce);
  });

  test('a verification withdrawn after admission stops the run at hand-out; nothing is sent, nothing is billed', async () => {
    const s = await scene();
    const run = await admitted(s);
    const destinations = (await call('GET', destinationsPath(s.admin), { cookie: s.admin.cookie })).body.destinations;
    await call('DELETE', `${destinationsPath(s.admin)}/${destinations.find((d: any) => d.host === 'staging.acme-shop.com').id}`, { cookie: s.admin.cookie });
    expect((await poll(KEYS)).status).toBe(204);
    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'refused', failure_class: 'customer', failure_reason: expect.stringMatching(/verification of https:\/\/staging\.acme-shop\.com:8443 was withdrawn/) });
    expect(after.cost).toMatchObject({ status: 'released', billable_micro_usd: 0 });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    // The same for one that expired while the run waited.
    const t = await scene();
    const waiting = await admitted(t);
    await exec('UPDATE parity.managed_destinations SET verified_until = $1 WHERE org_id = $2', [Date.now() - 1, t.admin.orgId]);
    expect((await poll(KEYS)).status).toBe(204);
    expect((await runRow(waiting.id))).toMatchObject({ status: 'refused', failure_reason: expect.stringMatching(/expired/) });
  });

  test('a poll with nothing to do is held for the time the executor asked, then answered empty', async () => {
    await scene();
    process.env.PARITY_MANAGED_POLL_INTERVAL_MS = '100';
    const started = Date.now();
    const res = await poll(KEYS, { waitS: 1 });
    const held = Date.now() - started;
    expect(res.status).toBe(204);
    expect(held).toBeGreaterThanOrEqual(800);
    expect(held).toBeLessThan(2_500);
    // The hold is capped whatever the executor asks for.
    process.env.PARITY_MANAGED_POLL_MAX_HOLD_S = '0';
    const capped = Date.now();
    expect((await poll(KEYS, { waitS: 3_600 })).status).toBe(204);
    expect(Date.now() - capped).toBeLessThan(700);
  });

  test('a held poll whose executor has gone away is handed nothing; the job waits for a poll that can receive it', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_POLL_INTERVAL_MS = '100';
    const connection = new AbortController();
    const started = Date.now();
    const abandoned = poll(KEYS, { waitS: 20, signal: connection.signal });
    await new Promise((resolve) => setTimeout(resolve, 250));
    connection.abort();
    const run = await admitted(s);
    const res = await abandoned;
    expect(res.status).toBe(204);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect((await runRow(run.id)).status).toBe('queued');
    expect(openJob(KEYS, (await poll(KEYS)).body.jobs[0]).job_id).toBe(run.id);
  });

  test('a held poll returns as soon as a run is admitted', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_POLL_INTERVAL_MS = '100';
    const started = Date.now();
    const waiting = poll(KEYS, { waitS: 20 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const run = await admitted(s);
    const res = await waiting;
    expect(res.status).toBe(200);
    expect(openJob(KEYS, res.body.jobs[0]).job_id).toBe(run.id);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

// ---- the kill switch -----------------------------------------------------------------------------------

describe('how much of the responses a managed report carries', () => {
  test('differences by default; outline or full only when the run asks by name; the level is in the signed job, and nothing else is accepted', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '10';
    // Nothing said: the differences, and not the bodies they were found in.
    const quiet = await dispatched(s);
    expect(quiet.run.share).toBe('differences');
    expect(quiet.job.share).toBe('differences');
    expect((await runRow(quiet.run.id)).share).toBe('differences');
    // Asked for by name: each level is stored, returned and signed into the job as asked.
    for (const share of ['outline', 'differences', 'full'] as const) {
      const { run, job, envelope } = await dispatched(s, { share });
      expect(run.share).toBe(share);
      expect(job.share).toBe(share);
      // In the signed bytes, where the crate's own serialiser puts it (the vector test pins the whole payload).
      expect(fromUtf8(unb64(envelope.payload)!)).toContain(`"allow_mutations":false,"share":"${share}","plan":`);
      expect((await getRun(s, run.id)).body.run.share).toBe(share);
    }
    // Anything else is refused before anything is reserved or stored.
    const before = (await query('SELECT id FROM parity.managed_runs')).length;
    for (const share of ['everything', 'Full', '', 'none', 'bodies', 1, true, null, ['full']]) {
      const res = await admit(s, { share });
      expect(res.status, JSON.stringify(share)).toBe(400);
      expect(res.body.error.code).toBe('invalid_request');
    }
    expect((await query('SELECT id FROM parity.managed_runs')).length).toBe(before);
    // The database refuses a level the application does not know, whoever writes it.
    await expect(exec(`UPDATE parity.managed_runs SET share = 'everything' WHERE id = $1`, [quiet.run.id])).rejects.toThrow(/managed_runs_share_level/);
    // The audit trail says what each run asked for.
    const created = await query<{ metadata: any }>(`SELECT metadata FROM parity.audit_log WHERE action = 'managed.run.created' AND target_id = $1`, [quiet.run.id]);
    expect(created[0]!.metadata.share).toBe('differences');
  });

  test('what is stored is decided here: a report that carries more than the run asked for is not stored, whoever sent it; one that carries as much or less is', async () => {
    // The level is signed into the job and the executor reduces the report to it. That is the first check.
    // This is the second, by the application that does the storing: until it was made, a report returned
    // whole for a run that asked for the differences was stored whole.
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '100';
    /** A run that asked for `asked` (nothing said: the default), answered with a report that says it carries `carried`. */
    const finish = async (asked: string | undefined, carried: unknown): Promise<any> => {
      const { run, job } = await dispatched(s, asked ? { share: asked } : {});
      await ageHandOut(run.id, 20_000);
      const base = makeReport();
      const report = carried === undefined ? base : { ...base, run: { ...base.run, shared: carried } };
      // Sent as it is: the helper's own `shared` is for reports that say nothing, and this one must be able to.
      const message = resultMessage({ job_id: job.job_id, tenant_id: job.tenant_id, nonce: job.nonce }, { runnerMs: 4_200, report });
      expect((await postResultMessage(KEYS, message)).body).toEqual({ accepted: true, duplicate: false });
      return (await getRun(s, run.id)).body;
    };
    const stored = async (): Promise<number> => (await query('SELECT id FROM parity.runs')).length;

    // More than was asked for, in every combination, and a report that does not say (nobody reduced it), and
    // one that names a level this application does not know: nothing is stored.
    const more: [string | undefined, unknown][] = [
      [undefined, 'full'], [undefined, undefined], [undefined, 'everything'], [undefined, null], [undefined, 2], [undefined, ['outline']],
      ['differences', 'full'], ['differences', undefined],
      ['outline', 'differences'], ['outline', 'full'], ['outline', undefined], ['outline', 'Outline'],
    ];
    for (const [asked, carried] of more) {
      const name = `asked ${asked ?? '(nothing)'}, carried ${JSON.stringify(carried)}`;
      const before = await stored();
      const after = await finish(asked, carried);
      // The run happened and is recorded as it ended; it has no report, and says why.
      expect(after.run, name).toMatchObject({ status: 'completed', report_status: 'rejected', run_id: null });
      expect(after.run.report_detail, name).toMatch(/^disclosure: the report carries more of what the APIs returned \((full|differences)\) than the run asked for \((differences|outline)\); it was not stored$/);
      expect(await stored(), name).toBe(before);
      // Billed like a run whose report is refused for any other reason (above): 4.2 s of runner time, five units.
      expect(after.cost, name).toMatchObject({ status: 'settled', billed_units: 5 });
    }
    // As much as was asked for, or less: stored.
    const within: [string | undefined, unknown][] = [
      [undefined, 'differences'], [undefined, 'outline'], ['differences', 'differences'], ['differences', 'outline'], ['outline', 'outline'],
      ['full', 'full'], ['full', 'differences'], ['full', 'outline'], ['full', undefined],
    ];
    for (const [asked, carried] of within) {
      const name = `asked ${asked ?? '(nothing)'}, carried ${JSON.stringify(carried)}`;
      const before = await stored();
      const after = await finish(asked, carried);
      expect(after.run, name).toMatchObject({ status: 'completed', report_status: 'stored' });
      expect(await stored(), name).toBe(before + 1);
      // The stored run says what it carries, which is what the report said.
      const run = (await call('GET', `/api/orgs/${s.admin.orgId}/runs/${after.run.run_id}`, { cookie: s.admin.cookie })).body.run;
      if (carried !== undefined) expect(run.coverage, name).toMatchObject({ shared: carried });
    }
    expect(reportDisclosure({ run: { shared: 'outline' } })).toBe('outline');
    for (const unsaid of [undefined, null, {}, { run: {} }, { run: { shared: 'none' } }, 'full', { shared: 'outline' }]) expect(reportDisclosure(unsaid), JSON.stringify(unsaid)).toBe('full');
  });
});

describe('the kill switch', () => {
  test('stops hand-out with the next poll and refuses new runs; what is in flight can still end and be settled', async () => {
    const s = await scene();
    const inFlight = await dispatched(s, { max_duration_s: 60 });
    const waiting = await admitted(s, { max_duration_s: 60 });

    const flipped = await operator('POST', { paused: true, reason: 'incident 42' });
    expect(flipped.status).toBe(200);
    expect(flipped.body.kill_switch).toMatchObject({ paused: true, sources: ['operator'], reason: 'incident 42', stopped: { queued: 0, running: 0 } });
    expect((await poll(KEYS, { freeSlots: 4 })).status).toBe(204);
    const refused = await admit(s, { max_duration_s: 60 });
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe('managed_execution_paused');
    expect((await runRow(waiting.id)).status).toBe('queued');

    // A cancellation still goes out and a result still comes in while paused.
    await call('POST', `${s.runs}/${inFlight.run.id}/cancel`, { cookie: s.admin.cookie });
    const paused = await poll(KEYS, { freeSlots: 4 });
    expect(paused.body.jobs).toEqual([]);
    expect(paused.body.cancels).toHaveLength(1);
    await ageHandOut(inFlight.run.id, 10_000);
    expect((await postResult(KEYS, inFlight.job, { status: 'cancelled', runnerMs: 3_000 })).body).toEqual({ accepted: true, duplicate: false });
    expect((await runRow(inFlight.run.id)).status).toBe('cancelled');

    // Released: the waiting run goes out.
    expect((await operator('POST', { paused: false })).body.kill_switch.paused).toBe(false);
    expect(openJob(KEYS, (await poll(KEYS)).body.jobs[0]).job_id).toBe(waiting.id);
    const audit = await query<{ metadata: any }>(`SELECT metadata FROM parity.audit_log WHERE action = 'managed.kill_switch' ORDER BY seq`);
    expect(audit.map((a) => a.metadata.paused)).toEqual([true, false]);
  });

  test('the environment switch works without the database switch', async () => {
    const s = await scene();
    await admitted(s);
    process.env.PARITY_MANAGED_DISPATCH_PAUSED = '1';
    expect((await poll(KEYS)).status).toBe(204);
    expect((await admit(s)).body.error.code).toBe('managed_execution_paused');
    expect((await operator('GET')).body.kill_switch).toMatchObject({ paused: true, sources: ['environment'] });
    delete process.env.PARITY_MANAGED_DISPATCH_PAUSED;
    expect((await poll(KEYS)).body.jobs).toHaveLength(1);
  });

  test('"stop what is running" fails queued runs unbilled and cancels dispatched ones at our expense', async () => {
    const s = await scene();
    const running = await dispatched(s, { max_duration_s: 60 });
    const queued = await admitted(s, { max_duration_s: 60 });
    const res = await operator('POST', { paused: true, reason: 'stop everything', stop_running: true });
    expect(res.body.kill_switch.stopped).toEqual({ queued: 1, running: 1 });
    expect((await getRun(s, queued.id)).body).toMatchObject({ run: { status: 'failed', failure_class: 'platform' }, cost: { status: 'released', billable_micro_usd: 0 } });
    const cancels = (await poll(KEYS)).body.cancels;
    expect(cancels).toHaveLength(1);
    // The executor reports a cancellation it believes was requested (billable); we know it was ours.
    await ageHandOut(running.run.id, 30_000);
    await postResult(KEYS, running.job, { status: 'cancelled', fault: 'none', billable: true, runnerMs: 20_000 });
    const after = (await getRun(s, running.run.id)).body;
    expect(after.run).toMatchObject({ status: 'cancelled', failure_class: 'platform', failure_reason: 'stopped by the operator' });
    expect(after.cost).toMatchObject({ billed_units: 0, billable_micro_usd: 0, waived: 'platform_failure', measured_units: 20 });
  });

  test('only the operator\'s credentials reach the switch', async () => {
    const s = await scene();
    setInternalTokenForTests(INTERNAL);
    expect((await call('POST', '/api/internal/managed/dispatch', { body: { paused: true }, origin: null })).status).toBe(401);
    expect((await call('POST', '/api/internal/managed/dispatch', { body: { paused: true }, origin: null, headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await call('POST', '/api/internal/managed/dispatch', { body: { paused: true }, cookie: s.admin.cookie })).status).toBe(401);
    expect((await call('GET', '/api/internal/managed/dispatch', { cookie: s.admin.cookie })).status).toBe(401);
    expect(await query('SELECT * FROM parity.managed_settings')).toEqual([]);
  });
});

// ---- cancellation ------------------------------------------------------------------------------------------

describe('cancellation', () => {
  test('a queued run ends at once, unbilled, and is never handed out', async () => {
    const s = await scene();
    const run = await admitted(s, { credentials: { BASELINE_TOKEN: SECRET } });
    const res = await call('POST', `${s.runs}/${run.id}/cancel`, { cookie: s.admin.cookie });
    expect(res.status).toBe(200);
    expect(res.body.run).toMatchObject({ status: 'cancelled', failure_class: 'none' });
    expect(res.body.cost).toMatchObject({ status: 'released', billed_units: 0, billable_micro_usd: 0, explanation: expect.stringMatching(/Cancelled before it started/) });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    expect((await runRow(run.id)).sealed_credentials).toBeNull();
    expect((await poll(KEYS)).status).toBe(204);
    // Asking again changes nothing.
    expect((await call('POST', `${s.runs}/${run.id}/cancel`, { cookie: s.admin.cookie })).body.run.status).toBe('cancelled');
    expect((await kinds(s.admin.orgId))).toEqual(['reservation', 'release']);
  });

  test('a dispatched run is sent a cancellation signed by the dispatch key, under the cancellation context', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    const asked = await call('POST', `${s.runs}/${run.id}/cancel`, { cookie: s.admin.cookie });
    expect(asked.body.run).toMatchObject({ status: 'dispatched', cancel_requested_at: expect.any(String) });
    const res = await poll(KEYS, { freeSlots: 0 });
    expect(res.status).toBe(200);
    expect(res.body.jobs).toEqual([]);
    expect(res.body.cancels).toHaveLength(1);
    const envelope = res.body.cancels[0] as Envelope;
    const cancel = JSON.parse(fromUtf8(unb64(envelope.payload)!));
    expect(cancel).toMatchObject({ version: 1, job_id: job.job_id, executor_id: EXECUTOR_ID });
    expect(cancel.expires_at - cancel.issued_at).toBe(60);
    expect(Object.keys(cancel)).toEqual(['version', 'job_id', 'executor_id', 'issued_at', 'expires_at']);
    // Signed as a cancellation: the same bytes signed as a job would be a different signature.
    expect(envelope).toEqual(signEnvelope('cancel', cancelPayload(cancel), KEYS.dispatchSeed));
    expect(envelope.signature).not.toBe(signEnvelope('job', cancelPayload(cancel), KEYS.dispatchSeed).signature);
    // Not repeated on every poll (that would be a busy loop), but sent again if the run is still going.
    expect((await poll(KEYS, { freeSlots: 0 })).status).toBe(204);
    await exec('UPDATE parity.managed_runs SET cancel_sent_at = cancel_sent_at - 11000 WHERE id = $1', [run.id]);
    expect((await poll(KEYS, { freeSlots: 0 })).body.cancels).toHaveLength(1);
    expect(await auditActions(s.admin.orgId)).toContain('managed.run.cancel_requested');
  });

  test('a run the customer cancelled is billed for the time it executed, and is not a pass', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    await call('POST', `${s.runs}/${run.id}/cancel`, { cookie: s.admin.cookie });
    await ageHandOut(run.id, 30_000);
    await postResult(KEYS, job, { status: 'cancelled', runnerMs: 12_400, detail: 'cancelled on request' });
    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'cancelled', failure_class: 'none', detail: 'cancelled on request' });
    expect(after.cost).toMatchObject({ status: 'settled', billed_units: 13, billable_micro_usd: 13 * RATE });
    // Once it has ended there is nothing left to cancel.
    expect((await poll(KEYS, { freeSlots: 0 })).status).toBe(204);
  });
});

// ---- results and settlement ----------------------------------------------------------------------------------

describe('results are settled into the ledger from the reported runner time', () => {
  test('a completed run: whole runner-seconds rounded up, queue time recorded and not billed, the hold released', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s, { credentials: { BASELINE_TOKEN: SECRET } });
    // Admitted two minutes ago, collected 45 s ago, executed for 41.25 s: it was queued for about 79 s.
    await exec('UPDATE parity.managed_runs SET created_at = created_at - 120000 WHERE id = $1', [run.id]);
    await ageHandOut(run.id, 45_000);
    const res = await postResult(KEYS, job, { status: 'completed', runnerMs: 41_250, queuedMs: 800 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: true, duplicate: false });

    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'completed', failure_class: 'none', usage: { runner_ms: 41_250, metered_ms: 41_250, executor_queued_ms: 800, requests: 4, response_bytes: 512 }, report_status: 'none', finished_at: expect.any(String) });
    expect(after.cost).toMatchObject({ status: 'settled', reserved_units: 900, billed_units: 42, measured_units: 42, execution_ms: 41_250, amount_micro_usd: 42 * RATE, billable_micro_usd: 42 * RATE, waived: null });
    // Queue time is on record, and no part of it is in the bill.
    expect(after.cost.queue_ms).toBeGreaterThanOrEqual(78_000);
    expect(after.cost.queue_ms).toBeLessThan(82_000);
    expect(after.cost.explanation).toMatch(/Billed for 42 s of execution; \d+ s queued is not billed/);
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    expect(await spentInPeriod(s.admin.orgId, 'parity', periodOf(Date.now()))).toBe(42 * RATE);
    expect(await kinds(s.admin.orgId)).toEqual(['reservation', 'settlement']);
    // The run is over: the sealed credentials are gone from the row.
    expect((await runRow(run.id)).sealed_credentials).toBeNull();
    expect((await auditActions(s.admin.orgId)).at(-1)).toBe('managed.run.finished');
    expect(await verifyOpenReservations()).toEqual([]);
  });

  test('the executor\'s clock is not ours: never more is metered than the time since hand-out', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    await ageHandOut(run.id, 5_000);
    await postResult(KEYS, job, { runnerMs: 600_000 });
    const row = await runRow(run.id);
    expect(row.runner_ms).toBe(600_000);
    expect(row.metered_ms).toBeGreaterThanOrEqual(5_000);
    expect(row.metered_ms).toBeLessThan(8_000);
    expect((await getRun(s, run.id)).body.cost.billed_units).toBeLessThanOrEqual(8);
  });

  test('a result delivered twice, or five times at once, is settled once', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    await ageHandOut(run.id, 20_000);
    expect((await postResult(KEYS, job, { runnerMs: 9_001 })).body).toEqual({ accepted: true, duplicate: false });
    expect((await postResult(KEYS, job, { runnerMs: 9_001 })).body).toEqual({ accepted: true, duplicate: true });
    // A second delivery that claims something else changes nothing either.
    expect((await postResult(KEYS, job, { runnerMs: 500_000, status: 'failed', fault: 'executor', billable: false })).body).toEqual({ accepted: true, duplicate: true });
    expect((await kinds(s.admin.orgId)).filter((k) => k === 'settlement')).toHaveLength(1);
    expect((await getRun(s, run.id)).body).toMatchObject({ run: { status: 'completed' }, cost: { billed_units: 10, billable_micro_usd: 10 * RATE } });

    const t = await scene();
    const second = await dispatched(t);
    await ageHandOut(second.run.id, 20_000);
    const racing = await Promise.all(Array.from({ length: 5 }, () => postResult(KEYS, second.job, { runnerMs: 4_000 })));
    expect(racing.every((r) => r.status === 200 && r.body.accepted === true)).toBe(true);
    expect(racing.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(await kinds(t.admin.orgId)).toEqual(['reservation', 'settlement']);
    expect(await spentInPeriod(t.admin.orgId, 'parity', periodOf(Date.now()))).toBe(4 * RATE);
  });

  test('a result is matched to exactly one dispatch: another tenant, another nonce or an unknown job settles nothing', async () => {
    const s = await scene();
    const other = await scene();
    const { run, job } = await dispatched(s);
    await ageHandOut(run.id, 20_000);
    expect((await postResult(KEYS, job, { runnerMs: 5_000, nonce: 'f'.repeat(32) })).body).toEqual({ accepted: false, reason: 'mismatch' });
    expect((await postResult(KEYS, job, { runnerMs: 5_000, tenantId: other.admin.orgId })).body).toEqual({ accepted: false, reason: 'mismatch' });
    expect((await postResult(KEYS, job, { runnerMs: 5_000, jobId: 'mrun_does_not_exist' })).body).toEqual({ accepted: false, reason: 'unknown_job' });
    expect((await postResult(KEYS, job, { runnerMs: 5_000, executorId: 'exec-other', headers: { 'x-parity-executor': EXECUTOR_ID } })).body).toEqual({ accepted: false, reason: 'executor_mismatch' });
    expect((await runRow(run.id)).status).toBe('dispatched');
    expect(await kinds(s.admin.orgId)).toEqual(['reservation']);
    expect(await kinds(other.admin.orgId)).toEqual([]);
    expect(await auditActions(s.admin.orgId)).toContain('managed.run.result_ignored');
    // The real result is still accepted afterwards.
    expect((await postResult(KEYS, job, { runnerMs: 5_000 })).body).toEqual({ accepted: true, duplicate: false });
  });

  test('a result must be signed by the executor twice: the request and the envelope inside it', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    const impostor = newKeys();
    const forgedEnvelope = await postResult(KEYS, job, { runnerMs: 5_000, envelopeSeed: impostor.executorSeed });
    expect(forgedEnvelope.status).toBe(401);
    expect(forgedEnvelope.body.error.code).toBe('result_signature_invalid');
    // The dispatch key cannot sign a result either.
    expect((await postResult(KEYS, job, { runnerMs: 5_000, envelopeSeed: KEYS.dispatchSeed })).status).toBe(401);
    expect((await postResult(KEYS, job, { runnerMs: 5_000, seed: impostor.executorSeed })).status).toBe(401);
    // A poll body signed as a request, presented as a result: wrong context.
    const asRequest = signEnvelope('request', utf8(JSON.stringify(resultMessage(job, { runnerMs: 5_000 }))), KEYS.executorSeed);
    expect((await executorPost(KEYS, EXECUTOR_PATH.results, JSON.stringify(asRequest))).status).toBe(401);
    expect((await postResultMessage(KEYS, { kind: 'result', job_id: job.job_id })).status).toBe(400);
    expect((await postResultMessage(KEYS, { ...resultMessage(job), usage: { runner_ms: -5 } })).status).toBe(400);
    expect((await runRow(run.id)).status).toBe('dispatched');
  });

  test('an executor fault is ours: the run failed, nothing is billed, and the settlement says why', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    await ageHandOut(run.id, 60_000);
    await postResult(KEYS, job, { status: 'failed', fault: 'executor', billable: false, runnerMs: 31_000, detail: 'the run process ended without a result (signal 9)' });
    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'failed', failure_class: 'platform', failure_reason: 'the run process ended without a result (signal 9)' });
    expect(after.cost).toMatchObject({ status: 'settled', billed_units: 0, measured_units: 31, amount_micro_usd: 0, billable_micro_usd: 0, waived: 'platform_failure' });
    expect(after.cost.explanation).toMatch(/Not billed: the run failed for a reason attributable to us \(the run process ended without a result/);
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    expect(await spentInPeriod(s.admin.orgId, 'parity', periodOf(Date.now()))).toBe(0);
    // A cancellation the executor made on its own (control plane lost, shutdown) is the same.
    const { run: lost, job: lostJob } = await dispatched(s);
    await ageHandOut(lost.id, 60_000);
    await postResult(KEYS, lostJob, { status: 'cancelled', fault: 'executor', billable: false, runnerMs: 15_000, detail: 'cancelled: the control plane was unreachable' });
    expect((await getRun(s, lost.id)).body).toMatchObject({ run: { status: 'cancelled', failure_class: 'platform' }, cost: { billed_units: 0, waived: 'platform_failure' } });
    // Even if a faulty result claims to be billable, a fault is never billed.
    const { run: odd, job: oddJob } = await dispatched(s);
    await ageHandOut(odd.id, 60_000);
    await postResult(KEYS, oddJob, { status: 'failed', fault: 'executor', billable: true, runnerMs: 15_000 });
    expect((await getRun(s, odd.id)).body.cost.billable_micro_usd).toBe(0);
  });

  test('a lease that runs out is ours: failed, settled at zero with the reason, and a late result changes nothing', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s, { max_duration_s: 30, credentials: { BASELINE_TOKEN: SECRET } });
    // Not yet: the lease covers the job's validity, the run and the margin.
    expect(await sweepManagedRuns(Date.now() + 60_000)).toMatchObject({ leases_expired: 0 });
    const lease = (await runRow(run.id)).lease_expires_at!;
    expect(await sweepManagedRuns(lease + 1)).toMatchObject({ leases_expired: 1 });
    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'failed', failure_class: 'platform', failure_reason: 'lease expired: the executor reported no result in time' });
    expect(after.cost).toMatchObject({ status: 'settled', billed_units: 0, billable_micro_usd: 0, waived: 'platform_failure' });
    expect(after.cost.explanation).toMatch(/attributable to us \(lease expired/);
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    expect((await runRow(run.id)).sealed_credentials).toBeNull();
    // The executor turns up after all.
    expect((await postResult(KEYS, job, { runnerMs: 20_000 })).body).toEqual({ accepted: false, reason: 'run_already_closed' });
    expect((await kinds(s.admin.orgId)).filter((k) => k === 'settlement')).toHaveLength(1);
    expect(await spentInPeriod(s.admin.orgId, 'parity', periodOf(Date.now()))).toBe(0);
    expect(await sweepManagedRuns(lease + 2)).toMatchObject({ leases_expired: 0 });
  });

  test('a run no executor collected is ours too: failed and released', async () => {
    const s = await scene();
    const run = await admitted(s);
    expect(await sweepManagedRuns(Date.now() + 299_000)).toMatchObject({ queue_expired: 0 });
    expect(await sweepManagedRuns(Date.now() + 301_000)).toMatchObject({ queue_expired: 1 });
    expect((await getRun(s, run.id)).body).toMatchObject({ run: { status: 'failed', failure_class: 'platform' }, cost: { status: 'released', billable_micro_usd: 0, explanation: expect.stringMatching(/no executor collected the run in time.*Attributable to us/) } });
    expect((await poll(KEYS)).status).toBe(204);
  });

  test('the periodic job closes leases even with the gate shut, and before the ledger\'s own sweep', async () => {
    const s = await scene();
    const { run } = await dispatched(s, { max_duration_s: 5 });
    await exec('UPDATE parity.managed_runs SET lease_expires_at = $2 WHERE id = $1', [run.id, Date.now() - 1]);
    delete process.env.PARITY_MANAGED_EXECUTION;
    setInternalTokenForTests(INTERNAL);
    const cron = await runCron(new Request('http://localhost/api/internal/cron', { method: 'POST', headers: { authorization: `Bearer ${INTERNAL}` } }));
    expect(cron.managed).toMatchObject({ leases_expired: 1, destinations_rechecked: 0 });
    expect(cron.usage.reservations_released).toBe(0);
    expect((await runRow(run.id))).toMatchObject({ status: 'failed', failure_class: 'platform' });
    expect((await closing(s.admin.orgId, run.id)).kind).toBe('settlement');
  });

  test('a run stopped by its time limit is billed up to its reservation and no further, and is not a pass', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s, { max_duration_s: 30 });
    await ageHandOut(run.id, 60_000);
    // The executor needed a grace period to stop it: 38.2 s on a 30 s limit.
    await postResult(KEYS, job, { status: 'limit_exceeded', limit: 'duration', runnerMs: 38_200, detail: 'the run reached its time limit of 30000 ms' });
    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'limit_exceeded', limit: 'duration', failure_class: 'none' });
    expect(after.cost).toMatchObject({ reserved_units: 30, billed_units: 30, measured_units: 39, billable_micro_usd: 30 * RATE });
    expect(after.cost.explanation).toMatch(/Billed for the reserved maximum of 30 s/);
  });

  test('a job the executor refused sent nothing and costs nothing; whose fault it was is recorded', async () => {
    const s = await scene();
    const plan = await dispatched(s);
    await postResult(KEYS, plan.job, { status: 'refused', fault: 'job', billable: false, refusal: 'plan', detail: 'the plan contains no scenarios' });
    expect((await getRun(s, plan.run.id)).body).toMatchObject({
      run: { status: 'refused', refusal: 'plan', failure_class: 'customer', failure_reason: 'the plan contains no scenarios' },
      cost: { status: 'settled', billed_units: 0, billable_micro_usd: 0, waived: 'never_started' },
    });
    // Credentials that would not open are our keys, not the customer's plan.
    const creds = await dispatched(s);
    await postResult(KEYS, creds.job, { status: 'refused', fault: 'job', billable: false, refusal: 'credentials', detail: "the job's credentials could not be used: not sealed to this executor" });
    expect((await getRun(s, creds.run.id)).body).toMatchObject({ run: { status: 'refused', failure_class: 'platform' }, cost: { billable_micro_usd: 0, waived: 'platform_failure' } });
    // Too many scenarios: stopped by a limit before anything was sent.
    const big = await dispatched(s);
    await postResult(KEYS, big.job, { status: 'limit_exceeded', limit: 'scenarios', fault: 'none', billable: false, runnerMs: 40 });
    expect((await getRun(s, big.run.id)).body).toMatchObject({ run: { status: 'limit_exceeded', limit: 'scenarios' }, cost: { billed_units: 0, billable_micro_usd: 0 } });
    expect(await spentInPeriod(s.admin.orgId, 'parity', periodOf(Date.now()))).toBe(0);
  });

  test('the classification of a result, case by case', () => {
    const run = { handed_out_at: 1_000_000, cancel_origin: null } as const;
    const now = 1_060_000;
    const m = (extra: Record<string, unknown>): any => ({ ...resultMessage({ job_id: 'j', tenant_id: 't', nonce: 'n'.repeat(16) }, {}), ...extra, usage: { runner_ms: 30_000, queued_ms: 0, requests: 0, response_bytes: 0, refused_requests: 0, ...((extra.usage as object) ?? {}) } });
    expect(classifyResult(m({ status: 'completed' }), run, now)).toMatchObject({ status: 'completed', bill: 'usage', meteredMs: 30_000 });
    expect(classifyResult(m({ status: 'completed', usage: { runner_ms: 90_000 } }), run, now)).toMatchObject({ bill: 'usage', meteredMs: 60_000 });
    expect(classifyResult(m({ status: 'completed', billable: false }), run, now)).toMatchObject({ bill: 'never_started', meteredMs: 0 });
    expect(classifyResult(m({ status: 'completed', usage: { runner_ms: 0 } }), run, now)).toMatchObject({ bill: 'never_started' });
    expect(classifyResult(m({ status: 'cancelled' }), run, now)).toMatchObject({ status: 'cancelled', bill: 'usage', failureClass: 'none' });
    expect(classifyResult(m({ status: 'cancelled' }), { ...run, cancel_origin: 'operator' }, now)).toMatchObject({ status: 'cancelled', bill: 'platform_failure', failureClass: 'platform' });
    expect(classifyResult(m({ status: 'cancelled' }), { ...run, cancel_origin: 'customer' }, now)).toMatchObject({ bill: 'usage' });
    expect(classifyResult(m({ status: 'cancelled', fault: 'executor' }), run, now)).toMatchObject({ status: 'cancelled', bill: 'platform_failure' });
    expect(classifyResult(m({ status: 'failed', fault: 'executor', billable: true }), run, now)).toMatchObject({ status: 'failed', bill: 'platform_failure', failureClass: 'platform' });
    expect(classifyResult(m({ status: 'failed', fault: 'none' }), run, now)).toMatchObject({ status: 'failed', bill: 'platform_failure' });
    expect(classifyResult(m({ status: 'refused', fault: 'job', refusal: 'not_authorised' }), run, now)).toMatchObject({ status: 'refused', bill: 'never_started', failureClass: 'customer' });
    expect(classifyResult(m({ status: 'refused', fault: 'job', refusal: 'limits' }), run, now)).toMatchObject({ status: 'refused', bill: 'platform_failure', failureClass: 'platform' });
    expect(classifyResult(m({ status: 'limit_exceeded', limit: 'requests' }), run, now)).toMatchObject({ status: 'limit_exceeded', bill: 'usage' });
  });

  test('a dispatch the executor rejects is our failure; a "replayed" rejection of a job already running is nothing', async () => {
    const s = await scene();
    const { run, envelope } = await dispatched(s, { credentials: { BASELINE_TOKEN: SECRET } });
    const rejection = (code: string, payloadSha = sha256Hex(utf8(envelope.payload))): Record<string, unknown> => ({ kind: 'rejection', version: 1, executor_id: EXECUTOR_ID, code, message: 'x', payload_sha256: payloadSha });
    expect((await postResultMessage(KEYS, rejection('replayed'))).body).toEqual({ accepted: true, reason: 'already_running' });
    expect((await runRow(run.id)).status).toBe('dispatched');
    expect((await postResultMessage(KEYS, rejection('issued_before_start', 'a'.repeat(64)))).body).toEqual({ accepted: false, reason: 'unknown_dispatch' });
    expect((await postResultMessage(KEYS, rejection('issued_before_start'))).body).toEqual({ accepted: true });
    expect((await getRun(s, run.id)).body).toMatchObject({
      run: { status: 'failed', failure_class: 'platform', failure_reason: 'the executor rejected the dispatch (issued_before_start); nothing was run' },
      cost: { status: 'released', billable_micro_usd: 0 },
    });
    expect((await runRow(run.id)).sealed_credentials).toBeNull();
    expect((await postResultMessage(KEYS, rejection('issued_before_start'))).body).toEqual({ accepted: false, reason: 'unknown_dispatch' });
  });

  test('the report is stored through the ordinary ingestion path, once, in the run\'s project', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    await ageHandOut(run.id, 20_000);
    const report = makeReport();
    expect((await postResult(KEYS, job, { runnerMs: 4_200, report })).body).toEqual({ accepted: true, duplicate: false });
    const after = (await getRun(s, run.id)).body.run;
    expect(after).toMatchObject({ status: 'completed', report_status: 'stored' });
    expect(after.run_id).toMatch(/^run_/);
    const stored = await call('GET', `/api/orgs/${s.admin.orgId}/runs/${after.run_id}`, { cookie: s.admin.cookie });
    expect(stored.status).toBe(200);
    expect(await query('SELECT project_id, token_id, report_run_id FROM parity.runs')).toEqual([{ project_id: s.project.id, token_id: null, report_run_id: report.run.id }]);
    // Delivered again: no second stored run.
    await postResult(KEYS, job, { runnerMs: 4_200, report });
    expect((await query('SELECT id FROM parity.runs')).length).toBe(1);
    // Another workspace cannot read it through its own path.
    const outsider = await scene();
    expect((await call('GET', `/api/orgs/${outsider.admin.orgId}/runs/${after.run_id}`, { cookie: outsider.admin.cookie })).status).toBe(404);
  });

  test('a report that cannot be stored does not undo the run: it is settled, and says why it has no report', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s);
    await ageHandOut(run.id, 20_000);
    expect((await postResult(KEYS, job, { runnerMs: 3_000, report: { schema: 'something-else/v9', run: {} } })).body).toEqual({ accepted: true, duplicate: false });
    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'completed', run_id: null, report_status: 'rejected' });
    expect(after.run.report_detail).toMatch(/^invalid_request/);
    expect(after.cost.billed_units).toBe(3);
  });

  test('progress is recorded for the run it belongs to and for no other', async () => {
    const s = await scene();
    const other = await scene();
    const { run, job } = await dispatched(s);
    const report = (extra: Record<string, unknown> = {}): string => JSON.stringify({ executor_id: EXECUTOR_ID, sent_at: Math.floor(Date.now() / 1000), nonce: `p-${Math.random().toString(16).slice(2)}-nonce`, job_id: job.job_id, tenant_id: job.tenant_id, completed: 7, total: 20, ...extra });
    expect((await executorPost(KEYS, EXECUTOR_PATH.progress, report())).body).toEqual({ accepted: true });
    expect((await getRun(s, run.id)).body.run.progress).toMatchObject({ completed: 7, total: 20 });
    expect((await executorPost(KEYS, EXECUTOR_PATH.progress, report({ tenant_id: other.admin.orgId, completed: 19 }))).body).toEqual({ accepted: false });
    expect((await executorPost(KEYS, EXECUTOR_PATH.progress, report({ job_id: 'mrun_other', completed: 19 }))).body).toEqual({ accepted: false });
    expect((await getRun(s, run.id)).body.run.progress.completed).toBe(7);
  });
});

// ---- the billing rules the owner decided (29 November 2026) ---------------------------------------------------

/**
 * A report member of the kind the engine writes when its credential preflight stops a run. The
 * STRUCTURE is what the control plane reads (`preflight` present, `rejected` naming environments).
 * The wording, and the number and order of the requests it lists, are the engine's and change with
 * it: the tests below use this text as an example and pass it through; none depends on it.
 */
const DIAGNOSTIC = 'the baseline environment rejects the credentials (asked: GET /orders, GET /health). No scenario was run. Check `auth` under `environments` for the baseline; an API that issues a token per installation needs a different one for each.';
const ENGINE_PREFLIGHT = {
  rejected: ['baseline'],
  message: `${DIAGNOSTIC} To run anyway: \`execution.preflight: false\`.`,
  probes: [
    { request: 'GET /orders', with_credentials: true, secured: false, baseline: 401, candidate: 200 },
    { request: 'GET /orders', with_credentials: false, secured: false, baseline: 401, candidate: 200 },
    { request: 'GET /health', with_credentials: true, secured: false, baseline: 401, candidate: 200 },
  ],
};
/** The same check as the engine reports it for every run, whatever it found (`credentials`). */
const engineCredentials = (baseline: string, candidate: string, message: string): Record<string, unknown> => ({ baseline, candidate, message, probes: ENGINE_PREFLIGHT.probes, requests: 6 });
const NOT_ESTABLISHED = 'whether the credentials work was not established: GET /health answered, and nothing shows that it needs credentials. An operation that answers anyone proves nothing about them. Scenarios that are refused will say so in their own results';
const withPreflight = (config: string, setting: string): string => `${config}execution:\n  ${setting}\n`;

describe('billing rules: the credential preflight is mandatory and is runner time like any other', () => {
  test('a plan whose `execution.preflight` switches the check off is refused at admission with the reason; nothing is reserved, stored or handed out', async () => {
    const s = await scene();
    // `false` as the engine's parser reads it: in block and flow style, quoted keys, a tag, a key written with
    // an escape, a trailing comment, Windows line endings, and an alias to a mapping defined elsewhere in the plan.
    for (const config of [
      withPreflight(PLAN.config, 'preflight: false'),
      withPreflight(PLAN.config, 'preflight:   False'),
      withPreflight(PLAN.config, 'preflight: FALSE'),
      withPreflight(PLAN.config, '"preflight": false'),
      withPreflight(PLAN.config, "'preflight': false"),
      withPreflight(PLAN.config, 'preflight: !!bool false'),
      withPreflight(PLAN.config, '"pre\\u0066light": false'),
      withPreflight(PLAN.config, 'preflight: false # faster'),
      `${PLAN.config}execution: {concurrency: 2, preflight: false}\n`,
      `${PLAN.config}execution: {"preflight":false}\n`,
      `${PLAN.config.replace(/\n/g, '\r\n')}execution:\r\n  preflight: false\r\n`,
      `${PLAN.config}sources:\n  - requests:\n      - {name: flags, method: POST, path: /flags, body: &off {preflight: false}}\nexecution: *off\n`,
      `${PLAN.config}sources:\n  - requests:\n      - {name: flags, path: /flags, query: {dry_run: &no false}}\nexecution:\n  preflight: *no\n`,
    ]) {
      const res = await admit(s, { plan: { ...PLAN, config } });
      expect(res.status, config).toBe(400);
      expect(res.body.error, config).toMatchObject({ code: 'preflight_required', message: PREFLIGHT_REQUIRED, setting: 'execution.preflight' });
    }
    // Spellings of false that are not a boolean to the engine (YAML 1.1's `no` and `off`, a quoted word, a
    // number, a null, an empty value), and of true likewise: the engine refuses such a plan as invalid
    // (crates/parity-executor child.rs, `other_spellings_of_false_are_an_invalid_plan…`), so it is refused here
    // too, and told what the setting accepts rather than that it was switched off.
    for (const setting of ['preflight: no', 'preflight: off', 'preflight: "false"', "preflight: 'false'", 'preflight: 0', 'preflight: ~', 'preflight:', 'preflight: null', 'preflight: yes', 'preflight: on', 'preflight: 1', 'preflight: "true"', 'preflight: [false]', 'preflight: {enabled: false}']) {
      const res = await admit(s, { plan: { ...PLAN, config: withPreflight(PLAN.config, setting) } });
      expect(res.status, setting).toBe(400);
      expect(res.body.error, setting).toMatchObject({ code: 'preflight_required', message: PREFLIGHT_NOT_BOOLEAN, setting: 'execution.preflight' });
    }
    expect(await query('SELECT id FROM parity.managed_runs')).toEqual([]);
    expect(await ledger(s.admin.orgId)).toEqual([]);
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    expect((await poll(KEYS)).status).toBe(204);

    // Left alone, switched on, or only mentioned in a comment: admitted.
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '100';
    for (const config of [
      PLAN.config,
      withPreflight(PLAN.config, 'preflight: true'),
      withPreflight(PLAN.config, 'preflight: True # explicit'),
      withPreflight(PLAN.config, 'preflight: TRUE'),
      `${PLAN.config}execution: {preflight: true, concurrency: 2}\n`,
      `${PLAN.config}execution:\n  # preflight: false\n  concurrency: 2\n`,
      `${PLAN.config}# execution.preflight: false is not available here\n`,
    ]) {
      expect((await admit(s, { plan: { ...PLAN, config } })).status, config).toBe(201);
    }
  });

  test('a member named `preflight` anywhere else in a plan is not the setting: such a plan is admitted', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '100';
    const requests = (lines: string): string => `${PLAN.config}sources:\n  - requests:\n${lines}`;
    for (const config of [
      // A query parameter, with every spelling that is refused under `execution`.
      requests('      - {name: flags, path: /flags, query: {preflight: yes}}\n'),
      requests('      - {name: flags, path: /flags, query: {preflight: false}}\n'),
      requests('      - {name: flags, path: /flags, query: {preflight: no, dry_run: off}}\n'),
      requests('      - name: flags\n        path: /flags\n        query:\n          preflight: 0\n'),
      // A header: a CORS preflight is a thing APIs have.
      requests('      - {name: cors, method: OPTIONS, path: /orders, headers: {preflight: "1"}}\n'),
      requests('      - name: cors\n        method: OPTIONS\n        path: /orders\n        headers:\n          preflight: "false"\n'),
      `${PLAN.config.replace('  candidate:', '    headers:\n      preflight: "false"\n    query:\n      preflight: "no"\n  candidate:')}`,
      // A body member, at any depth, and as text.
      requests('      - {name: settings, method: POST, path: /settings, body: {preflight: false}}\n'),
      requests('      - name: settings\n        method: PUT\n        path: /settings\n        body:\n          cors:\n            preflight: false\n            execution:\n              preflight: false\n'),
      requests('      - name: settings\n        method: PUT\n        path: /settings\n        body_text: |\n          execution:\n            preflight: false\n'),
      // A scenario, a path, a variable and a string of that name; `execution` with other settings only.
      requests('      - {name: preflight, path: /preflight}\n'),
      requests('      - {name: "preflight: false", path: "/checks?preflight=false"}\n'),
      `${PLAN.config.replace('  candidate:', '    variables:\n      preflight: false\n  candidate:')}`,
      `${PLAN.config}execution:\n  concurrency: 2\n  retries: 1\n${requests('      - {name: flags, path: /flags, query: {preflight: false}}\n').slice(PLAN.config.length)}`,
      // With the setting switched on as well.
      `${PLAN.config}execution:\n  preflight: true\n${requests('      - {name: settings, method: POST, path: /settings, body: {preflight: false}}\n').slice(PLAN.config.length)}`,
    ]) {
      const res = await admit(s, { plan: { ...PLAN, config } });
      expect(res.status, `${config}\n${JSON.stringify(res.body)}`).toBe(201);
    }
    // A workflow file of the plan is not the configuration: its members are the customer's requests.
    const files = { 'workflows/settings.yaml': 'name: settings\nsteps:\n  - request: {method: POST, path: /settings, body: {preflight: false}}\n', 'requests.yaml': '- {name: flags, path: /flags, query: {preflight: no}}\n' };
    expect((await admit(s, { plan: { config: `${PLAN.config}sources:\n  - workflows: workflows\n  - requests: requests.yaml\n`, files } })).status).toBe(201);
  });

  test('the reading of the plan, case by case', () => {
    const on = ['version: 1\n', 'execution:\n  preflight: true\n', 'execution: {preflight: true}\n', 'execution:\n  concurrency: 4\n', 'execution: {}\n', 'sources:\n  - requests:\n      - {name: preflight, path: /preflight}\n', 'version: 1\n  # preflight: false\n', 'execution:\n  concurrency: 2 # preflight: false\n', 'other:\n  preflight: false\n', 'preflight: false\n'];
    for (const text of on) expect(planPreflight(text), text).toBe('on');
    const off = ['execution:\n  preflight: false\n', 'execution:\n  preflight : false\n', 'execution: {preflight: false}', 'execution: {retries: 1,preflight: false}', 'execution:\n  preflight: !!bool false\n', 'execution:\n  "pre\\u0066light": false\n', '? execution\n: {? preflight : false}\n', 'defaults: &e {preflight: false}\nexecution: *e\n', '"execution":\n  !!str preflight: false\n'];
    for (const text of off) expect(planPreflight(text), text).toBe('off');
    const notBoolean = ['execution:\n  preflight: no\n', 'execution:\n  preflight: off\n', 'execution:\n  preflight: "false"\n', 'execution:\n  preflight: 0\n', 'execution:\n  preflight: ~\n', 'execution:\n  preflight:\n', 'execution:\n  preflight: yes\n', 'execution:\n  preflight: [true]\n'];
    for (const text of notBoolean) expect(planPreflight(text), text).toBe('not_boolean');
    // What this side cannot read as one mapping with an `execution` mapping in it says nothing about the
    // setting: no YAML at all, two documents, a key given twice, a list, `execution` that is not a mapping,
    // a key in other capitals (to the engine an unknown key, so an invalid plan), a merge key (the engine
    // does not merge). Each is left to the executor, which refuses an invalid plan before anything is sent.
    const unreadable = ['', '# nothing\n', '\tpreflight: false', 'execution: [\n', 'execution:\n  preflight: true\n---\nexecution:\n  preflight: false\n', 'execution:\n  preflight: true\n  preflight: false\n', 'execution:\n  preflight: true\nexecution:\n  preflight: false\n', '- execution:\n    preflight: false\n', 'just text\n', 'execution: ~\n', 'execution: 3\n', 'execution: [preflight, false]\n'];
    for (const text of unreadable) expect(planPreflight(text), text).toBe('unreadable');
    expect(planPreflight('execution:\n  PREFLIGHT: false\n')).toBe('on');
    expect(planPreflight('execution:\n  <<: {preflight: false}\n')).toBe('on');
    // A key given twice makes the setting unreadable only where it is one of the two keys read: `execution`
    // at the top, `preflight` under it (above). A duplicate anywhere else is not looked for (the engine refuses
    // such a plan as invalid in any case), and hides nothing: the setting is read as it stands.
    const duplicateElsewhere = ['a: 1\na: 2\nexecution:\n  preflight: false\n', 'execution:\n  preflight: false\n  retries: 1\n  retries: 2\n', 'sources:\n  - requests:\n      - {name: flags, path: /flags, query: {page: 1, page: 2}}\nexecution: {preflight: false}\n'];
    for (const text of duplicateElsewhere) expect(planPreflight(text), text).toBe('off');
    expect(planPreflight('a: 1\na: 2\nexecution:\n  preflight: true\n')).toBe('on');
    expect(planPreflight('a: 1\na: 2\nexecution:\n  preflight: no\n')).toBe('not_boolean');
    expect(planPreflight('execution: {preflight: true}\nother: {}\n"execution": {preflight: false}\n')).toBe('unreadable');
    expect(planPreflight('execution: {preflight: true, retries: 1, "preflight": false}\n')).toBe('unreadable');
    // Aliases are followed to the one node asked about and never expanded: a plan built to grow when
    // expanded (nine to the power of nine nodes here) is read at once.
    const levels = Array.from({ length: 9 }, (_, i) => `l${i + 1}: &l${i + 1} [${Array.from({ length: 9 }, () => `*l${i}`).join(', ')}]\n`).join('');
    const started = Date.now();
    expect(planPreflight(`l0: &l0 x\n${levels}execution:\n  preflight: false\n`)).toBe('off');
    expect(Date.now() - started).toBeLessThan(1_000);
    // Honestly not seen here: the engine's parser takes U+2028 for a line break, this one (YAML 1.2) does
    // not, and reads one long key. The executor refuses that plan (`preflight_disabled`); see the next test.
    expect(planPreflight('version: 1\nexecution:\u2028  preflight: false\n')).toBe('on');
  });

  test('reading a plan, keys: one mapping of tens of thousands of keys at the size limit, and ten more shapes of that size, are each read in a fraction of what comparing every key with every other took', async () => {
    // Admission reads the plan on the request's own thread, before anything is reserved. The parser's check
    // that no key of a mapping repeats compares each key with every earlier one: on one mapping of tens of
    // thousands of keys, inside the 256 KiB a plan may be, that took tens of seconds of processor time. It is
    // switched off (uniqueKeys) and the two keys that matter are counted instead. Each shape below is as
    // large as a plan may be; processor time is measured, not the clock, so a busy machine does not decide.
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const key = (i: number): string => alphabet[i % 52]! + alphabet[Math.floor(i / 52) % 52]! + alphabet[Math.floor(i / 2704) % 52]!;
    const filled = (prefix: string, unit: (i: number) => string, suffix = '', max = MAX_PLAN_CONFIG_BYTES): string => {
      const parts = [prefix];
      let length = prefix.length + suffix.length;
      for (let i = 0; length + unit(i).length <= max; i++) {
        parts.push(unit(i));
        length += unit(i).length;
      }
      return parts.join('') + suffix;
    };
    const off = 'version: 1\nexecution:\n  preflight: false\n';
    const shapes: [string, string, ReturnType<typeof planPreflight>][] = [
      ['one block mapping of distinct keys', filled(`${off}variables:\n`, (i) => `  ${key(i)}:\n`), 'off'],
      ['one flow mapping of distinct keys', filled(`${off}variables: {`, (i) => `${key(i)},`, '}\n'), 'off'],
      ['distinct keys at the top of the plan, the setting last', filled('version: 1\n', (i) => `${key(i)}: 1\n`, 'execution: {preflight: false}\n'), 'off'],
      ['distinct keys beside the setting', filled('execution:\n', (i) => `  ${key(i)}: 1\n`, '  preflight: false\n'), 'off'],
      ['the same key over and over at the top', filled('', () => 'execution: 1\n'), 'unreadable'],
      ['the setting over and over', filled('execution:\n', () => '  preflight: false\n'), 'unreadable'],
      ['a list of small mappings', filled(`${off}sources:\n`, () => '  - {a: 1, b: 2}\n'), 'off'],
      ['one flow list', filled(`${off}values: [`, () => 'a,', ']\n'), 'off'],
      ['as many documents as fit', filled('', () => '---\n'), 'unreadable'],
      ['as many errors as fit', filled(off, () => 'a: {\n'), 'unreadable'],
      ['anchors and aliases', filled(`${off}first: &a x\nvalues:\n`, (i) => (i % 2 === 0 ? `  - &${key(i)} x\n` : '  - *a\n')), 'off'],
    ];
    const LIMIT_S = 5;
    for (const [name, text, expected] of shapes) {
      expect(text.length, name).toBeLessThanOrEqual(MAX_PLAN_CONFIG_BYTES);
      expect(text.length, name).toBeGreaterThan(MAX_PLAN_CONFIG_BYTES - 64);
      const before = process.cpuUsage();
      const verdict = planPreflight(text);
      const used = process.cpuUsage(before);
      const seconds = (used.user + used.system) / 1e6;
      expect(verdict, name).toBe(lexemesIn(text) > PLAN_READ_LEXEMES ? 'unreadable' : expected);
      expect(seconds, `${name}: ${seconds.toFixed(2)} s of processor time for ${text.length} characters`).toBeLessThan(LIMIT_S);
    }
    // Keep the same byte limit and both mapping styles, within the lexical budget. Admission
    // still refuses them for the setting.
    const s = await scene();
    const withinBudget = [
      filled(`${off}variables:\n`, (i) => `  ${key(i)}:\n`, '', 32_000),
      filled(`${off}variables: {`, (i) => `${key(i)},`, '}\n', 32_000),
    ];
    for (const text of withinBudget) {
      const before = process.cpuUsage();
      const res = await admit(s, { plan: { config: text.padEnd(MAX_PLAN_CONFIG_BYTES, '#'), files: {} } });
      const used = process.cpuUsage(before);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'preflight_required', message: PREFLIGHT_REQUIRED });
      expect((used.user + used.system) / 1e6).toBeLessThan(LIMIT_S);
    }
    expect(await query('SELECT id FROM parity.managed_runs')).toEqual([]);
  }, 600_000);

  test('reading a plan, nesting, blank lines and tags: the shapes that cost the parser many seconds of processor time inside the size limit are each read, or given up, in the time of any other plan', async () => {
    // Keys were one way of four. The others, as measured for a plan inside the 256 KiB limit before reading
    // was bounded (runs.ts, COST):
    //   - collections nested on one line and followed by lines without content (found by the independent
    //     review: 24 to 35 s of processor time for sequences nested some 65,000 deep and then empty lines;
    //     40 s in this test);
    //   - blank lines followed by comments indented under a list or a mapping, with no nesting at all: 14 s
    //     for a plan that is valid and switches the check off (and is then refused for the setting), 9 s for
    //     the same lines in a list;
    //   - a list tagged `!!omap`, with or without a `%YAML 1.1` line: about 3 s.
    // Each shape is as large as a plan may be. Processor time is measured, not the clock.
    const LIMIT_S = 5;
    const SIZE = MAX_PLAN_CONFIG_BYTES;
    const off = 'version: 1\nexecution:\n  preflight: false\n';
    const timed = (name: string, text: string): ReturnType<typeof planPreflight> => {
      expect(text.length, name).toBeLessThanOrEqual(SIZE);
      expect(text.length, name).toBeGreaterThan(SIZE - 64);
      const before = process.cpuUsage();
      const verdict = planPreflight(text);
      const used = process.cpuUsage(before);
      const seconds = (used.user + used.system) / 1e6;
      expect(seconds, `${name}: ${seconds.toFixed(2)} s of processor time for ${text.length} characters`).toBeLessThan(LIMIT_S);
      return verdict;
    };
    const timedOff = (name: string, text: string): void => {
      expect(timed(name, text)).toBe(lexemesIn(text) > PLAN_READ_LEXEMES ? 'unreadable' : 'off');
    };
    /** `text` cut or filled with `filler` to the size limit exactly. */
    const sized = (text: string, filler = '#'): string => (text.length >= SIZE ? text.slice(0, SIZE) : text + filler.repeat(SIZE - text.length));
    /** The deepest `nest(depth)` that fits in `share` characters. */
    const deepest = (nest: (depth: number) => string, share: number): string => {
      let high = 1;
      while (nest(high * 2).length <= share) high *= 2;
      let low = high;
      high *= 2;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (nest(middle).length <= share) low = middle;
        else high = middle - 1;
      }
      return nest(low);
    };

    // 1. Every way to nest, as deep as half and as a twentieth of the plan allows, followed by every way to
    //    leave a line without content. Far past the bounds: reading stops, and says nothing about the setting.
    const nesters: Record<string, (depth: number) => string> = {
      'sequences on one line': (d) => `a:\n  ${'- '.repeat(d)}x\n`,
      'explicit keys on one line': (d) => `${'? '.repeat(d)}x\n`,
      'mappings by indentation': (d) => `${Array.from({ length: d }, (_, i) => `${' '.repeat(i)}k:\n`).join('')}${' '.repeat(d)}v\n`,
      'lists of mappings by indentation': (d) => `a:\n${Array.from({ length: d }, (_, i) => `${' '.repeat(i + 1)}- k:\n`).join('')}${' '.repeat(d + 3)}v\n`,
      'flow sequences': (d) => `a: ${'['.repeat(d)}x${']'.repeat(d)}\n`,
      'flow mappings': (d) => `a: ${'{a: '.repeat(d)}x${'}'.repeat(d)}\n`,
      'a block scalar inside sequences on one line': (d) => `a:\n  ${'- '.repeat(d)}|\n${' '.repeat(2 * d + 4)}t\n`,
    };
    const trailers: Record<string, (room: number) => string> = {
      'empty lines': (room) => '\n'.repeat(room),
      'comment lines': (room) => '#\n'.repeat(Math.floor(room / 2)),
      'indented comment lines': (room) => '   #\n'.repeat(Math.floor(room / 5)),
      'lines of spaces': (room) => '  \n'.repeat(Math.floor(room / 3)),
      'lines of tabs': (room) => '\t\n'.repeat(Math.floor(room / 2)),
      'Windows line ends': (room) => '\r\n'.repeat(Math.floor(room / 2)),
      'empty lines and then indented comments': (room) => '\n'.repeat(Math.floor(room / 2)) + '   #\n'.repeat(Math.floor(room / 10)),
    };
    for (const [nester, nest] of Object.entries(nesters)) {
      for (const [trailer, trail] of Object.entries(trailers)) {
        for (const share of [0.5, 0.05]) {
          const head = off + deepest(nest, Math.floor((SIZE - off.length) * share));
          const name = `${nester} over ${share * 100}% of the plan, then ${trailer}`;
          expect(timed(name, sized(head + trail(SIZE - head.length), '\n')), name).toBe('unreadable');
        }
      }
    }
    // The review's own plan: nothing but the nesting and the empty lines.
    const depth = Math.floor((SIZE - 4) / 4);
    expect(timed('sequences nested on one line and nothing else', sized(`${'- '.repeat(depth)}x\n`, '\n'))).toBe('unreadable');

    // 2. No nesting at all: a block scalar, blank lines, comments indented under the mapping. A valid plan
    //    that switches the check off, and it took the parser as long as the first kind. Past the bound on
    //    blank lines it is not read; within it (one line fewer than the bound, over and over) it is, and
    //    is refused for the setting.
    const blank = 130_000;
    const comments = '   #\n'.repeat(Math.floor((SIZE - off.length - 16 - blank) / 5));
    expect(timed('a block scalar, blank lines, indented comments', sized(`${off}k:\n  a: |\n    t\n${'\n'.repeat(blank)}${comments}`, '\n'))).toBe('unreadable');
    expect(timed('the same in a list', sized(`- |\n  t\n${'\n'.repeat(blank)}${' #\n'.repeat(Math.floor((SIZE - 16 - blank) / 3))}`, '\n'))).toBe('unreadable');
    const half = Math.floor((PLAN_READ_BLANK_LINES - 2) / 2);
    const within = (i: number): string => `k${i}:\n  a: |\n    t\n${'\n'.repeat(half)}${'   #\n'.repeat(half)}`;
    let valid = off;
    for (let i = 0; valid.length + within(i).length <= SIZE; i++) valid += within(i);
    timedOff('block scalars, blank and comment lines within the consecutive-line bound', sized(valid));
    // Blank lines, a list item, then comments under it in runs kept apart by anchors: every comment is
    // compared with the blank lines before the item. Within both bounds; the anchors make it no plan.
    const run = PLAN_READ_BLANK_LINES - 2;
    let anchored = `- - a\n${'\n'.repeat(run)}-\n`;
    while (anchored.length + 4 + 3 * run <= SIZE) anchored += ` &a\n${' #\n'.repeat(run)}`;
    expect(timed('comments under a list item after as many blank lines as are read', sized(anchored))).toBe('unreadable');

    // 3. Nesting kept just inside the bound and re-entered after every run of blank lines: the most the
    //    parser can be made to look through again.
    const levels = PLAN_READ_DEPTH - 6;
    const nested = `a:\n  ${'- '.repeat(levels)}x\n${'\n'.repeat(PLAN_READ_BLANK_LINES - 1)}`;
    timedOff('sequences nested to the bound, then blank lines to the bound, over and over', sized(off + nested.repeat(Math.floor((SIZE - off.length) / nested.length))));
    expect(timed('flow sequences nested to the bound around as many empty members as fit', sized(`${off}a: ${'['.repeat(levels)}${','.repeat(SIZE - off.length - 2 * levels - 8)}${']'.repeat(levels)}\n`))).toBe('unreadable');
    const keyed = `  - ${'[ '.repeat(levels)}x${' ]: 1'.repeat(levels)}\n`;
    timedOff('flow sequences as keys of one another, nested to the bound', sized(`${off}a:\n${keyed.repeat(Math.floor((SIZE - off.length - 3) / keyed.length))}`));

    // 4. Tags. `!!omap` made the parser compare every member with every earlier one; under `%YAML 1.1` the
    //    document's own schema carries it. Neither is resolved now: the setting is read as it stands.
    const members = (prefix: string): string => {
      let text = prefix;
      for (let i = 0; text.length + 12 <= SIZE; i++) text += `${i.toString(36)}: ,`;
      return `${text}]\n`;
    };
    timedOff('a list tagged !!omap', sized(members(`${off}v: !!omap [`)));
    timedOff('the same after %YAML 1.1', sized(members(`%YAML 1.1\n---\n${off}v: !!omap [`)));
    timedOff('a mapping tagged !!set after %YAML 1.1', sized(`%YAML 1.1\n---\n${off}v: !!set {${Array.from({ length: 30_000 }, (_, i) => `${i.toString(36)},`).join('')}}\n`));

    // And through admission itself, as requests. The review's plan is not one this side can read: it is not
    // refused here on that ground (the executor refuses it before anything is sent), and it is answered in
    // the time of any other. The valid plan that switches the check off is refused for the setting.
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '100';
    const through = async (name: string, config: string): Promise<{ status: number; body: any }> => {
      const before = process.cpuUsage();
      const res = await admit(s, { plan: { config, files: {} } });
      const used = process.cpuUsage(before);
      expect((used.user + used.system) / 1e6, name).toBeLessThan(LIMIT_S);
      return res;
    };
    expect((await through('the review\'s plan', sized(`${'- '.repeat(depth)}x\n`, '\n'))).status).toBe(201);
    const refused = await through('a valid plan of blank lines and comments with the check off', sized(off + within(0)));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: 'preflight_required', message: PREFLIGHT_REQUIRED });
    expect(await query<{ status: string }>('SELECT status FROM parity.managed_runs')).toEqual([{ status: 'queued' }]);
  }, 600_000);

  test('the admission reader stops before parsing more than its lexical budget', () => {
    expect(PLAN_READ_LEXEMES).toBe(65_536);
    const entries = (n: number): string => `execution: {preflight: false}\nvalues: [${'entry, '.repeat(n)}]\n`;
    const fixed = lexemesIn(entries(0));
    const perEntry = lexemesIn(entries(1)) - fixed;
    const limit = Math.floor((PLAN_READ_LEXEMES - fixed) / perEntry);
    const within = entries(limit) + '\n'.repeat(PLAN_READ_LEXEMES - lexemesIn(entries(limit)));
    expect(lexemesIn(within)).toBe(PLAN_READ_LEXEMES);
    expect(planPreflight(within)).toBe('off');
    expect(lexemesIn(`${within}\n`)).toBe(PLAN_READ_LEXEMES + 1);
    expect(planPreflight(`${within}\n`)).toBe('unreadable');
  });

  test('reading a plan stops at its bounds: a plan nested deeper than the engine reads any, or with more blank and comment lines in a row than this side reads, is left to the executor', () => {
    const off = 'execution:\n  preflight: false\n';
    // Nesting. What the engine's parser accepts (128 collections inside one another, crates/parity-executor
    // `lib child::a_plan_nested_deeper_than_the_engine_reads_is_an_invalid_plan`) is read here, in every
    // style; a dozen levels more is not, whatever the plan says about the setting.
    const styles: Record<string, (collections: number) => string> = {
      'mappings by indentation': (n) => `${Array.from({ length: n - 1 }, (_, i) => `${' '.repeat(i)}k:\n`).join('')}${' '.repeat(n - 1)}k: v\n`,
      'flow sequences under a key': (n) => `a: ${'['.repeat(n - 1)}x${']'.repeat(n - 1)}\n`,
      'flow mappings under a key': (n) => `a: ${'{a: '.repeat(n - 1)}x${'}'.repeat(n - 1)}\n`,
      'sequences on one line under a key': (n) => `a:\n  ${'- '.repeat(n - 1)}x\n`,
      'lists of mappings': (n) => `a:\n${Array.from({ length: (n - 2) / 2 }, (_, i) => `${'  '.repeat(i + 1)}- a:\n`).join('')}${'  '.repeat(n / 2 + 1)}x: 1\n`,
    };
    for (const [style, nest] of Object.entries(styles)) {
      expect(planPreflight(`${nest(128)}${off}`), `${style}, 128 deep`).toBe('off');
      expect(planPreflight(`${nest(140)}${off}`), `${style}, 140 deep`).toBe('unreadable');
      expect(planPreflight(`${nest(140)}execution:\n  preflight: true\n`), `${style}, 140 deep, the check on`).toBe('unreadable');
    }
    expect(PLAN_READ_DEPTH).toBe(130);

    // Blank and comment lines in a row: as many as the bound are read, one more is not. Wherever they
    // stand: before the plan, between its members, after a block scalar, at its end.
    const N = PLAN_READ_BLANK_LINES;
    expect(N).toBe(1_000);
    const lines: Record<string, (count: number) => string> = {
      'empty lines': (n) => '\n'.repeat(n),
      'comment lines': (n) => '# c\n'.repeat(n),
      'indented comment lines': (n) => '    # c\n'.repeat(n),
      'lines of spaces': (n) => '   \n'.repeat(n),
      'Windows line ends': (n) => '\r\n'.repeat(n),
      'a mixture': (n) => Array.from({ length: n }, (_, i) => ['\n', '# c\n', '  \n', '  # c\n'][i % 4]).join(''),
    };
    for (const [kind, make] of Object.entries(lines)) {
      const places: Record<string, (run: string) => string> = {
        'before the plan': (run) => `${run}${off}`,
        'between two members': (run) => `version: 1\n${run}${off}`,
        'inside the setting\'s mapping': (run) => `execution:\n${run}  preflight: false\n`,
        'after a block scalar': (run) => `note: |\n  text\n${run}${off}`,
        'at the end': (run) => `${off}${run}`,
      };
      for (const [place, at] of Object.entries(places)) {
        // A block scalar takes the empty and the indented lines after it for its own text (below): what ends
        // it, and is a line of the plan again, is a comment at the margin.
        if (place === 'after a block scalar' && kind !== 'comment lines') continue;
        expect(planPreflight(at(make(N))), `${N} ${kind} ${place}`).toBe('off');
        expect(planPreflight(at(make(N + 1))), `${N + 1} ${kind} ${place}`).toBe('unreadable');
      }
    }
    // Lines inside a scalar are its text, not lines of the plan: any number of them is read.
    expect(planPreflight(`note: |\n  text\n${'\n'.repeat(5 * N)}  more\n${off}`)).toBe('off');
    expect(planPreflight(`note: |+\n  text\n${'\n'.repeat(5 * N)}${off}`)).toBe('off');
    expect(planPreflight(`note: "text\n${'\n'.repeat(5 * N)}  more"\n${off}`)).toBe('off');
    expect(planPreflight(`note: |\n  text\n${'  # not a comment\n'.repeat(5 * N)}${off}`)).toBe('off');
    // And a plan with comments on every line, or blank lines between all its members, is an ordinary plan.
    expect(planPreflight(`${Array.from({ length: 5 * N }, (_, i) => `k${i}: 1 # c\n\n# c\n`).join('')}${off}`)).toBe('off');

    // One schema whatever the plan says of itself: `true` and `false` are the booleans, as for the engine
    // (`lib child::a_yaml_directive_changes_nothing_about_what_a_boolean_is`). Under `%YAML 1.1` this parser
    // would otherwise read `no` as false and `yes` as true.
    const older = (setting: string): string => `%YAML 1.1\n---\nexecution:\n  preflight: ${setting}\n`;
    expect(planPreflight(older('false'))).toBe('off');
    expect(planPreflight(older('true'))).toBe('on');
    for (const word of ['no', 'off', 'n', 'yes', 'on', 'y']) expect(planPreflight(older(word)), word).toBe('not_boolean');
    // A tag of the older schema is a tag this side does not resolve: the collection under it is read as
    // what it is written as, and the setting as it stands.
    expect(planPreflight(`v: !!omap [a: 1, a: 2]\n${off}`)).toBe('off');
    expect(planPreflight(`v: !!set {a: 1}\n${off}`)).toBe('off');
    expect(planPreflight('execution: !!set\n  preflight: false\n')).toBe('off');
    expect(planPreflight('execution:\n  preflight: !!binary ZmFsc2U=\n')).toBe('not_boolean');
  });

  test('a plan this side reads differently from the engine is refused by the executor before anything is sent, and costs nothing', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s, { plan: { ...PLAN, config: `${PLAN.config}execution:\u2028  preflight: false\n` } });
    // What crates/parity-executor answers (child.rs::prepare; its test `the_setting_is_read_by_the_engines_parser…`;
    // with the real binary in managed-e2e.test.ts).
    const detail = '`execution.preflight: false` is not available in managed execution: the credential preflight is mandatory. Remove the setting';
    await postResult(KEYS, job, { status: 'refused', fault: 'job', billable: false, refusal: 'preflight_disabled', detail, runnerMs: 30 });
    expect((await getRun(s, run.id)).body).toMatchObject({
      run: { status: 'refused', refusal: 'preflight_disabled', failure_class: 'customer', failure_reason: detail },
      cost: { status: 'settled', billed_units: 0, billable_micro_usd: 0, waived: 'never_started' },
    });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    expect(await spentInPeriod(s.admin.orgId, 'parity', periodOf(Date.now()))).toBe(0);
  });

  test('credentials an environment rejects: the run ends after the preflight, is the customer\'s to fix, and is billed for the runner-seconds it used', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s, { credentials: { BASELINE_TOKEN: SECRET }, max_duration_s: 600 });
    await ageHandOut(run.id, 5_000);
    // The engine ran: its credential check and no scenario, 1.35 s of runner time.
    const report = { ...makeReport(), preflight: ENGINE_PREFLIGHT, credentials: engineCredentials('rejected', 'not_established', ENGINE_PREFLIGHT.message) };
    const message = { ...resultMessage(job, { status: 'completed', runnerMs: 1_350, report }), usage: { runner_ms: 1_350, queued_ms: 20, requests: 6, response_bytes: 240, refused_requests: 0 } };
    expect((await postResultMessage(KEYS, message)).body).toEqual({ accepted: true, duplicate: false });

    const after = (await getRun(s, run.id)).body;
    // Customer-attributable. The reason names the environment in this application's own words, quotes the
    // engine's diagnostic whole, and leaves out the engine's hint at switching the check off.
    expect(after.run).toMatchObject({ status: 'completed', failure_class: 'customer', usage: { runner_ms: 1_350, metered_ms: 1_350, requests: 6 } });
    expect(after.run.failure_reason).toBe(`Credentials rejected by the baseline environment before any scenario ran. ${DIAGNOSTIC} In managed execution the credential preflight is mandatory; correct the credentials and start a new run.`);
    expect(after.run.failure_reason).not.toContain('execution.preflight');
    expect(after.run.failure_reason).not.toContain(SECRET);
    // And the record of the check itself: rejected where the engine said so, and nothing claimed for the other side.
    expect(after.run.credential_check).toMatchObject({ baseline: 'rejected', candidate: 'not_established' });
    // Billed for what was used, rounded as the ledger rounds (R1: whole seconds, up): 1.35 s is 2 runner-seconds.
    expect(after.cost).toMatchObject({ status: 'settled', reserved_units: 600, billed_units: 2, measured_units: 2, execution_ms: 1_350, amount_micro_usd: 2 * RATE, billable_micro_usd: 2 * RATE, waived: null });
    // The rest of the reservation is released: 598 of 600 runner-seconds are free again at once.
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    expect(await spentInPeriod(s.admin.orgId, 'parity', periodOf(Date.now()))).toBe(2 * RATE);
    expect(await kinds(s.admin.orgId)).toEqual(['reservation', 'settlement']);
    expect(await verifyOpenReservations()).toEqual([]);
    const audit = await query<{ metadata: any }>(`SELECT metadata FROM parity.audit_log WHERE action = 'managed.run.finished' AND target_id = $1`, [run.id]);
    expect(audit[0]!.metadata).toMatchObject({ failure_class: 'customer', billed_units: 2, billable_micro_usd: 2 * RATE });
    expect((await runRow(run.id)).sealed_credentials).toBeNull();
  });

  test('what counts as a rejected preflight in a report: its structure, whatever the engine\'s wording', () => {
    expect(preflightRejection(undefined)).toBeNull();
    expect(preflightRejection(null)).toBeNull();
    expect(preflightRejection({})).toBeNull();
    expect(preflightRejection({ preflight: null })).toBeNull();
    expect(preflightRejection({ preflight: 'rejected' })).toBeNull();
    expect(preflightRejection({ preflight: {} })).toBeNull();
    expect(preflightRejection({ preflight: { rejected: [], message: '' } })).toBeNull();
    // The check's outcomes without a stop are not a rejection.
    expect(preflightRejection({ credentials: engineCredentials('not_established', 'accepted', NOT_ESTABLISHED) })).toBeNull();
    const closing = 'In managed execution the credential preflight is mandatory; correct the credentials and start a new run.';
    // The environments named are enough: the reason is written here.
    expect(preflightRejection({ preflight: { rejected: ['baseline'] } })).toEqual({ rejected: ['baseline'], message: `Credentials rejected by the baseline environment before any scenario ran. ${closing}` });
    expect(preflightRejection({ preflight: { rejected: ['candidate', 'baseline'], message: '' } })!.message).toBe(`Credentials rejected by both environments before any scenario ran. ${closing}`);
    expect(preflightRejection({ preflight: { ...ENGINE_PREFLIGHT, rejected: ['baseline', 'candidate', 'elsewhere', 7] } })!.rejected).toEqual(['baseline', 'candidate']);
    expect(preflightRejection({ preflight: { message: 'something stopped the run' } })!.message).toBe(`Credentials rejected by an environment before any scenario ran. something stopped the run. ${closing}`);
    // Three wordings of the same finding (the engine's of 28 November, its current one, and one it does not
    // have yet): each is quoted, and in each the sentence about switching the check off is left out.
    for (const [said, kept] of [
      ['the baseline environment rejects the credentials (401 to GET /orders, GET /health). No scenario was run. To run anyway: `execution.preflight: false`.', 'the baseline environment rejects the credentials (401 to GET /orders, GET /health). No scenario was run.'],
      [ENGINE_PREFLIGHT.message, DIAGNOSTIC],
      ['Set execution.preflight to false to skip this. The baseline answered 401 to 2 of 2 reads sent with its credentials', 'The baseline answered 401 to 2 of 2 reads sent with its credentials.'],
    ] as const) {
      expect(preflightRejection({ preflight: { rejected: ['baseline'], message: said } })!.message).toBe(`Credentials rejected by the baseline environment before any scenario ran. ${kept} ${closing}`);
    }
    // Bounded: a report is the run process's output, and this text goes into the run record.
    expect(preflightRejection({ preflight: { rejected: [], message: 'x'.repeat(50_000) } })!.message.length).toBeLessThan(800);
  });

  test('the three outcomes of the credential check, read from the report: nothing is ever turned into "accepted"', () => {
    // Stated by the engine: taken as stated.
    expect(credentialCheck({ credentials: engineCredentials('accepted', 'accepted', 'both environments accepted the credentials on an operation that needs them (asked: GET /orders)') })).toEqual({ baseline: 'accepted', candidate: 'accepted', message: 'both environments accepted the credentials on an operation that needs them (asked: GET /orders).' });
    expect(credentialCheck({ credentials: engineCredentials('not_established', 'accepted', NOT_ESTABLISHED) })).toEqual({ baseline: 'not_established', candidate: 'accepted', message: `${NOT_ESTABLISHED}.` });
    expect(credentialCheck({ credentials: engineCredentials('rejected', 'not_established', 'x') })).toMatchObject({ baseline: 'rejected', candidate: 'not_established' });
    // Nothing stated: nothing recorded. Null is not a successful check.
    for (const report of [undefined, null, {}, { credentials: null }, { credentials: 'accepted' }, { credentials: true }, { summary: { total: 3 } }]) expect(credentialCheck(report), JSON.stringify(report)).toBeNull();
    // Anything that is not exactly the word is "not established": a missing side, another capitalisation,
    // a boolean, a status code, a value a later engine might add.
    for (const value of [undefined, null, true, 'ACCEPTED', 'Accepted', 'ok', 'passed', 'verified', 200, ['accepted'], { accepted: true }, 'unknown', 'skipped']) {
      expect(credentialCheck({ credentials: { baseline: value, candidate: value, message: 'm' } }), JSON.stringify(value)).toEqual({ baseline: 'not_established', candidate: 'not_established', message: 'm.' });
    }
    // A check that stopped the run is a rejection for the environments it names, whatever else is stated,
    // and also when the engine states only the stop (the engine as it was before it reported outcomes).
    expect(credentialCheck({ preflight: ENGINE_PREFLIGHT })).toEqual({ baseline: 'rejected', candidate: 'not_established', message: DIAGNOSTIC });
    expect(credentialCheck({ preflight: ENGINE_PREFLIGHT, credentials: engineCredentials('accepted', 'accepted', 'contradiction') })).toMatchObject({ baseline: 'rejected', candidate: 'accepted' });
    // The engine's hint at switching the check off is not passed on here either, and the text is bounded.
    expect(credentialCheck({ credentials: engineCredentials('rejected', 'accepted', ENGINE_PREFLIGHT.message) })!.message).toBe(DIAGNOSTIC);
    expect(credentialCheck({ credentials: engineCredentials('accepted', 'accepted', 'y'.repeat(50_000)) })!.message.length).toBeLessThanOrEqual(601);
  });

  test('credentials that were not established: the run is not stopped, is billed like any run, and its record says so and never "accepted"', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '10';
    const finish = async (report: object | undefined): Promise<any> => {
      const { run, job } = await dispatched(s, { credentials: { BASELINE_TOKEN: SECRET }, max_duration_s: 600 });
      await ageHandOut(run.id, 30_000);
      const message = { ...resultMessage(job, { status: 'completed', runnerMs: 4_200, ...(report ? { report } : {}) }), usage: { runner_ms: 4_200, queued_ms: 0, requests: 12, response_bytes: 900, refused_requests: 0 } };
      expect((await postResultMessage(KEYS, message)).body).toEqual({ accepted: true, duplicate: false });
      return (await getRun(s, run.id)).body;
    };
    // The check reached only an operation that answers anyone on the baseline: the scenarios ran.
    const unsure = await finish({ ...makeReport(), credentials: engineCredentials('not_established', 'accepted', NOT_ESTABLISHED) });
    expect(unsure.run).toMatchObject({ status: 'completed', failure_class: 'none', failure_reason: null, report_status: 'stored', credential_check: { baseline: 'not_established', candidate: 'accepted', message: `${NOT_ESTABLISHED}.` } });
    // Billed for the runner time used, like any completed run: the uncertainty is not a failure and not a discount.
    expect(unsure.cost).toMatchObject({ status: 'settled', billed_units: 5, billable_micro_usd: 5 * RATE, waived: null });
    // An engine that reports nothing about the check (or a run without a report): nothing is recorded, and nothing is claimed.
    expect((await finish(makeReport())).run).toMatchObject({ status: 'completed', failure_class: 'none', credential_check: null });
    expect((await finish(undefined)).run).toMatchObject({ status: 'completed', report_status: 'none', credential_check: null });
    // Both accepted: recorded as the engine stated it.
    expect((await finish({ ...makeReport(), credentials: engineCredentials('accepted', 'accepted', 'both environments accepted the credentials') })).run.credential_check).toMatchObject({ baseline: 'accepted', candidate: 'accepted' });
    // The list shows the same, and the audit trail holds the outcomes (not the engine's text).
    const listed = (await call('GET', s.runs, { cookie: s.admin.cookie })).body.runs as any[];
    expect(listed.map((r) => r.credential_check?.baseline ?? null).sort()).toEqual(['accepted', 'not_established', null, null].sort());
    const audit = await query<{ metadata: any }>(`SELECT metadata FROM parity.audit_log WHERE action = 'managed.run.finished' AND target_id = $1`, [unsure.run.id]);
    expect(audit[0]!.metadata.credential_check).toEqual({ baseline: 'not_established', candidate: 'accepted' });
    // No credential in any of it.
    expect(JSON.stringify([unsure, listed, await query('SELECT credential_check FROM parity.managed_runs')])).not.toContain(SECRET);
    // A run that never reached the check has nothing to say about it.
    const queued = await admitted(s);
    expect(queued.credential_check).toBeNull();
  });

  test('a plan that gives the credential check nothing to ask: the run is billed like any run, and its record says the credentials were not checked', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '10';
    const finish = async (extra: Record<string, unknown>, options: Parameters<typeof resultMessage>[1] = {}): Promise<any> => {
      const { run, job } = await dispatched(s, { credentials: { BASELINE_TOKEN: SECRET }, max_duration_s: 600 });
      await ageHandOut(run.id, 30_000);
      const message = { ...resultMessage(job, { status: 'completed', runnerMs: 4_200, ...options }), usage: { runner_ms: 4_200, queued_ms: 0, requests: 12, response_bytes: 900, refused_requests: 0 }, ...extra };
      expect((await postResultMessage(KEYS, message)).body).toEqual({ accepted: true, duplicate: false });
      return (await getRun(s, run.id)).body;
    };
    // The executor's run process says so (crates/parity-executor child.rs::credential_check_can_ask): every read
    // of the plan pinned its status, so the engine's check had no read to make and the report says nothing.
    const unchecked = await finish({ credential_check: CHECK_ASKED_NOTHING }, { report: makeReport() });
    expect(unchecked.run).toMatchObject({ status: 'completed', failure_class: 'none', failure_reason: null, report_status: 'stored' });
    expect(unchecked.run.credential_check).toEqual({ baseline: 'not_checked', candidate: 'not_checked', message: CREDENTIALS_NOT_CHECKED });
    // The customer is told what happened and what would have the check made, and not that it can be switched off.
    expect(CREDENTIALS_NOT_CHECKED).toMatch(/asked nothing/);
    expect(CREDENTIALS_NOT_CHECKED).toMatch(/were not checked/);
    expect(CREDENTIALS_NOT_CHECKED).not.toMatch(/preflight:\s*false|execution\.preflight/);
    // Billed for the runner time used, like any run: the scenarios ran.
    expect(unchecked.cost).toMatchObject({ status: 'settled', billed_units: 5, billable_micro_usd: 5 * RATE, waived: null });
    const audit = await query<{ metadata: any }>(`SELECT metadata FROM parity.audit_log WHERE action = 'managed.run.finished' AND target_id = $1`, [unchecked.run.id]);
    expect(audit[0]!.metadata.credential_check).toEqual({ baseline: 'not_checked', candidate: 'not_checked' });
    // Stopped by its time limit or cancelled part-way: the same is true of what did run, and the same words
    // are recorded. So they must not say how far the run got: "every scenario was run" was false of both.
    expect((await finish({ credential_check: CHECK_ASKED_NOTHING }, { status: 'limit_exceeded', limit: 'duration', report: makeReport() })).run.credential_check).toEqual({ baseline: 'not_checked', candidate: 'not_checked', message: CREDENTIALS_NOT_CHECKED });
    expect((await finish({ credential_check: CHECK_ASKED_NOTHING }, { status: 'cancelled' })).run.credential_check).toEqual({ baseline: 'not_checked', candidate: 'not_checked', message: CREDENTIALS_NOT_CHECKED });
    expect(CREDENTIALS_NOT_CHECKED).not.toMatch(/every scenario|all (of )?the scenarios|each scenario/i);
    // What the engine's own report states about the check always comes first: it made one, whatever the note says.
    const stated = await finish({ credential_check: CHECK_ASKED_NOTHING }, { report: { ...makeReport(), credentials: engineCredentials('not_established', 'accepted', NOT_ESTABLISHED) } });
    expect(stated.run.credential_check).toEqual({ baseline: 'not_established', candidate: 'accepted', message: `${NOT_ESTABLISHED}.` });
    const stopped = await finish({ credential_check: CHECK_ASKED_NOTHING }, { report: { ...makeReport(), preflight: ENGINE_PREFLIGHT } });
    expect(stopped.run.credential_check).toMatchObject({ baseline: 'rejected', candidate: 'not_established' });
    // A word this build does not know is not a reason to lose the result, and claims nothing.
    expect((await finish({ credential_check: 'something_newer' }, { report: makeReport() })).run).toMatchObject({ status: 'completed', credential_check: null });
    // A run that never executed has no check to speak of, whatever its result carries.
    expect((await finish({ credential_check: CHECK_ASKED_NOTHING }, { status: 'refused', fault: 'job', billable: false, refusal: 'plan', detail: 'the plan contains no scenarios' })).run).toMatchObject({ status: 'refused', credential_check: null });
    expect((await finish({ credential_check: CHECK_ASKED_NOTHING }, { status: 'failed', fault: 'executor', billable: false })).run).toMatchObject({ status: 'failed', credential_check: null });
    // "accepted" is in one record only: the one where the engine's own report stated it. No credential is in any.
    const rows = await query<{ id: string; credential_check: any }>('SELECT id, credential_check FROM parity.managed_runs');
    expect(rows.filter((row) => JSON.stringify(row.credential_check).includes('"accepted"')).map((row) => row.id)).toEqual([stated.run.id]);
    expect(JSON.stringify([unchecked, rows])).not.toContain(SECRET);
    // The member is one short word: anything else is not a result.
    const { job } = await dispatched(s);
    expect((await postResultMessage(KEYS, { ...resultMessage(job, { runnerMs: 1_000 }), credential_check: { baseline: 'accepted' } })).status).toBe(400);
    expect((await postResultMessage(KEYS, { ...resultMessage(job, { runnerMs: 1_000 }), credential_check: 'x'.repeat(65) })).status).toBe(400);
  });

  test('the unasked check, read from a result: only the word the executor uses, only when the report states nothing', () => {
    const unchecked = { baseline: 'not_checked', candidate: 'not_checked', message: CREDENTIALS_NOT_CHECKED };
    expect(CHECK_ASKED_NOTHING).toBe('nothing_to_ask');
    for (const report of [undefined, null, {}, { credentials: null }, { summary: { total: 3 } }]) expect(credentialCheck(report, CHECK_ASKED_NOTHING), JSON.stringify(report)).toEqual(unchecked);
    for (const note of [undefined, null, '', 'NOTHING_TO_ASK', 'accepted', 'not_checked', true, 1, ['nothing_to_ask'], { nothing_to_ask: true }]) expect(credentialCheck({}, note), JSON.stringify(note)).toBeNull();
    // The engine's statement wins, in both directions.
    expect(credentialCheck({ credentials: engineCredentials('accepted', 'accepted', 'm') }, CHECK_ASKED_NOTHING)).toEqual({ baseline: 'accepted', candidate: 'accepted', message: 'm.' });
    expect(credentialCheck({ preflight: ENGINE_PREFLIGHT }, CHECK_ASKED_NOTHING)).toMatchObject({ baseline: 'rejected' });
  });

  test('there is no per-request fee: the bill depends on runner time and on nothing else a result reports', async () => {
    const s = await scene();
    process.env.PARITY_MANAGED_CONCURRENT_RUNS = '10';
    const costs = [];
    for (const usage of [
      { requests: 0, response_bytes: 0, refused_requests: 0 },
      { requests: 6, response_bytes: 240, refused_requests: 0 },
      { requests: 10_000, response_bytes: 500_000_000, refused_requests: 4_000 },
    ]) {
      const { run, job } = await dispatched(s);
      await ageHandOut(run.id, 60_000);
      await postResultMessage(KEYS, { ...resultMessage(job, { status: 'completed', runnerMs: 12_001 }), usage: { runner_ms: 12_001, queued_ms: 5_000, ...usage } });
      costs.push((await getRun(s, run.id)).body.cost);
    }
    for (const cost of costs) expect(cost).toMatchObject({ billed_units: 13, amount_micro_usd: 13 * RATE, billable_micro_usd: 13 * RATE });
    // One meter, one rate, and every entry is in runner-seconds.
    expect(await query(`SELECT DISTINCT meter FROM x1991.usage_ledger WHERE org_id = $1`, [s.admin.orgId])).toEqual([{ meter: 'runner_second' }]);
    expect(await query(`SELECT DISTINCT meter FROM x1991.usage_rates WHERE product = 'parity'`)).toEqual([{ meter: 'runner_second' }]);
    expect(await spentInPeriod(s.admin.orgId, 'parity', periodOf(Date.now()))).toBe(3 * 13 * RATE);
  });

  test('the reservation and the hard limit cover the whole run, preflight included: a run that outlasts its maximum is billed the maximum', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s, { max_duration_s: 20 });
    // The job carries the maximum as the run process's own deadline, which starts with the process: before the preflight.
    expect(job.limits.max_duration_ms).toBe(20_000);
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(20 * RATE);
    await ageHandOut(run.id, 60_000);
    // A preflight against a slow API that ran into the limit: stopped by the executor, reported with the time used.
    await postResult(KEYS, job, { status: 'limit_exceeded', limit: 'duration', runnerMs: 21_400, detail: 'the run reached its time limit of 20000 ms' });
    expect((await getRun(s, run.id)).body.cost).toMatchObject({ reserved_units: 20, billed_units: 20, billable_micro_usd: 20 * RATE });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
  });

  test('a run refused for lack of budget makes no request at all: nothing is stored, nothing is handed to the executor', async () => {
    const s = await scene();
    // Room for 30 runner-seconds; the run asks for 60.
    await call('PUT', `/api/orgs/${s.admin.orgId}/managed-usage/limit`, { cookie: s.admin.cookie, body: { limit_micro_usd: 30 * RATE } });
    const refused = await admit(s, { max_duration_s: 60, credentials: { BASELINE_TOKEN: SECRET } });
    expect(refused.status).toBe(402);
    expect(refused.body.error.code).toBe('spending_limit_reached');
    expect(await query('SELECT id FROM parity.managed_runs')).toEqual([]);
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
    // The executor asks for work and is given none: there is no job, so no preflight read and no scenario.
    const offered = await poll(KEYS, { waitS: 0 });
    expect(offered.status).toBe(204);
    expect(await query(`SELECT action FROM parity.audit_log WHERE action IN ('managed.run.created', 'managed.run.dispatched')`)).toEqual([]);
    // A run that fits is admitted, and takes the whole of what is left.
    expect((await admit(s, { max_duration_s: 30 })).status).toBe(201);
    expect((await admit(s, { max_duration_s: 1 })).status).toBe(402);
  });

  test('an authorisation that expires during a run: stopped by the executor, the customer\'s to renew, billed for the time used', async () => {
    const s = await scene();
    const { run, job } = await dispatched(s, { max_duration_s: 600 });
    await ageHandOut(run.id, 10_000);
    const detail = 'the verification of a destination expired during the run, so no further request was sent; verify the host again and start a new run';
    await postResult(KEYS, job, { status: 'limit_exceeded', limit: 'verification_expired', runnerMs: 2_100, detail });
    const after = (await getRun(s, run.id)).body;
    expect(after.run).toMatchObject({ status: 'limit_exceeded', limit: 'verification_expired', failure_class: 'customer', failure_reason: detail });
    expect(after.cost).toMatchObject({ status: 'settled', billed_units: 3, billable_micro_usd: 3 * RATE, waived: null });
    expect(await heldOpen(s.admin.orgId, 'parity')).toBe(0);
  });

  test('the classification of these results', () => {
    const run = { handed_out_at: 1_000_000, cancel_origin: null } as const;
    const now = 1_060_000;
    const m = (extra: Record<string, unknown>): any => ({ ...resultMessage({ job_id: 'j', tenant_id: 't', nonce: 'n'.repeat(16) }, {}), ...extra, usage: { runner_ms: 1_350, queued_ms: 0, requests: 6, response_bytes: 0, refused_requests: 0 } });
    expect(classifyResult(m({ status: 'completed', report: { preflight: ENGINE_PREFLIGHT } }), run, now)).toMatchObject({ status: 'completed', failureClass: 'customer', bill: 'usage', meteredMs: 1_350 });
    // The same report on a run that was not billable is still not billed.
    expect(classifyResult(m({ status: 'completed', billable: false, report: { preflight: ENGINE_PREFLIGHT } }), run, now)).toMatchObject({ failureClass: 'customer', bill: 'never_started', meteredMs: 0 });
    // Our failure during a preflight is ours, whatever the report says.
    expect(classifyResult(m({ status: 'failed', fault: 'executor', report: { preflight: ENGINE_PREFLIGHT } }), run, now)).toMatchObject({ failureClass: 'platform', bill: 'platform_failure' });
    expect(classifyResult(m({ status: 'cancelled', report: { preflight: ENGINE_PREFLIGHT } }), { ...run, cancel_origin: 'operator' }, now)).toMatchObject({ failureClass: 'platform', bill: 'platform_failure' });
    expect(classifyResult(m({ status: 'completed', report: {} }), run, now)).toMatchObject({ failureClass: 'none', bill: 'usage' });
    expect(classifyResult(m({ status: 'limit_exceeded', limit: 'verification_expired' }), run, now)).toMatchObject({ status: 'limit_exceeded', failureClass: 'customer', bill: 'usage' });
    expect(classifyResult(m({ status: 'refused', fault: 'job', refusal: 'preflight_disabled', billable: false }), run, now)).toMatchObject({ status: 'refused', failureClass: 'customer', bill: 'never_started' });
  });
});
