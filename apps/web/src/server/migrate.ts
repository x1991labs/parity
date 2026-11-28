/**
 * Migration runner (Node only: scripts, tests and the embedded dev database).
 * Applies the plain SQL files in `supabase/migrations/` (repo root) that are
 * not yet recorded, in name order, each in its own transaction.
 *
 * The files are idempotent and self-recording — each ends by inserting its own
 * name into `x1991.schema_migrations` (shared platform files) or
 * `parity.schema_migrations` (product files) — so they can equally be applied
 * with the Supabase CLI or any SQL tool; this runner then sees them as done.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Database, Queryable } from './adapters/database/types.ts';

const FILE_PATTERN = /^\d{14}_[a-z0-9_]+\.sql$/;
const LOCK_KEY = 7_291_991;

export function migrationsDir(): string {
  if (process.env.PARITY_MIGRATIONS_DIR) return path.resolve(/* turbopackIgnore: true */ process.env.PARITY_MIGRATIONS_DIR);
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(/* turbopackIgnore: true */ dir, 'supabase', 'migrations');
    if (existsSync(/* turbopackIgnore: true */ candidate)) return candidate;
    const parent = path.dirname(/* turbopackIgnore: true */ dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Cannot find supabase/migrations; set PARITY_MIGRATIONS_DIR');
}

export function listMigrationFiles(dir = migrationsDir()): string[] {
  return readdirSync(/* turbopackIgnore: true */ dir)
    .filter((file) => FILE_PATTERN.test(file))
    .sort();
}

const LEDGERS = ['x1991.schema_migrations', 'parity.schema_migrations'];

/** Names recorded in either ledger. Missing ledgers count as empty. */
export async function appliedMigrations(q: Queryable): Promise<Set<string>> {
  const names = new Set<string>();
  for (const ledger of LEDGERS) {
    const exists = await q.query<{ ok: boolean }>('select to_regclass($1) is not null as ok', [ledger]);
    if (!exists[0]?.ok) continue;
    for (const row of await q.query<{ name: string }>(`select name from ${ledger}`)) names.add(row.name);
  }
  return names;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function applyMigrations(db: Database, dir = migrationsDir()): Promise<MigrationResult> {
  const result: MigrationResult = { applied: [], skipped: [] };
  for (const file of listMigrationFiles(dir)) {
    const name = file.replace(/\.sql$/, '');
    const sql = readFileSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ dir, file), 'utf8');
    const applied = await db.transaction(async (q) => {
      // Serialises concurrent runners; released at commit (pooler-safe).
      await q.query('select pg_advisory_xact_lock($1)', [LOCK_KEY]);
      if ((await appliedMigrations(q)).has(name)) return false;
      await q.script(sql);
      if (!(await appliedMigrations(q)).has(name)) {
        throw new Error(`Migration ${name} did not record itself in a schema_migrations table`);
      }
      return true;
    });
    (applied ? result.applied : result.skipped).push(name);
  }
  return result;
}
