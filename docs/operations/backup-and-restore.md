---
internal: true
title: Backup and restore
description: The restore drill, its timings on a production-sized synthetic dataset, and what it cannot show.
section: Reference
order: 100
---

# Backup and restore

## What has to survive

| Data | Where | Backed up by |
|---|---|---|
| Organisations, projects, runs, scenario index, reviews, audit log, quotas, **the usage ledger** | PostgreSQL (Supabase) | Supabase's automated backups; optionally point-in-time recovery. **Which of these the project's plan includes must be confirmed when the project is created** |
| Scenario payloads (encrypted) | R2 | Nothing by default. R2 has no automatic backup. Losing the bucket loses the bodies of every run; the run index, verdicts and differences stay in PostgreSQL |
| `PARITY_DATA_KEY` and earlier keys | Worker secrets | **Not recoverable from Cloudflare** (secrets are write-only). It must be stored somewhere else by the owner. Without it every stored payload is unreadable, whatever else is restored |
| Identities | Clerk | Clerk |

A database restored to an earlier time and a bucket that was not: runs created after that time
have artifacts with no row (the purge queue does not know them; they are orphans that cost
storage), and runs deleted after that time have rows with no artifacts (the run opens and its
scenario bodies fail to load). The R2-versus-`org_usage` comparison in
[Monitoring](./monitoring.md) is what finds the first; nothing finds the second yet.

## The drill

`apps/web/scripts/restore-drill.sh`:

1. `pg_dump` (custom format) of the source database;
2. `pg_restore` into a new database on the same server;
3. compares, table by table, row counts and a content hash; the recorded migrations; and every
   index, trigger and constraint definition;
4. checks the copy still behaves: the usage ledger tables and the audit log still refuse
   `UPDATE` (those guarantees are triggers, and a restore that lost them would look fine and
   silently allow edits), and the migration runner finds nothing to apply;
5. prints how long each step took, drops the copy.

`--synthetic <runs>` first builds its own source database from the migrations and
`scripts/synthetic-data.sql`, so the drill can be run at production size with no real data.

### Run on 28 November 2026: 100,000 runs

`scripts/restore-drill.sh --synthetic 100000 postgres://postgres:…@127.0.0.1:55521/postgres`,
PostgreSQL 17.12 in a local container on an Apple-silicon laptop, data directory on the host
disk through the container file share (slower than a native volume).

```
1. Backup (pg_dump, custom format)
   database 368 MiB on disk, backup 12 MiB (12749146 bytes), 1484 ms
2. Restore into a new database
   11963 ms
3. Compare
   28 tables, 849056 rows: counts and content hashes identical
     parity.audit_log                        100000 rows
     parity.blobs                              2000 rows
     parity.project_tokens                     1000 rows
     parity.projects                           1000 rows
     parity.reviews                           20000 rows
     parity.run_differences                   40000 rows
     parity.runs                             100000 rows
     parity.scenarios                        500000 rows
     x1991.memberships                         2000 rows
     x1991.usage_ledger                       80050 rows
     x1991.users                               2000 rows
   5 recorded migrations identical
   149 indexes, triggers and constraints identical
4. The restored copy behaves like the original
   usage ledger tables still refuse UPDATE
   audit log still refuses UPDATE
   migration runner: Nothing to do.
Timings (client tools run in containers; 482 ms of container start subtracted from each):
   generate synthetic data               49235 ms
   backup (pg_dump)                       1484 ms
   restore (pg_restore)                  11963 ms
   fingerprint source                     3682 ms
   fingerprint copy                       3013 ms
   migration runner on the copy           1348 ms
Restore drill passed in 79 s.
```

| Step | Time | Note |
|---|---|---|
| Backup | 1.5 s | 368 MiB of database became a 12 MiB dump |
| Restore | 12.0 s | Includes rebuilding every index |
| Verification | 6.7 s | Two full-table hashes of 849,056 rows |
| Whole drill | 79 s | 49 s of it is generating the data |

How far these numbers carry:

- **The dump is unrealistically small.** Synthetic rows are repetitive and compress about 30:1.
  Real report metadata will not. Expect a backup nearer the size of the database.
- **Artifacts are not in this database in production.** The drill holds 2,000 small chunks to
  exercise `bytea`; production keeps them in R2, where this drill does not look.
- A restore on the provider is a different operation (their backup format, their hardware,
  possibly a new project and a new connection string). The 12 s here says the *schema and data
  shape* restore without trouble at this size; it does not predict their restore time.
- Recovery time for a real incident also includes: noticing, deciding, restoring, repointing
  Hyperdrive at the restored database, and checking. None of that is measured.

### Earlier run: the small database

The drill first passed on 28 November 2026 on a 25-row database in 5 s (`REMEDIATION.md`, W5a).
That version did not compare index, trigger and constraint definitions or test the append-only
triggers; the current one does.

## Recovery procedures

**A bad release** — roll the Worker back ([Rollback](./rollback.md)). No restore.

**A bad migration or bad writes** — fix forward ([Rollback](./rollback.md)). A restore discards
every upload since the backup; it is the last resort, not the first.

**The database is lost or corrupted:**

1. Shut uploads (`PARITY_INGEST_DISABLED=1`) so nothing is accepted into a database that is
   about to be replaced. The CLI's exit code and local report do not depend on the upload.
2. Restore on the provider: the latest backup, or a point in time just before the damage if
   point-in-time recovery is enabled.
3. If the restore produced a new project: update the Hyperdrive configuration to the new
   connection string, and the project ref in the environment registry
   (`src/server/ops/environment.ts`); `npm run env:check -- production` must pass.
4. `npm run db:migrate:env -- production --status`: nothing pending, no drift. `GET
   /api/health/ready`: 200.
5. Open a recent run and one scenario body (proves the data key matches the restored rows).
6. Reopen uploads. Tell affected workspaces which interval of uploads was lost; their CI can
   upload those reports again (uploads are idempotent per run id).

**The bucket is lost** — runs keep their index, verdicts and differences; bodies are gone.
There is no procedure that brings them back. Whether to enable R2 object versioning or a
replication job is a cost decision for the owner; it is not configured.

**The data key is lost** — every stored payload is unreadable. There is no procedure. Keep a
copy of `PARITY_DATA_KEY` (and of each previous key) outside Cloudflare.

## Verified locally / only on the providers

| Claim | Status |
|---|---|
| A logical backup of 849,056 rows restores to an identical database: rows, hashes, migrations, 149 indexes / triggers / constraints | Run locally |
| The restored copy keeps the append-only guarantees and needs no migration | Run locally |
| Timings above | Run locally, once, on a laptop. Not a benchmark |
| Supabase's automated backups exist for the project and can be restored | **Never tested. No project has been restored, and the plan's backup terms have not been checked** |
| Point-in-time recovery | Not enabled, not tested |
| A restore through Supabase preserves the `x1991` and `parity` schemas, row level security and the revoked grants | Providers only |
| Repointing Hyperdrive after a restore | Providers only |
| R2 durability, versioning, or any artifact backup | Not configured |
| The data key is stored anywhere but the Worker | Owner |
| Recovery time and recovery point objectives | **Not defined.** They need the owner: how much upload history may be lost, and how long the workspace may be down |
