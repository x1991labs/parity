/**
 * Database port. Picks the implementation from the environment:
 *
 *   DATABASE_URL set   → `pg` (Supabase). Required in production.
 *   otherwise          → PGlite in-process (tests, local development),
 *                        migrated automatically on open.
 *
 * Connection lifetime:
 *   - Node (next start, scripts, tests): one pool per process, on globalThis
 *     so it survives dev HMR.
 *   - Cloudflare Workers: a socket cannot be reused by a later request, so
 *     there is NO module-global pool. Each request (and each background task)
 *     opens its own small pool inside `withRequestScope` and closes it when
 *     the scope ends. Point DATABASE_URL at the Supabase transaction pooler
 *     (or a Hyperdrive connection string) so connects are cheap.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../../env.ts';
import type { Database } from './types.ts';

export type { Database, Param, Queryable, Row } from './types.ts';

interface RequestScope {
  db?: Promise<Database>;
}

const globals = globalThis as unknown as { __parityDb?: { key: string; db: Promise<Database> } };
const requestScope = new AsyncLocalStorage<RequestScope>();

async function open(ephemeral: boolean): Promise<Database> {
  const url = config.databaseUrl;
  if (url) {
    const { openPg } = await import('./pg.ts');
    return openPg(url, { max: ephemeral ? Math.min(config.dbPoolMax, 3) : config.dbPoolMax, ephemeral });
  }
  if (config.isProduction || config.isWorkers) {
    throw new Error('DATABASE_URL is required in production; refusing to start on the embedded development database');
  }
  const { openPglite } = await import('./pglite.ts');
  const db = await openPglite(config.pgliteDir, config.pgliteModule);
  const { applyMigrations } = await import('../../migrate.ts');
  await applyMigrations(db);
  return db;
}

/** The database for the current request (Workers) or process (Node). */
export function getDb(): Promise<Database> {
  if (config.isWorkers) {
    const scope = requestScope.getStore();
    if (!scope) throw new Error('Database used outside a request scope');
    scope.db ??= open(true);
    return scope.db;
  }
  const key = config.databaseUrl ?? `pglite:${config.pgliteDir}`;
  if (globals.__parityDb?.key !== key) {
    const db = open(false);
    globals.__parityDb = { key, db };
    db.catch(() => {
      if (globals.__parityDb?.db === db) globals.__parityDb = undefined;
    });
  }
  return globals.__parityDb!.db;
}

/**
 * Runs `fn` with a request-scoped connection on Workers (closed afterwards).
 * A no-op wrapper on Node, where the pool is process-wide.
 */
export async function withRequestScope<T>(fn: () => Promise<T>): Promise<T> {
  if (!config.isWorkers) return fn();
  const scope: RequestScope = {};
  try {
    return await requestScope.run(scope, fn);
  } finally {
    if (scope.db) {
      await scope.db.then((db) => db.close()).catch(() => {});
    }
  }
}

/** Closes and forgets the process-wide connection (tests, scripts). */
export async function closeDb(): Promise<void> {
  const current = globals.__parityDb;
  globals.__parityDb = undefined;
  if (current) await (await current.db.catch(() => null))?.close();
}
