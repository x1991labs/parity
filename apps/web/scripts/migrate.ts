/**
 * npm run db:migrate -w @x1991/parity-web
 *
 * Applies the SQL files in supabase/migrations/ that are not yet recorded in
 * x1991.schema_migrations / parity.schema_migrations, in order, each in its own transaction.
 * `--status` only lists what is applied and what is pending.
 */
import { describeDatabase, loadEnv } from './_env.ts';

loadEnv();
const { closeDb, getDb } = await import('../src/server/db.ts');
const { appliedMigrations, applyMigrations, listMigrationFiles, migrationsDir } = await import('../src/server/migrate.ts');

try {
  console.log(`Database:   ${describeDatabase()}`);
  console.log(`Migrations: ${migrationsDir()}`);
  const db = await getDb(); // the embedded database migrates itself on open
  if (process.argv.includes('--status')) {
    const applied = await appliedMigrations(db);
    for (const file of listMigrationFiles()) {
      const name = file.replace(/\.sql$/, '');
      console.log(`  ${applied.has(name) ? 'applied' : 'PENDING'}  ${name}`);
    }
  } else {
    const result = await applyMigrations(db);
    for (const name of result.skipped) console.log(`  already applied  ${name}`);
    for (const name of result.applied) console.log(`  applied          ${name}`);
    console.log(result.applied.length === 0 ? 'Nothing to do.' : `Applied ${result.applied.length} migration(s).`);
  }
} catch (err) {
  console.error('Migration failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await closeDb();
}
