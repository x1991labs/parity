/**
 * Migrations with a staging gate (Node only: scripts and tests).
 *
 * The plain runner (src/server/migrate.ts) applies whatever is pending. This
 * adds what a production change needs on top of it:
 *
 *   - every applied file is recorded with the SHA-256 of its contents, the
 *     environment, who ran it and how long it took (`x1991.migration_log`);
 *   - a file that was changed after it was applied is detected (drift);
 *   - production accepts a pending migration only when the SAME file (by
 *     checksum) was applied on staging by this tool AND marked verified there
 *     after the checks passed. There is no flag to skip that.
 *
 * `x1991.migration_log` is created by this tool, not by a migration file: it
 * has to exist before the first migration runs.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Database, Queryable } from '../adapters/database/types.ts';
import { appliedMigrations, listMigrationFiles, migrationsDir } from '../migrate.ts';

const LOCK_KEY = 7_291_991;

export const MIGRATION_LOG_DDL = `
create schema if not exists x1991;
create table if not exists x1991.migration_log (
  seq             bigint generated always as identity primary key,
  name            text not null,
  sha256          text not null,
  environment     text not null,
  -- applied: this tool ran the file. adopted: the file was already recorded when this tool
  -- first saw the database (its checksum is the file's today, not proof of what ran).
  -- verified: the checks passed against this database with this file applied.
  action          text not null check (action in ('applied', 'adopted', 'verified', 'rolled_back')),
  applied_by      text not null default '',
  source_revision text not null default '',
  duration_ms     bigint not null default 0,
  note            text not null default '',
  at              timestamptz not null default now()
);
create index if not exists migration_log_name_idx on x1991.migration_log (name, seq);
alter table x1991.migration_log enable row level security;
revoke all on x1991.migration_log from public;
`;

export interface MigrationFile {
  name: string;
  sha256: string;
  sql: string;
}

export function readMigrationFiles(dir = migrationsDir()): MigrationFile[] {
  return listMigrationFiles(dir).map((file) => {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    return { name: file.replace(/\.sql$/, ''), sha256: createHash('sha256').update(sql).digest('hex'), sql };
  });
}

interface LogRow {
  seq: number;
  name: string;
  sha256: string;
  environment: string;
  action: 'applied' | 'adopted' | 'verified' | 'rolled_back';
}

export async function ensureLog(db: Database): Promise<void> {
  await db.script(MIGRATION_LOG_DDL);
}

const readLog = (q: Queryable): Promise<LogRow[]> => q.query<LogRow>('select seq, name, sha256, environment, action from x1991.migration_log order by seq');

/** The newest record of each migration's application, ignoring anything before its last rollback. */
function currentState(log: LogRow[]): Map<string, { applied?: LogRow; verified?: LogRow }> {
  const state = new Map<string, { applied?: LogRow; verified?: LogRow }>();
  for (const row of log) {
    if (row.action === 'rolled_back') state.delete(row.name);
    else if (row.action === 'verified') {
      const entry = state.get(row.name);
      if (entry?.applied && entry.applied.sha256 === row.sha256) entry.verified = row;
    } else state.set(row.name, { applied: row });
  }
  return state;
}

export interface Plan {
  applied: string[];
  pending: MigrationFile[];
  /** Applied migrations whose file no longer has the checksum that was recorded. */
  drift: { name: string; recorded: string; current: string }[];
  /** Recorded in the database but absent from the directory (a newer build's migration, or a deleted file). */
  unknown: string[];
}

export async function planMigrations(db: Database, files: MigrationFile[]): Promise<Plan> {
  await ensureLog(db);
  const recorded = await appliedMigrations(db);
  const state = currentState(await readLog(db));
  const plan: Plan = { applied: [], pending: [], drift: [], unknown: [...recorded].filter((name) => !files.some((f) => f.name === name)).sort() };
  for (const file of files) {
    if (!recorded.has(file.name)) {
      plan.pending.push(file);
      continue;
    }
    plan.applied.push(file.name);
    const logged = state.get(file.name)?.applied;
    if (logged && logged.sha256 !== file.sha256) plan.drift.push({ name: file.name, recorded: logged.sha256, current: file.sha256 });
  }
  return plan;
}

export interface Actor {
  environment: string;
  by?: string;
  revision?: string;
}

/**
 * Records migrations that some other tool applied before this one saw the
 * database, so that later drift is detectable. Never counts as staging evidence.
 */
export async function adoptExisting(db: Database, files: MigrationFile[], actor: Actor): Promise<string[]> {
  await ensureLog(db);
  const recorded = await appliedMigrations(db);
  const state = currentState(await readLog(db));
  const adopted: string[] = [];
  for (const file of files) {
    if (!recorded.has(file.name) || state.get(file.name)?.applied) continue;
    await db.exec(`insert into x1991.migration_log (name, sha256, environment, action, applied_by, source_revision, note) values ($1, $2, $3, 'adopted', $4, $5, 'already recorded when first seen')`, [file.name, file.sha256, actor.environment, actor.by ?? '', actor.revision ?? '']);
    adopted.push(file.name);
  }
  return adopted;
}

export interface Evidence {
  name: string;
  problem: string;
}

/**
 * The gate. For each migration about to be applied to production: was this
 * exact file applied on staging by this tool, and verified there afterwards?
 * Returns what is missing; empty means the gate is open.
 */
export async function stagingEvidence(staging: Database, pending: MigrationFile[]): Promise<Evidence[]> {
  const missing: Evidence[] = [];
  const exists = await staging.query<{ ok: boolean }>(`select to_regclass('x1991.migration_log') is not null as ok`);
  const recorded = await appliedMigrations(staging);
  const state = exists[0]?.ok ? currentState(await readLog(staging)) : new Map<string, { applied?: LogRow; verified?: LogRow }>();
  for (const file of pending) {
    const entry = state.get(file.name);
    if (!recorded.has(file.name) || !entry?.applied) missing.push({ name: file.name, problem: 'not applied on staging' });
    else if (entry.applied.action !== 'applied') missing.push({ name: file.name, problem: 'present on staging but not applied there by this tool, so what ran is not known' });
    else if (entry.applied.sha256 !== file.sha256) missing.push({ name: file.name, problem: 'the file applied on staging had different contents' });
    else if (!entry.verified) missing.push({ name: file.name, problem: 'applied on staging but not marked verified' });
  }
  return missing;
}

export interface Applied {
  name: string;
  duration_ms: number;
}

/** Applies pending migrations in order, each in its own transaction, and logs each one. */
export async function applyPending(db: Database, files: MigrationFile[], actor: Actor, options: { upTo?: string } = {}): Promise<Applied[]> {
  await ensureLog(db);
  const done: Applied[] = [];
  for (const file of files) {
    if (options.upTo && file.name > options.upTo) break;
    const started = Date.now();
    const applied = await db.transaction(async (q) => {
      await q.query('select pg_advisory_xact_lock($1)', [LOCK_KEY]);
      if ((await appliedMigrations(q)).has(file.name)) return false;
      await q.script(file.sql);
      if (!(await appliedMigrations(q)).has(file.name)) throw new Error(`Migration ${file.name} did not record itself in a schema_migrations table`);
      await q.exec(`insert into x1991.migration_log (name, sha256, environment, action, applied_by, source_revision, duration_ms) values ($1, $2, $3, 'applied', $4, $5, $6)`, [file.name, file.sha256, actor.environment, actor.by ?? '', actor.revision ?? '', Date.now() - started]);
      return true;
    });
    if (applied) done.push({ name: file.name, duration_ms: Date.now() - started });
  }
  return done;
}

/** Marks every applied-by-this-tool migration that is not yet verified as verified. `note` says what was run. */
export async function markVerified(db: Database, files: MigrationFile[], actor: Actor, note: string): Promise<string[]> {
  if (!note.trim()) throw new Error('Say what was verified (the command and its result)');
  await ensureLog(db);
  const plan = await planMigrations(db, files);
  if (plan.pending.length > 0) throw new Error(`Cannot mark verified with ${plan.pending.length} migration(s) still pending: the checks did not run against the final schema`);
  if (plan.drift.length > 0) throw new Error(`Cannot mark verified: ${plan.drift.map((d) => d.name).join(', ')} changed after being applied`);
  const state = currentState(await readLog(db));
  const marked: string[] = [];
  for (const file of files) {
    const entry = state.get(file.name);
    if (!entry?.applied || entry.verified) continue;
    await db.exec(`insert into x1991.migration_log (name, sha256, environment, action, applied_by, source_revision, note) values ($1, $2, $3, 'verified', $4, $5, $6)`, [file.name, file.sha256, actor.environment, actor.by ?? '', actor.revision ?? '', note.slice(0, 1000)]);
    marked.push(file.name);
  }
  return marked;
}

export function rollbackFile(name: string, dir = migrationsDir()): string | null {
  const file = path.join(path.dirname(dir), 'rollbacks', `${name}.down.sql`);
  return existsSync(file) ? file : null;
}

/**
 * Runs the down script of the NEWEST applied migration, if it has one. Only the
 * newest: reversing out of order leaves a schema no build was tested against.
 */
export async function rollbackLatest(db: Database, files: MigrationFile[], name: string, actor: Actor, dir = migrationsDir()): Promise<void> {
  await ensureLog(db);
  const plan = await planMigrations(db, files);
  const newest = plan.applied[plan.applied.length - 1];
  if (!plan.applied.includes(name)) throw new Error(`${name} is not applied`);
  if (newest !== name) throw new Error(`${name} is not the newest applied migration (${newest} is). Roll back in reverse order.`);
  const file = rollbackFile(name, dir);
  if (!file) throw new Error(`${name} has no down script: it is not reversible. Fix forward (docs/operations/rollback.md).`);
  const sql = readFileSync(file, 'utf8');
  const sha = files.find((f) => f.name === name)!.sha256;
  await db.transaction(async (q) => {
    await q.query('select pg_advisory_xact_lock($1)', [LOCK_KEY]);
    await q.script(sql);
    if ((await appliedMigrations(q)).has(name)) throw new Error(`The down script of ${name} did not remove its schema_migrations record`);
    await q.exec(`insert into x1991.migration_log (name, sha256, environment, action, applied_by, source_revision) values ($1, $2, $3, 'rolled_back', $4, $5)`, [name, sha, actor.environment, actor.by ?? '', actor.revision ?? '']);
  });
}
