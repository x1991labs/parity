/**
 * Local substitute: PGlite, a real PostgreSQL compiled to WASM, in-process.
 * In-memory under test, `apps/web/data/pglite` in development. Never used in
 * production and never bundled into the Worker: this module is only reached
 * through a dynamic import, and PGlite itself through a runtime specifier.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { INT8_OID, type Database, type Param, type Queryable } from './types.ts';

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** PGlite is single-process. A second process on the same directory would corrupt it. */
function lockDirectory(dir: string): () => void {
  mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true });
  const lock = path.join(/* turbopackIgnore: true */ path.dirname(dir), `${path.basename(dir)}.lock`);
  if (existsSync(/* turbopackIgnore: true */ lock)) {
    const pid = Number(readFileSync(/* turbopackIgnore: true */ lock, 'utf8').trim());
    if (Number.isInteger(pid) && pid !== process.pid && pidAlive(pid)) {
      throw new Error(
        `The local database at ${dir} is in use by process ${pid} (a dev server?). Stop it first, or set DATABASE_URL.`,
      );
    }
  }
  writeFileSync(/* turbopackIgnore: true */ lock, String(process.pid));
  const release = () => {
    try {
      if (readFileSync(/* turbopackIgnore: true */ lock, 'utf8').trim() === String(process.pid)) rmSync(/* turbopackIgnore: true */ lock);
    } catch {
      /* already gone */
    }
  };
  process.once('exit', release);
  return release;
}

export async function openPglite(location: string, specifier: string): Promise<Database> {
  // `specifier` arrives as a runtime value from another module on purpose: a literal
  // (or anything a bundler can constant-fold) would pull PGlite's 18 MB of WASM glue
  // into the server bundle and from there into the Worker.
  const { PGlite } = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ specifier)) as typeof import('@electric-sql/pglite');
  const memory = location === 'memory://';
  const dir = memory ? location : path.resolve(/* turbopackIgnore: true */ process.cwd(), location);
  const release = memory ? () => {} : lockDirectory(dir);
  const options = { parsers: { [INT8_OID]: (value: string) => Number(value) } };
  let db: InstanceType<typeof PGlite>;
  try {
    db = memory ? new PGlite(options) : new PGlite(dir, options);
    await db.waitReady;
  } catch (err) {
    release();
    throw err;
  }

  type Runner = {
    query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; affectedRows?: number }>;
    exec(sql: string): Promise<unknown>;
  };
  const wrap = (runner: Runner): Queryable => ({
    async query<T>(sql: string, params: Param[] = []) {
      return (await runner.query(sql, params)).rows as T[];
    },
    async exec(sql: string, params: Param[] = []) {
      return (await runner.query(sql, params)).affectedRows ?? 0;
    },
    async script(sql: string) {
      await runner.exec(sql);
    },
  });

  return {
    driver: 'pglite',
    ...wrap(db as unknown as Runner),
    transaction: <T>(fn: (q: Queryable) => Promise<T>) =>
      db.transaction((tx) => fn(wrap(tx as unknown as Runner))) as Promise<T>,
    async close() {
      await db.close();
      release();
    },
  };
}
