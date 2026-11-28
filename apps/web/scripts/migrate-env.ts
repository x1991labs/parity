/**
 * Migrations against a NAMED database, with the staging gate.
 *
 *   node --experimental-strip-types scripts/migrate-env.ts <local|staging|production> [options]
 *
 *   DATABASE_URL            the target database (session or direct connection, not the transaction pooler)
 *   STAGING_DATABASE_URL    required for production: where the staging evidence is read from
 *
 *   --status                list applied / pending / drift and stop
 *   --up-to <name>          apply up to and including this migration
 *   --mark-verified "<what was run and what it printed>"
 *                           record that the checks passed against this database as it is now
 *   --rollback <name>       run the down script of the newest applied migration
 *   --rehearse-as <staging|production>
 *                           (local only) apply that environment's rules to a local database
 *
 * Refusals, none of which has an override:
 *   - `local` and the URL is not a loopback address;
 *   - staging / production and the URL is not shown to be that environment's
 *     database (src/server/ops/environment.ts);
 *   - a migration file changed after it was applied (drift);
 *   - production, and a pending migration was not applied AND verified on
 *     staging with identical contents.
 *
 * Never reads .env.local or .dev.vars. Prints the database host, never credentials.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';

process.env.PARITY_SKIP_ENV_FILES = '1';

const args = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = args.indexOf(name);
  return i === -1 ? null : (args[i + 1] ?? '');
};
const has = (name: string): boolean => args.includes(name);
const target = args[0];
if (target !== 'local' && target !== 'staging' && target !== 'production') {
  console.error('usage: migrate-env.ts <local|staging|production> [--status] [--up-to <name>] [--mark-verified "<evidence>"] [--rollback <name>] [--rehearse-as <staging|production>]');
  process.exit(2);
}
const rehearseAs = flag('--rehearse-as');
if (rehearseAs && target !== 'local') fail('--rehearse-as is for local databases only');
if (rehearseAs && rehearseAs !== 'staging' && rehearseAs !== 'production') fail('--rehearse-as takes staging or production');
const rules = (rehearseAs ?? target) as 'local' | 'staging' | 'production';
const environment = rehearseAs ? `local:${rehearseAs}` : target;

function fail(message: string): never {
  console.error(`migrate-env: REFUSED — ${message}`);
  process.exit(1);
}

const { checkEnvironment, databaseIdentity } = await import('../src/server/ops/environment.ts');
const { openPg } = await import('../src/server/adapters/database/pg.ts');
const gate = await import('../src/server/ops/migration-gate.ts');
const { migrationsDir } = await import('../src/server/migrate.ts');

const isLoopback = (host: string) => host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);

function checkedUrl(variable: string, as: 'local' | 'staging' | 'production'): string {
  const url = process.env[variable]?.trim();
  if (!url) fail(`${variable} is not set`);
  const identity = databaseIdentity(url);
  if (!identity) fail(`${variable} is not a valid connection URL`);
  if (target === 'local') {
    if (!isLoopback(identity.host)) fail(`${variable} is not a local database (${identity.host}). "local" only ever touches a loopback address.`);
  } else {
    if (as === 'local') fail('internal: a deployed target needs a deployed environment');
    const problems = checkEnvironment({ PARITY_ENVIRONMENT: as, DATABASE_URL: url }, { expect: as, strict: false });
    if (problems.length > 0) fail(`${variable} is not shown to be the ${as} database:\n${problems.map((p) => `    ${p.subject}: ${p.message}`).join('\n')}`);
  }
  console.log(`${variable.padEnd(21)} ${identity.host}/${identity.database}  (${as})`);
  return url;
}

function revision(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

if (target === 'local' && !process.env.PARITY_DB_SSL) process.env.PARITY_DB_SSL = 'disable';
const db = await openPg(checkedUrl('DATABASE_URL', rules === 'local' ? 'local' : rules), { max: 2 });
let staging: Awaited<ReturnType<typeof openPg>> | null = null;
let code = 0;
try {
  const actor = { environment, by: process.env.MIGRATE_BY || os.userInfo().username, revision: revision() };
  const files = gate.readMigrationFiles();
  console.log(`Migrations            ${migrationsDir()} (${files.length} files)`);
  await gate.ensureLog(db);
  const adopted = await gate.adoptExisting(db, files, actor);
  for (const name of adopted) console.log(`  adopted   ${name}  (already recorded; applied by another tool)`);
  const plan = await gate.planMigrations(db, files);

  if (plan.drift.length > 0) {
    for (const d of plan.drift) console.error(`  DRIFT     ${d.name}: recorded ${d.recorded.slice(0, 12)}, file is now ${d.current.slice(0, 12)}`);
    fail('a migration file was changed after it was applied. Restore the file; put the change in a new migration.');
  }
  for (const name of plan.unknown) console.log(`  unknown   ${name}  (recorded in the database, not in this checkout: a newer build's migration)`);

  const rollback = flag('--rollback');
  const verified = flag('--mark-verified');
  if (has('--status')) {
    for (const name of plan.applied) console.log(`  applied   ${name}`);
    for (const file of plan.pending) console.log(`  PENDING   ${file.name}  ${file.sha256.slice(0, 12)}`);
    console.log(plan.pending.length === 0 ? 'Nothing pending.' : `${plan.pending.length} pending.`);
  } else if (rollback !== null) {
    await gate.rollbackLatest(db, files, rollback, actor);
    console.log(`  rolled back  ${rollback}`);
  } else if (verified !== null) {
    const marked = await gate.markVerified(db, files, actor, verified);
    for (const name of marked) console.log(`  verified  ${name}`);
    console.log(marked.length === 0 ? 'Nothing new to mark.' : `Marked ${marked.length} migration(s) verified on ${environment}.`);
  } else {
    const upTo = flag('--up-to') ?? undefined;
    const wanted = plan.pending.filter((f) => !upTo || f.name <= upTo);
    if (rules === 'production' && wanted.length > 0) {
      staging = await openPg(checkedUrl('STAGING_DATABASE_URL', 'staging'), { max: 1 });
      const missing = await gate.stagingEvidence(staging, wanted);
      if (missing.length > 0) {
        for (const m of missing) console.error(`  BLOCKED   ${m.name}: ${m.problem}`);
        fail(`${missing.length} of ${wanted.length} pending migration(s) have not passed staging. Apply them to staging, run the checks, then --mark-verified there.`);
      }
      console.log(`Staging gate          open: ${wanted.length} pending migration(s) applied and verified on staging with identical contents`);
    }
    const applied = await gate.applyPending(db, files, actor, { upTo });
    for (const a of applied) console.log(`  applied   ${a.name}  ${a.duration_ms} ms`);
    console.log(applied.length === 0 ? 'Nothing to do.' : `Applied ${applied.length} migration(s) to ${environment}.`);
  }
} catch (err) {
  console.error(`migrate-env: FAILED — ${err instanceof Error ? err.message : String(err)}`);
  code = 1;
} finally {
  await db.close();
  if (staging) await staging.close();
}
process.exit(code);
