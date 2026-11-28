/**
 * Database port. Picks the implementation from the environment
 * (`selectDatabaseTarget`):
 *
 *   on Workers with a HYPERDRIVE binding → `pg` through Cloudflare Hyperdrive
 *                        (`env.HYPERDRIVE.connectionString`). Hyperdrive keeps
 *                        the warm pool to Supabase and terminates TLS, so the
 *                        Worker's own connect is cheap and plain.
 *   DATABASE_URL set   → `pg` straight to Postgres (Supabase pooler). Used by
 *                        Node hosts, scripts, and Workers without Hyperdrive.
 *   otherwise          → PGlite in-process (tests, local development),
 *                        migrated automatically on open. Never in production.
 *
 * Connection lifetime:
 *   - Node (next start, scripts, tests): one pool per process, on globalThis
 *     so it survives dev HMR.
 *   - Cloudflare Workers: a socket cannot be reused by a later request, so
 *     there is NO module-global pool or client. Each request (and each
 *     background task, queue batch and cron tick) gets its own clients inside
 *     `withRequestScope`, opened lazily and closed when the scope ends. A
 *     typical request uses exactly one; a second is opened only for work that
 *     must not join an open transaction.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../../env.ts';
import { getBindings } from '../cloudflare/index.ts';
import type { Database } from './types.ts';

export type { Database, Param, Queryable, Row } from './types.ts';

interface RequestScope {
  db?: Promise<Database>;
  /** Analytics events emitted in this scope (capped per request). */
  analyticsEvents: number;
}

export type DatabaseTarget =
  | { kind: 'hyperdrive'; connectionString: string }
  | { kind: 'url'; connectionString: string }
  | { kind: 'pglite' };

export interface DatabaseSelectionInput {
  isWorkers: boolean;
  isProduction: boolean;
  /** `env.HYPERDRIVE`, when bound. */
  hyperdrive?: { connectionString?: unknown } | null;
  /** DATABASE_URL. */
  databaseUrl: string | null;
}

/**
 * Which database to use. Pure, so it is unit-tested with fakes:
 * Hyperdrive wins on Workers; DATABASE_URL otherwise; the embedded database
 * only off Workers and outside production.
 */
export function selectDatabaseTarget(input: DatabaseSelectionInput): DatabaseTarget {
  const viaHyperdrive = input.hyperdrive?.connectionString;
  if (input.isWorkers && typeof viaHyperdrive === 'string' && viaHyperdrive.trim() !== '') {
    return { kind: 'hyperdrive', connectionString: viaHyperdrive };
  }
  if (input.databaseUrl) return { kind: 'url', connectionString: input.databaseUrl };
  if (input.isWorkers) {
    throw new Error('No database configured: bind HYPERDRIVE in wrangler.jsonc or set the DATABASE_URL secret');
  }
  if (input.isProduction) {
    throw new Error('DATABASE_URL is required in production; refusing to start on the embedded development database');
  }
  return { kind: 'pglite' };
}

const currentTarget = (): DatabaseTarget =>
  selectDatabaseTarget({
    isWorkers: config.isWorkers,
    isProduction: config.isProduction,
    hyperdrive: config.isWorkers ? getBindings()?.HYPERDRIVE : null,
    databaseUrl: config.databaseUrl,
  });

const globals = globalThis as unknown as { __parityDb?: { key: string; db: Promise<Database> } };
const requestScope = new AsyncLocalStorage<RequestScope>();

async function open(ephemeral: boolean): Promise<Database> {
  const target = currentTarget();
  if (target.kind !== 'pglite') {
    const { openPg } = await import('./pg.ts');
    return openPg(target.connectionString, {
      max: ephemeral ? Math.min(config.dbPoolMax, 3) : config.dbPoolMax,
      ephemeral,
      // Hyperdrive terminates TLS to the origin itself; the hop to it never leaves Cloudflare.
      tls: target.kind === 'hyperdrive' ? 'off' : 'configured',
    });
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
 * Runs `fn` in its own scope: on Workers with request-scoped connections
 * (closed afterwards); on Node the pool stays process-wide and the scope only
 * carries per-request counters.
 */
export async function withRequestScope<T>(fn: () => Promise<T>): Promise<T> {
  const scope: RequestScope = { analyticsEvents: 0 };
  if (!config.isWorkers) return requestScope.run(scope, fn);
  try {
    return await requestScope.run(scope, fn);
  } finally {
    if (scope.db) {
      await scope.db.then((db) => db.close()).catch(() => {});
    }
  }
}

/**
 * Counts one analytics event against the current request. False once the
 * per-request cap is reached (or always true outside a request scope).
 */
export function takeAnalyticsSlot(max: number): boolean {
  const scope = requestScope.getStore();
  if (!scope) return true;
  if (scope.analyticsEvents >= max) return false;
  scope.analyticsEvents++;
  return true;
}

/** Closes and forgets the process-wide connection (tests, scripts). */
export async function closeDb(): Promise<void> {
  const current = globals.__parityDb;
  globals.__parityDb = undefined;
  if (current) await (await current.db.catch(() => null))?.close();
}
