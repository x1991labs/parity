/**
 * Data access helpers over the database port (adapters/database).
 *
 * All SQL is parameterised (`$1`, `$2`, …) and schema-qualified (`parity.`,
 * `x1991.`), because a pooled connection has no reliable search_path.
 *
 * `tx()` stores its client in AsyncLocalStorage, so `query()`/`exec()` called
 * anywhere below it (e.g. `recordAudit`) join the open transaction.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getDb, type Param, type Queryable, type Row } from './adapters/database/index.ts';

export { closeDb, getDb, withRequestScope } from './adapters/database/index.ts';
export type { Database, Param, Queryable } from './adapters/database/index.ts';

const scope = new AsyncLocalStorage<Queryable>();
const current = async (): Promise<Queryable> => scope.getStore() ?? (await getDb());

/** Postgres `text` cannot hold NUL. Untrusted strings may; replace rather than fail. */
function clean(params: Param[]): Param[] {
  let out: Param[] | null = null;
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (typeof p === 'string' && p.includes('\u0000')) {
      out ??= params.slice();
      out[i] = p.replaceAll('\u0000', '�');
    }
  }
  return out ?? params;
}

/** Serialises a value for a `$n::jsonb` parameter (jsonb rejects NUL in strings and keys). */
export function jsonb(value: unknown): string {
  const scrub = (v: unknown): unknown => {
    if (typeof v === 'string') return v.includes('\u0000') ? v.replaceAll('\u0000', '�') : v;
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k) as string, scrub(x)]));
    }
    return v;
  };
  return JSON.stringify(scrub(value)) ?? 'null';
}

export async function query<T = Row>(sql: string, params: Param[] = []): Promise<T[]> {
  return (await current()).query<T>(sql, clean(params));
}

export async function maybeOne<T = Row>(sql: string, params: Param[] = []): Promise<T | undefined> {
  return (await query<T>(sql, params))[0];
}

export async function one<T = Row>(sql: string, params: Param[] = []): Promise<T> {
  const row = await maybeOne<T>(sql, params);
  if (row === undefined) throw new Error('Expected a row, got none');
  return row;
}

export async function exec(sql: string, params: Param[] = []): Promise<number> {
  return (await current()).exec(sql, clean(params));
}

/**
 * Runs `fn` in one transaction on one connection. Nested calls join the outer
 * transaction. Anything thrown rolls the whole transaction back — so never
 * catch a failed statement inside and carry on (Postgres aborts the
 * transaction); use ON CONFLICT instead.
 */
export async function tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
  const outer = scope.getStore();
  if (outer) return fn(outer);
  const db = await getDb();
  return db.transaction((q) => scope.run(q, () => fn(q)));
}

/** Runs `fn` outside any open transaction (work that must not join the caller's). */
export function outsideTx<T>(fn: () => Promise<T>): Promise<T> {
  return scope.exit(fn);
}

/** Postgres unique_violation, optionally for one named constraint/index. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown } | null;
  if (!e || e.code !== '23505') return false;
  return constraint === undefined || e.constraint === constraint;
}

/** `($1, $2), ($3, $4)` for a multi-row INSERT of `rows` × `columns`. */
export function valuesClause(rows: number, columns: number, casts: Record<number, string> = {}): string {
  const out: string[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: string[] = [];
    for (let c = 0; c < columns; c++) cells.push(`$${r * columns + c + 1}${casts[c] ?? ''}`);
    out.push(`(${cells.join(', ')})`);
  }
  return out.join(', ');
}
