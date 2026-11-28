/**
 * Production database: `pg` → Supabase PostgreSQL, through Cloudflare
 * Hyperdrive on Workers or directly (DATABASE_URL).
 *
 * Written for Supabase's transaction-mode pooler (port 6543): no session
 * state, no LISTEN, no named prepared statements (every query is an unnamed
 * statement), and each transaction runs on one checked-out client with
 * explicit BEGIN/COMMIT.
 */
import { config } from '../../env.ts';
import { INT8_OID, type Database, type Param, type Queryable } from './types.ts';

/** `sslmode` in the URL would override our explicit TLS settings; drop it. */
function stripSslParams(url: string): string {
  try {
    const u = new URL(url);
    for (const key of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert']) u.searchParams.delete(key);
    return u.toString();
  } catch {
    throw new Error('DATABASE_URL is not a valid connection URL');
  }
}

export interface PgOptions {
  /** Connections in this pool. */
  max: number;
  /** Per-request pool on Workers: sockets cannot outlive the request that opened them. */
  ephemeral?: boolean;
  /** `off` = no TLS from this process (Hyperdrive: it encrypts the hop to the origin itself). Default `configured` (PARITY_DB_SSL). */
  tls?: 'configured' | 'off';
}

export async function openPg(url: string, options: PgOptions): Promise<Database> {
  const pg = (await import('pg')).default;
  const mode = options.tls === 'off' ? 'disable' : config.dbSsl;
  if (mode === 'disable' && options.tls !== 'off' && config.isStrictProduction) {
    throw new Error('PARITY_DB_SSL=disable is not permitted in production');
  }
  const ssl =
    mode === 'disable'
      ? false
      : mode === 'verify'
        ? { rejectUnauthorized: true, ...(config.dbCaCert ? { ca: config.dbCaCert.replace(/\\n/g, '\n') } : {}) }
        : { rejectUnauthorized: false };
  // int8 (ms timestamps, counts) as JS numbers; all our values are far below 2^53.
  const types = {
    getTypeParser: (oid: number, format?: string) =>
      oid === INT8_OID ? (value: string) => Number(value) : pg.types.getTypeParser(oid, format as 'text'),
  };
  const pool = new pg.Pool({
    connectionString: stripSslParams(url),
    ssl,
    max: options.max,
    idleTimeoutMillis: options.ephemeral ? 1_000 : 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    application_name: 'parity-web',
    types: types as never,
  });
  // An idle client dropped by the pooler must not crash the process. While the pool is being
  // closed (every request on Workers), a socket reporting its own close is expected, not an error.
  let closing = false;
  pool.on('error', (err) => {
    if (!closing) console.error('[parity] database pool error:', err.message);
  });

  type Runner = { query(q: string | { text: string; values?: unknown[]; types?: unknown }): Promise<{ rows: unknown[]; rowCount: number | null }> };
  const wrap = (runner: Runner): Queryable => ({
    async query<T>(sql: string, params: Param[] = []) {
      return (await runner.query({ text: sql, values: params, types })).rows as T[];
    },
    async exec(sql: string, params: Param[] = []) {
      return (await runner.query({ text: sql, values: params, types })).rowCount ?? 0;
    },
    async script(sql: string) {
      await runner.query(sql);
    },
  });

  return {
    driver: 'pg',
    ...wrap(pool as unknown as Runner),
    async transaction<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client as unknown as Runner));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          broken = true;
        }
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => {
      closing = true;
      return pool.end();
    },
  };
}
