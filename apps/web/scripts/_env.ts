/**
 * Loads apps/web/.env.local and .env for the command-line scripts, the same
 * files Next.js reads. Variables already set in the environment win, so
 * `DATABASE_URL= npm run seed` forces the local embedded database.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

export function loadEnv(): void {
  if (process.env.PARITY_SKIP_ENV_FILES === '1') return;
  const root = path.resolve(import.meta.dirname, '..');
  process.chdir(root); // data/ and supabase/migrations are resolved from here
  for (const name of ['.env.local', '.env']) {
    const file = path.join(root, name);
    if (existsSync(file)) process.loadEnvFile(file); // never overrides existing variables
  }
}

/** Where the data goes, without revealing credentials. */
export function describeDatabase(): string {
  const url = process.env.DATABASE_URL;
  if (!url) return `embedded PGlite at ${process.env.PARITY_PGLITE_DIR || 'data/pglite'}`;
  try {
    const u = new URL(url);
    return `PostgreSQL at ${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return 'PostgreSQL (DATABASE_URL)';
  }
}
