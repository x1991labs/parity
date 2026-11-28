export type Param = string | number | boolean | null | Uint8Array;
export type Row = Record<string, unknown>;

export interface Queryable {
  query<T = Row>(sql: string, params?: Param[]): Promise<T[]>;
  /** Runs a statement and returns the number of affected rows. */
  exec(sql: string, params?: Param[]): Promise<number>;
  /** Multi-statement SQL without parameters (migrations only). */
  script(sql: string): Promise<void>;
}

export interface Database extends Queryable {
  readonly driver: 'pg' | 'pglite';
  transaction<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const INT8_OID = 20;
