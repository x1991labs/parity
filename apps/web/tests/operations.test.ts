/**
 * Hosted workspace operations: environment separation, readiness, and the
 * migration procedure with its staging gate.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from '../src/server/adapters/database/types.ts';
import { openPglite } from '../src/server/adapters/database/pglite.ts';
import { listMigrationFiles } from '../src/server/migrate.ts';
import {
  ENVIRONMENTS,
  checkEnvironment,
  checkWrangler,
  clerkFrontendApiOf,
  databaseIdentity,
  isUnprovisioned,
  stripJsonComments,
  type DeployedEnvironment,
  type EnvironmentSpec,
  type WranglerConfig,
} from '../src/server/ops/environment.ts';
import { adoptExisting, applyPending, markVerified, planMigrations, readMigrationFiles, rollbackLatest, stagingEvidence, type MigrationFile } from '../src/server/ops/migration-gate.ts';
import { missingProductionSettings } from '../src/server/ops/readiness.ts';
import { EXPECTED_MIGRATIONS } from '../src/server/ops/schema.ts';
import { exec } from '../src/server/db.ts';
import { call, resetDb, shutdown } from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const pk = (kind: 'test' | 'live', host: string) => `pk_${kind}_${btoa(`${host}$`)}`;

/** A registry as it will look once both environments exist. */
const REGISTRY: Record<DeployedEnvironment, EnvironmentSpec> = {
  staging: { ...ENVIRONMENTS.staging, supabaseProjectRef: 'stagingrefaaaaaaaaaa', hyperdriveId: 'a'.repeat(32), clerkFrontendApi: 'calm-otter-12.clerk.accounts.dev' },
  production: { ...ENVIRONMENTS.production, supabaseProjectRef: 'prodrefbbbbbbbbbbbbb', hyperdriveId: 'b'.repeat(32), clerkFrontendApi: 'clerk.parity.x1991labs.com' },
};
const dbUrl = (ref: string) => `postgresql://postgres.${ref}:s3cret-pass@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`;

const STAGING = {
  NODE_ENV: 'production',
  PARITY_ENVIRONMENT: 'staging',
  PARITY_APP_URL: 'https://staging.parity.x1991labs.com',
  DATABASE_URL: dbUrl('stagingrefaaaaaaaaaa'),
  R2_BUCKET: 'parity-artifacts-staging',
  CLERK_SECRET_KEY: 'sk_test_stagingsecret',
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: pk('test', 'calm-otter-12.clerk.accounts.dev'),
  STRIPE_SECRET_KEY: 'rk_test_stagingstripe',
};
const PRODUCTION = {
  NODE_ENV: 'production',
  PARITY_ENVIRONMENT: 'production',
  PARITY_APP_URL: 'https://parity.x1991labs.com',
  DATABASE_URL: dbUrl('prodrefbbbbbbbbbbbbb'),
  R2_BUCKET: 'parity-artifacts',
  CLERK_SECRET_KEY: 'sk_live_productionsecret',
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: pk('live', 'clerk.parity.x1991labs.com'),
  STRIPE_SECRET_KEY: 'rk_test_productionstripe',
};
const check = (env: Record<string, string | undefined>, expect?: 'staging' | 'production') => checkEnvironment(env, { registry: REGISTRY, expect, strict: true });
const codes = (env: Record<string, string | undefined>, expect?: 'staging' | 'production') => check(env, expect).map((p) => `${p.code}:${p.subject}`);

describe('environment separation', () => {
  test('a correct staging and a correct production configuration pass', () => {
    expect(check(STAGING, 'staging')).toEqual([]);
    expect(check(PRODUCTION, 'production')).toEqual([]);
  });

  test.each([
    ['DATABASE_URL', 'points_at_other_environment'],
    ['R2_BUCKET', 'points_at_other_environment'],
    ['PARITY_APP_URL', 'points_at_other_environment'],
    ['CLERK_SECRET_KEY', 'points_at_other_environment'],
    ['NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'points_at_other_environment'],
  ] as const)('staging with production’s %s is refused', (variable, code) => {
    expect(codes({ ...STAGING, [variable]: PRODUCTION[variable] }, 'staging')).toContain(`${code}:${variable}`);
  });

  test.each([
    ['DATABASE_URL', 'points_at_other_environment'],
    ['R2_BUCKET', 'points_at_other_environment'],
    ['PARITY_APP_URL', 'points_at_other_environment'],
    ['CLERK_SECRET_KEY', 'points_at_other_environment'],
    ['NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'points_at_other_environment'],
  ] as const)('production with staging’s %s is refused', (variable, code) => {
    expect(codes({ ...PRODUCTION, [variable]: STAGING[variable] }, 'production')).toContain(`${code}:${variable}`);
  });

  test('a configuration that declares one environment cannot be deployed as the other', () => {
    expect(codes(STAGING, 'production')).toContain('environment_mismatch:PARITY_ENVIRONMENT');
    expect(codes(PRODUCTION, 'staging')).toContain('environment_mismatch:PARITY_ENVIRONMENT');
  });

  test('a deployed build must declare its environment, and only a known one', () => {
    const { PARITY_ENVIRONMENT: _drop, ...undeclared } = PRODUCTION;
    void _drop;
    expect(codes(undeclared)).toEqual(['environment_undeclared:PARITY_ENVIRONMENT']);
    expect(codes({ ...PRODUCTION, PARITY_ENVIRONMENT: 'prod' })).toContain('environment_unknown:PARITY_ENVIRONMENT');
    expect(codes({ NODE_ENV: 'production', PARITY_ENVIRONMENT: 'development' })).toEqual(['forbidden_setting:PARITY_ENVIRONMENT']);
    // Development and the loopback preview need no declaration.
    expect(check({ NODE_ENV: 'development' })).toEqual([]);
    expect(check({ NODE_ENV: 'test' })).toEqual([]);
    expect(check({ NODE_ENV: 'production', PARITY_LOCAL_PREVIEW: '1', PARITY_ENVIRONMENT: 'development' })).toEqual([]);
  });

  test('neither environment accepts a database, bucket or origin that is nobody’s', () => {
    expect(codes({ ...STAGING, DATABASE_URL: dbUrl('someoneelsesproject1') }, 'staging')).toEqual(['not_this_environment:DATABASE_URL']);
    expect(codes({ ...PRODUCTION, DATABASE_URL: 'postgres://postgres:x@127.0.0.1:5432/postgres' }, 'production')).toEqual(['not_this_environment:DATABASE_URL']);
    expect(codes({ ...STAGING, R2_BUCKET: 'parity-artifacts-dev' }, 'staging')).toEqual(['not_this_environment:R2_BUCKET']);
    expect(codes({ ...PRODUCTION, PARITY_APP_URL: 'https://parity.example.com' }, 'production')).toEqual(['not_this_environment:PARITY_APP_URL']);
    expect(codes({ ...PRODUCTION, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: pk('live', 'clerk.other.example') }, 'production')).toEqual(['not_this_environment:NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY']);
  });

  test('development switches are refused in both', () => {
    for (const base of [STAGING, PRODUCTION]) {
      expect(codes({ ...base, PARITY_LOCAL_PREVIEW: '1' })).toContain('forbidden_setting:PARITY_LOCAL_PREVIEW');
      expect(codes({ ...base, PARITY_AUTH: 'local' })).toContain('forbidden_setting:PARITY_AUTH');
      expect(codes({ ...base, PARITY_DB_SSL: 'disable' })).toContain('forbidden_setting:PARITY_DB_SSL');
    }
  });

  test('staging never has live billing; production has it only when the gate is open', () => {
    expect(codes({ ...STAGING, STRIPE_SECRET_KEY: 'sk_live_x' })).toEqual(['points_at_other_environment:STRIPE_SECRET_KEY']);
    expect(codes({ ...STAGING, PARITY_ALLOW_LIVE_BILLING: '1' })).toEqual(['forbidden_setting:PARITY_ALLOW_LIVE_BILLING']);
    expect(codes({ ...PRODUCTION, STRIPE_SECRET_KEY: 'sk_live_x' })).toEqual(['forbidden_setting:STRIPE_SECRET_KEY']);
    expect(codes({ ...PRODUCTION, STRIPE_SECRET_KEY: 'sk_live_x', PARITY_ALLOW_LIVE_BILLING: '1' })).toEqual([]);
  });

  test('a development machine holding a deployed environment’s database or bucket is refused too', () => {
    expect(codes({ NODE_ENV: 'development', PARITY_ENVIRONMENT: 'development', DATABASE_URL: PRODUCTION.DATABASE_URL })).toEqual(['points_at_other_environment:DATABASE_URL']);
    expect(codes({ NODE_ENV: 'development', PARITY_ENVIRONMENT: 'development', R2_BUCKET: 'parity-artifacts-staging' })).toEqual(['points_at_other_environment:R2_BUCKET']);
  });

  test('until an environment exists, the check refuses rather than guesses', () => {
    // The registry in the repository has no project refs yet: nothing is provisioned.
    const problems = checkEnvironment(STAGING, { expect: 'staging', strict: true });
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every(isUnprovisioned)).toBe(true);
    expect(problems.map((p) => p.subject).sort()).toEqual(['clerkFrontendApi', 'supabaseProjectRef']);
  });

  test('no problem message ever contains a credential', () => {
    const secrets = ['s3cret-pass', 'sk_live_productionsecret', 'sk_test_stagingsecret', 'rk_test_stagingstripe', 'rk_test_productionstripe', 'sk_live_x'];
    const everything = [
      ...check({ ...STAGING, DATABASE_URL: PRODUCTION.DATABASE_URL, CLERK_SECRET_KEY: PRODUCTION.CLERK_SECRET_KEY, STRIPE_SECRET_KEY: 'sk_live_x', R2_BUCKET: 'parity-artifacts', PARITY_APP_URL: 'https://parity.x1991labs.com' }, 'production'),
      ...check({ ...PRODUCTION, DATABASE_URL: STAGING.DATABASE_URL, CLERK_SECRET_KEY: STAGING.CLERK_SECRET_KEY, PARITY_AUTH: 'local' }, 'staging'),
      ...check({ ...PRODUCTION, DATABASE_URL: 'not a url', CLERK_SECRET_KEY: 'garbage-key-value' }),
    ];
    expect(everything.length).toBeGreaterThan(8);
    const text = JSON.stringify(everything);
    for (const secret of [...secrets, 'garbage-key-value', 'pooler.supabase.com']) expect(text).not.toContain(secret);
  });

  test('helpers', () => {
    expect(databaseIdentity(dbUrl('abcdefghijklmnopqrst'))).toEqual({ projectRef: 'abcdefghijklmnopqrst', host: 'aws-0-eu-central-1.pooler.supabase.com', database: 'postgres' });
    expect(databaseIdentity('postgresql://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres')?.projectRef).toBe('abcdefghijklmnopqrst');
    expect(databaseIdentity('postgres://u:p@127.0.0.1:5432/x')).toEqual({ projectRef: null, host: '127.0.0.1', database: 'x' });
    expect(databaseIdentity('nope')).toBeNull();
    expect(clerkFrontendApiOf(pk('test', 'calm-otter-12.clerk.accounts.dev'))).toBe('calm-otter-12.clerk.accounts.dev');
    expect(clerkFrontendApiOf('pk_test_!!!')).toBeNull();
    expect(clerkFrontendApiOf('sk_test_abc')).toBeNull();
    expect(JSON.parse(stripJsonComments('{ // c\n "a": "http://x//y", /* b */ "b": [1, 2,], }'))).toEqual({ a: 'http://x//y', b: [1, 2] });
  });
});

describe('wrangler.jsonc', () => {
  const wrangler = JSON.parse(stripJsonComments(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'))) as WranglerConfig;
  const provisioned = (): WranglerConfig => {
    const copy = structuredClone(wrangler);
    copy.env!.staging!.hyperdrive![0]!.id = REGISTRY.staging.hyperdriveId!;
    copy.env!.production!.hyperdrive![0]!.id = REGISTRY.production.hyperdriveId!;
    return copy;
  };

  test('the file in the repository separates the environments; the only refusal is that nothing is provisioned', () => {
    for (const name of ['staging', 'production'] as const) {
      const problems = checkWrangler(wrangler, name);
      expect(problems.map((p) => p.code), name).toEqual(['placeholder']);
      expect(wrangler.env?.[name]?.vars?.PARITY_ENVIRONMENT).toBe(name);
    }
    expect(wrangler.vars?.PARITY_ENVIRONMENT).toBe('development');
    expect(wrangler.env?.development?.vars?.PARITY_ENVIRONMENT).toBe('development');
  });

  test('once provisioned it passes', () => {
    expect(checkWrangler(provisioned(), 'staging', { registry: REGISTRY })).toEqual([]);
    expect(checkWrangler(provisioned(), 'production', { registry: REGISTRY })).toEqual([]);
  });

  test('staging bound to production’s bucket, queue or database is refused, and the other way round', () => {
    const cases: [DeployedEnvironment, (c: WranglerConfig) => void, string][] = [
      ['staging', (c) => (c.env!.staging!.r2_buckets![0]!.bucket_name = 'parity-artifacts'), 'shared_resource'],
      ['staging', (c) => (c.env!.staging!.queues!.producers![0]!.queue = 'parity-jobs'), 'shared_resource'],
      ['staging', (c) => (c.env!.staging!.queues!.consumers![0]!.dead_letter_queue = 'parity-jobs-dlq'), 'shared_resource'],
      ['staging', (c) => (c.env!.staging!.hyperdrive![0]!.id = REGISTRY.production.hyperdriveId!), 'shared_resource'],
      ['production', (c) => (c.env!.production!.r2_buckets![0]!.bucket_name = 'parity-artifacts-staging'), 'shared_resource'],
      ['production', (c) => (c.env!.production!.hyperdrive![0]!.id = REGISTRY.staging.hyperdriveId!), 'shared_resource'],
      ['production', (c) => (c.env!.production!.r2_buckets![0]!.bucket_name = 'parity-artifacts-dev'), 'shared_resource'],
      ['production', (c) => (c.env!.production!.vars!.PARITY_ENVIRONMENT = 'staging'), 'environment_mismatch'],
      ['staging', (c) => (c.env!.staging!.name = 'parity-web'), 'not_this_environment'],
      ['staging', (c) => (c.env!.staging!.vars!.PARITY_APP_URL = 'https://parity.x1991labs.com'), 'points_at_other_environment'],
      ['staging', (c) => (c.env!.staging!.vars!.PARITY_AUTH = 'local'), 'forbidden_setting'],
    ];
    for (const [name, mutate, code] of cases) {
      const config = provisioned();
      mutate(config);
      expect(checkWrangler(config, name, { registry: REGISTRY }).map((p) => p.code), `${name}: ${mutate}`).toContain(code);
    }
  });
});

describe('readiness', () => {
  const env = process.env as Record<string, string | undefined>;

  test('ready: 200 and four checks, nothing else', async () => {
    const res = await call('GET', '/api/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ready: true, checks: { database: 'ok', schema: 'ok', configuration: 'ok', environment: 'ok' } });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('needs no session, like the liveness probe', async () => {
    expect((await call('GET', '/api/health/ready', { cookie: null })).status).toBe(200);
    expect((await call('GET', '/api/health')).status).toBe(200);
  });

  test('a schema behind the build is not ready; a schema ahead of it is', async () => {
    const newest = EXPECTED_MIGRATIONS[EXPECTED_MIGRATIONS.length - 1]!;
    // A product migration records itself in the product's ledger, a platform one in the shared ledger.
    const recordedIn = newest.includes('_parity_') ? 'parity' : 'x1991';
    await exec(`DELETE FROM ${recordedIn}.schema_migrations WHERE name = $1`, [newest]);
    try {
      const behind = await call('GET', '/api/health/ready');
      expect(behind.status).toBe(503);
      expect(behind.body).toEqual({ ready: false, checks: { database: 'ok', schema: 'failed', configuration: 'ok', environment: 'ok' } });
    } finally {
      await exec(`INSERT INTO ${recordedIn}.schema_migrations (name) VALUES ($1)`, [newest]);
    }
    await exec("INSERT INTO parity.schema_migrations (name) VALUES ('29990101000000_from_a_newer_build')");
    try {
      expect((await call('GET', '/api/health/ready')).status).toBe(200);
    } finally {
      await exec("DELETE FROM parity.schema_migrations WHERE name = '29990101000000_from_a_newer_build'");
    }
  });

  test('a configuration that points at another environment is not ready, and the answer does not say how', async () => {
    env.PARITY_ENVIRONMENT = 'staging';
    env.PARITY_APP_URL = 'https://parity.x1991labs.com';
    env.STRIPE_SECRET_KEY = 'sk_live_supersecretvalue';
    env.BILLING_PROVIDER = 'none';
    const res = await call('GET', '/api/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ready: false, checks: { database: 'ok', schema: 'ok', configuration: 'ok', environment: 'failed' } });
    for (const leak of ['sk_live', 'supersecret', 'x1991labs', 'staging', 'STRIPE', 'PARITY_', 'production']) expect(res.text).not.toContain(leak);
  });

  test('the answer never carries configuration, whatever fails', async () => {
    env.PARITY_ENVIRONMENT = 'nonsense';
    env.DATABASE_CA_CERT = 'CERTIFICATE-MATERIAL';
    env.CLERK_SECRET_KEY = 'sk_test_do_not_leak';
    const res = await call('GET', '/api/health/ready');
    expect(res.status).toBe(503);
    expect(Object.keys(res.body)).toEqual(['ready', 'checks']);
    expect(Object.keys(res.body.checks)).toEqual(['database', 'schema', 'configuration', 'environment']);
    expect(Object.values(res.body.checks).every((v) => v === 'ok' || v === 'failed')).toBe(true);
    expect(res.text.length).toBeLessThan(140);
    expect(res.text).not.toMatch(/sk_test|CERTIFICATE|nonsense|2026|local|clerk|postgres/i);
  });

  test('what a production build cannot run without is named for the log only', () => {
    expect(missingProductionSettings({})).toEqual(['PARITY_DATA_KEY', 'PARITY_APP_URL', 'PARITY_ENVIRONMENT', 'CLERK_SECRET_KEY', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY']);
    expect(missingProductionSettings({ PARITY_DATA_KEY: 'k', PARITY_APP_URL: 'u', PARITY_ENVIRONMENT: 'production', CLERK_SECRET_KEY: 's', NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: ' ' })).toEqual(['NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY']);
  });

  test('the build’s list of migrations is the directory’s', () => {
    expect([...EXPECTED_MIGRATIONS]).toEqual(listMigrationFiles().map((f) => f.replace(/\.sql$/, '')));
  });
});

describe('migrations with a staging gate', () => {
  const files = readMigrationFiles();
  const opened: Database[] = [];
  const fresh = async (): Promise<Database> => {
    const db = await openPglite('memory://', ['@electric-sql', 'pglite'].join('/'));
    opened.push(db);
    return db;
  };
  afterAll(async () => {
    for (const db of opened) await db.close();
  });
  const names = (list: { name: string }[]) => list.map((f) => f.name);
  const STG = { environment: 'staging', by: 'test', revision: 'abc1234' };
  const PRD = { environment: 'production', by: 'test', revision: 'abc1234' };

  test('applies in order, records name, checksum, environment and duration; a second run does nothing', async () => {
    const db = await fresh();
    const applied = await applyPending(db, files, STG);
    expect(names(applied)).toEqual([...EXPECTED_MIGRATIONS]);
    expect(await applyPending(db, files, STG)).toEqual([]);
    const log = await db.query<{ name: string; sha256: string; environment: string; action: string; applied_by: string; source_revision: string }>('select name, sha256, environment, action, applied_by, source_revision from x1991.migration_log order by seq');
    expect(log).toEqual(files.map((f) => ({ name: f.name, sha256: f.sha256, environment: 'staging', action: 'applied', applied_by: 'test', source_revision: 'abc1234' })));
    expect(await planMigrations(db, files)).toEqual({ applied: [...EXPECTED_MIGRATIONS], pending: [], drift: [], unknown: [] });
  }, 60_000);

  test('production refuses a migration that staging has not applied AND verified with the same contents', async () => {
    const staging = await fresh();
    const production = await fresh();
    const previous = files.slice(0, -1);
    const newest = files[files.length - 1]!;
    // Both are on the previous schema, applied and verified.
    await applyPending(staging, previous, STG);
    await markVerified(staging, previous, STG, 'suite: 223 passed');
    await applyPending(production, previous, PRD);
    const pending = (await planMigrations(production, files)).pending;
    expect(names(pending)).toEqual([newest.name]);

    // 1. Not on staging at all.
    expect(await stagingEvidence(staging, pending)).toEqual([{ name: newest.name, problem: 'not applied on staging' }]);
    // 2. Applied on staging, checks not yet run.
    await applyPending(staging, files, STG);
    expect(await stagingEvidence(staging, pending)).toEqual([{ name: newest.name, problem: 'applied on staging but not marked verified' }]);
    // 3. Verified on staging: the gate opens.
    expect(await markVerified(staging, files, STG, 'suite: 342 passed on staging')).toEqual([newest.name]);
    expect(await stagingEvidence(staging, pending)).toEqual([]);
    // 4. But not for a file whose contents differ from what staging ran.
    const edited: MigrationFile = { ...newest, sha256: 'f'.repeat(64), sql: `${newest.sql}\n-- edited after staging` };
    expect(await stagingEvidence(staging, [edited])).toEqual([{ name: newest.name, problem: 'the file applied on staging had different contents' }]);
  }, 60_000);

  test('a database migrated by another tool gives no staging evidence', async () => {
    const staging = await fresh();
    for (const file of files) await staging.script(file.sql); // e.g. the Supabase CLI
    expect(names((await planMigrations(staging, files)).pending)).toEqual([]);
    expect(await adoptExisting(staging, files, STG)).toEqual([...EXPECTED_MIGRATIONS]);
    expect(await adoptExisting(staging, files, STG)).toEqual([]);
    expect((await stagingEvidence(staging, files.slice(-1)))[0]!.problem).toMatch(/not applied there by this tool/);
    // Nor does a database with no log at all.
    const bare = await fresh();
    expect(await stagingEvidence(bare, files.slice(-1))).toEqual([{ name: files[files.length - 1]!.name, problem: 'not applied on staging' }]);
  }, 60_000);

  test('a migration file changed after it was applied is drift, and cannot be marked verified', async () => {
    const db = await fresh();
    await applyPending(db, files, STG);
    const tampered = files.map((f, i) => (i === 1 ? { ...f, sha256: '0'.repeat(64) } : f));
    const plan = await planMigrations(db, tampered);
    expect(plan.drift).toEqual([{ name: files[1]!.name, recorded: files[1]!.sha256, current: '0'.repeat(64) }]);
    await expect(markVerified(db, tampered, STG, 'x')).rejects.toThrow(/changed after being applied/);
    await expect(markVerified(db, files, STG, '  ')).rejects.toThrow(/what was verified/);
  }, 60_000);

  test('verification is refused while anything is pending', async () => {
    const db = await fresh();
    await applyPending(db, files, STG, { upTo: files[2]!.name });
    expect(names((await planMigrations(db, files)).pending)).toEqual(names(files.slice(3)));
    await expect(markVerified(db, files, STG, 'suite passed')).rejects.toThrow(/still pending/);
  }, 60_000);

  test('schema rollback: only the newest, only with a down script, and never once it holds a financial record', async () => {
    const db = await fresh();
    await applyPending(db, files, STG);
    const report = files[files.length - 1]!.name;
    const probes = files[files.length - 2]!.name;
    const managed = files[files.length - 3]!.name;
    const ledger = files[files.length - 4]!.name;
    const older = files[files.length - 5]!.name;
    expect(report).toBe('20261129010000_parity_managed_run_report');
    expect(probes).toBe('20261129000000_parity_managed_probes');
    expect(managed).toBe('20261128210000_parity_managed_execution');
    expect(ledger).toBe('20261128200000_x1991_usage_ledger');
    await expect(rollbackLatest(db, files, ledger, STG)).rejects.toThrow(/not the newest applied migration/);
    await expect(rollbackLatest(db, files, managed, STG)).rejects.toThrow(/not the newest applied migration/);
    await expect(rollbackLatest(db, files, probes, STG)).rejects.toThrow(/not the newest applied migration/);

    // Managed execution: with a managed run on record the down script refuses and changes nothing.
    await db.exec(`insert into x1991.organizations (id, slug, name, created_at, updated_at) values ('org_1', 'one', 'One', 0, 0)`);
    await db.exec(`insert into parity.projects (id, org_id, name, slug, environments, policy, created_at, updated_at) values ('prj_1', 'org_1', 'p', 'p', '{}', '{}', 0, 0)`);
    await db.exec(
      `insert into parity.managed_runs (id, org_id, project_id, status, baseline_destination_id, candidate_destination_id, baseline_origin, candidate_origin, plan, limits,
                                        executor_id, nonce, reservation_id, max_duration_ms, queue_expires_at, created_at, updated_at)
       values ('mrun_1', 'org_1', 'prj_1', 'queued', 'dst_1', 'dst_1', 'https://a.example.org', 'https://a.example.org', '{}', '{}', 'exec-1', 'nonce-1', 'res_1', 1000, 0, 0, 0)`,
    );
    // Probes are not financial records: that migration reverses even then (a verification made through one stays).
    await db.exec(`insert into parity.managed_destinations (id, org_id, scheme, host, port, status, method, challenge_id, token, challenge_expires_at, created_at, updated_at)
                   values ('dst_1', 'org_1', 'https', 'a.example.org', 443, 'pending', 'http', 'c1', 't1', 0, 0, 0)`);
    await db.exec(`insert into parity.managed_probes (id, org_id, destination_id, scheme, host, port, challenge_id, expected_body_sha256, status, executor_id, nonce, queue_expires_at, created_at, updated_at)
                   values ('prb_1', 'org_1', 'dst_1', 'https', 'a.example.org', 443, 'c1', '${'0'.repeat(64)}', 'queued', 'exec-1', 'nonce-p', 0, 0, 0)`);
    // The schema itself refuses a plain-http destination from here on.
    await expect(db.exec(`insert into parity.managed_destinations (id, org_id, scheme, host, port, status, method, challenge_id, token, challenge_expires_at, created_at, updated_at)
                          values ('dst_2', 'org_1', 'http', 'a.example.org', 80, 'pending', 'dns', 'c2', 't2', 0, 0, 0)`)).rejects.toThrow(/managed_destinations_https_only/);
    // What a run's credential check established, and how much of the responses its report was asked to carry,
    // are notes on the run, not financial records: those columns go even with a managed run on record, and the
    // run stays. (A run stored before the column existed asked for the default, the differences.)
    expect((await db.query<{ share: string }>(`select share from parity.managed_runs where id = 'mrun_1'`))[0]!.share).toBe('differences');
    await db.exec(`update parity.managed_runs set credential_check = '{"baseline":"not_established","candidate":"accepted","message":""}', share = 'outline' where id = 'mrun_1'`);
    await expect(db.exec(`update parity.managed_runs set share = 'everything' where id = 'mrun_1'`)).rejects.toThrow(/managed_runs_share_level/);
    await rollbackLatest(db, files, report, STG);
    expect(names((await planMigrations(db, files)).pending)).toEqual([report]);
    expect(await db.query(`select column_name from information_schema.columns where table_schema = 'parity' and table_name = 'managed_runs' and column_name in ('credential_check', 'share')`)).toEqual([]);
    expect((await db.query<{ n: number }>('select count(*)::int as n from parity.managed_runs'))[0]!.n).toBe(1);
    await rollbackLatest(db, files, probes, STG);
    expect(names((await planMigrations(db, files)).pending)).toEqual([probes, report]);
    expect((await db.query<{ ok: boolean }>(`select to_regclass('parity.managed_probes') is null as ok`))[0]!.ok).toBe(true);
    expect(await db.query(`select column_name from information_schema.columns where table_schema = 'parity' and column_name in ('capabilities', 'last_verified_at')`)).toEqual([]);
    expect((await db.query<{ n: number }>('select count(*)::int as n from parity.managed_destinations'))[0]!.n).toBe(1);
    await expect(rollbackLatest(db, files, managed, STG)).rejects.toThrow(/no longer reversible/);
    expect(names((await planMigrations(db, files)).pending)).toEqual([probes, report]);
    expect((await db.query<{ n: number }>('select count(*)::int as n from parity.managed_runs'))[0]!.n).toBe(1);

    // The ledger: with an entry in it the down script refuses and changes nothing.
    const held = await fresh();
    await applyPending(held, files, STG);
    await rollbackLatest(held, files, report, STG);
    await rollbackLatest(held, files, probes, STG);
    await rollbackLatest(held, files, managed, STG);
    await held.exec(`insert into x1991.usage_ledger (id, org_id, product, kind, period, created_at) values ('ule_1', 'org_1', 'parity', 'limit_change', '2026-11', 0)`);
    await expect(rollbackLatest(held, files, ledger, STG)).rejects.toThrow(/no longer reversible/);
    expect(names((await planMigrations(held, files)).pending)).toEqual([managed, probes, report]);
    expect((await held.query<{ n: number }>('select count(*)::int as n from x1991.usage_ledger'))[0]!.n).toBe(1);

    // On a database where neither holds anything they reverse cleanly, newest first, and re-apply.
    const clean = await fresh();
    await applyPending(clean, files, STG);
    await clean.exec(`insert into x1991.organizations (id, slug, name, created_at, updated_at) values ('org_keep', 'keep', 'Keep', 0, 0)`);
    // Destinations and switches are configuration: they go with the tables.
    await clean.exec(`insert into parity.managed_settings (key, value, updated_at) values ('dispatch_paused', '{"paused":true}', 0)`);
    await rollbackLatest(clean, files, report, STG);
    await rollbackLatest(clean, files, probes, STG);
    await rollbackLatest(clean, files, managed, STG);
    expect(names((await planMigrations(clean, files)).pending)).toEqual([managed, probes, report]);
    expect((await clean.query<{ ok: boolean }>(`select to_regclass('parity.managed_runs') is null and to_regclass('parity.managed_destinations') is null and to_regclass('parity.managed_settings') is null as ok`))[0]!.ok).toBe(true);
    await rollbackLatest(clean, files, ledger, STG);
    expect(names((await planMigrations(clean, files)).pending)).toEqual([ledger, managed, probes, report]);
    expect((await clean.query<{ ok: boolean }>(`select to_regclass('x1991.usage_ledger') is null as ok`))[0]!.ok).toBe(true);
    expect(await clean.query('select id from x1991.organizations')).toEqual([{ id: 'org_keep' }]);
    // The rollback wiped the verification too: the re-applied migrations have to earn it again.
    expect(names(await applyPending(clean, files, STG))).toEqual([ledger, managed, probes, report]);
    expect((await clean.query<{ ok: boolean }>(`select to_regclass('parity.managed_probes') is not null as ok`))[0]!.ok).toBe(true);
    expect(await clean.query(`select column_name from information_schema.columns where table_schema = 'parity' and table_name = 'managed_runs' and column_name in ('credential_check', 'share') order by 1`)).toEqual([{ column_name: 'credential_check' }, { column_name: 'share' }]);
    expect((await stagingEvidence(clean, files.slice(-1)))[0]!.problem).toBe('applied on staging but not marked verified');
    // The migration before them has no down script: not reversible.
    await rollbackLatest(clean, files, report, STG);
    await rollbackLatest(clean, files, probes, STG);
    await rollbackLatest(clean, files, managed, STG);
    await rollbackLatest(clean, files, ledger, STG);
    await expect(rollbackLatest(clean, files, older, STG)).rejects.toThrow(/not reversible/);
  }, 60_000);
});
