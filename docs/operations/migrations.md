---
internal: true
title: Migrations
description: Applying schema migrations to a named database, with a staging gate in front of production.
section: Reference
order: 97
---

# Migrations

Owner's rule: **verify migrations in staging before production.** The tool enforces it; it is
not left to the operator's memory.

## The files

`supabase/migrations/<timestamp>_<name>.sql`. Each is idempotent and records itself in
`x1991.schema_migrations` or `parity.schema_migrations`. Rules for a new one:

1. **Additive only** (expand, never contract in the same release): new tables, new nullable
   columns, new indexes. The previous Worker must keep working on the new schema, because a
   Worker rollback does not roll the schema back ([Rollback](./rollback.md)).
2. Never edit a file that has been applied anywhere. The tool detects it and stops.
3. Add the name to `EXPECTED_MIGRATIONS` in `apps/web/src/server/ops/schema.ts` in the same
   change (a test fails otherwise). The readiness endpoint uses that list.
4. If it can be reversed without losing data, add `supabase/rollbacks/<name>.down.sql` and say
   in it when it stops being reversible.

## The tool

`apps/web/scripts/migrate-env.ts`, as `npm run db:migrate:env -- <local|staging|production>`.
`DATABASE_URL` is the target. Use a session or direct connection, not the transaction pooler:
migrations run multi-statement scripts under an advisory lock.

What it does, in order:

1. **Checks the database is the one named.** `local` must be a loopback address. `staging` and
   `production` must match that environment's Supabase project in the registry
   ([Environments](./environments.md)); the other environment's database, an unknown one, or an
   environment whose project is not recorded yet is refused.
2. **Creates `x1991.migration_log`** if it is missing (the tool owns this table; it has to exist
   before the first migration).
3. **Adopts** migrations that some other tool applied earlier: logged as `adopted`, with today's
   checksum, so later drift is visible. An adopted migration is never staging evidence.
4. **Stops on drift**: an applied migration whose file no longer has the recorded SHA-256.
5. **For production, asks staging** (`STAGING_DATABASE_URL`, read-only): every pending migration
   must have been *applied on staging by this tool* with *identical contents* and then *marked
   verified* there. Otherwise it prints which migration is blocked and why, and exits 1.
   There is no flag that skips this.
6. **Applies** each pending file in its own transaction and writes one log row per file: name,
   SHA-256, environment, who (`MIGRATE_BY`, default the OS user), the git revision, duration.

`x1991.migration_log` actions: `applied`, `adopted`, `verified`, `rolled_back`. It is the record
of what ran where; `schema_migrations` remains what the application and other tools read.

## Procedure

```bash
cd apps/web

# 1. Staging
export DATABASE_URL='<staging, session mode>'
npm run db:migrate:env -- staging --status      # what is pending
npm run db:migrate:env -- staging               # apply
npm run cf:deploy:staging                       # the build that uses the new schema
curl -fsS https://staging.parity.x1991labs.com/api/health/ready    # 200, all four checks ok
# Run the checks against staging: the Workers smoke test, an upload from the CLI, a look at
# a run. Then say what was run:
npm run db:migrate:env -- staging --mark-verified "<what was run, what it printed, when>"

# 2. Production, only now
export STAGING_DATABASE_URL="$DATABASE_URL"
export DATABASE_URL='<production, session mode>'
npm run db:migrate:env -- production --status
npm run db:migrate:env -- production            # refuses unless staging applied + verified the same files
npm run cf:deploy:production
curl -fsS https://parity.x1991labs.com/api/health/ready
```

Schema first, then the Worker. The new Worker reports `schema: failed` on readiness until its
migrations are there; the old Worker does not notice an additive migration.

`--mark-verified` is an operator's statement, and the tool cannot check it. It refuses to
record one while anything is pending or has drifted, and it keeps the text you give it. What it
adds over a checklist: production cannot move without that statement existing for the exact
bytes about to be applied.

## Local rehearsal (run on 28 November 2026)

`apps/web/scripts/rehearse-migrations.sh postgres://postgres:…@127.0.0.1:55521 20000`, against
PostgreSQL 17.12 in a local container. It creates three scratch databases and drops them.

**A. Fresh database → all migrations → suite.**

```
  applied   20261128170000_x1991_platform  32 ms
  applied   20261128170100_parity_product  53 ms
  applied   20261128180000_parity_usage_quotas  17 ms
  applied   20261128190000_parity_run_coverage  7 ms
  applied   20261128200000_x1991_usage_ledger  30 ms
Applied 5 migration(s) to local.
 Test Files  14 passed (14)
      Tests  351 passed (351)
```

**B. Previous schema with data present → the new migration.** Two databases at
`20261128190000_parity_run_coverage`, each loaded with 20,000 synthetic runs (159,200 rows in 22
tables), then `20261128200000_x1991_usage_ledger`:

```
  applied   20261128200000_x1991_usage_ledger  56 ms
existing data unchanged: same row counts and content hashes in every pre-existing table
```

**C. The staging gate.**

```
production before staging has the migration:
  BLOCKED   20261128200000_x1991_usage_ledger: not applied on staging
production while staging is applied but not verified:
  BLOCKED   20261128200000_x1991_usage_ledger: applied on staging but not marked verified
production after staging verified it:
Staging gate          open: 1 pending migration(s) applied and verified on staging with identical contents
  applied   20261128200000_x1991_usage_ledger  45 ms
existing data unchanged on production
```

Step D (rollback and forward fix) is in [Rollback](./rollback.md).

`tests/operations.test.ts` ("migrations with a staging gate", 6 tests) covers the same logic on
two in-process databases, plus: a file with different contents from what staging ran is blocked;
a database migrated by another tool gives no evidence; verification is refused while anything
is pending.

## Verified locally / only on the providers

| Claim | Status |
|---|---|
| All five migrations apply to an empty PostgreSQL 17 and the suite (351 tests) passes on the result | Run locally |
| The new migration applies to the previous schema with 159,200 rows present and changes none of them | Run locally |
| Production is refused until staging has applied and verified identical files | Run locally, on local databases standing in for both (`--rehearse-as`) |
| Drift is detected | Run locally |
| The tool refuses a `DATABASE_URL` that is not the named environment's | Logic tested with a filled-in registry; never against a real Supabase URL |
| Any migration applied to the Supabase staging or production project | **Not done. No migration has been applied to any remote database**, including `20261128190000_parity_run_coverage` and `20261128200000_x1991_usage_ledger` |
| Behaviour through Supabase's pooler, with Supabase's roles (`anon`, `authenticated`) present | Providers only. The `revoke` blocks for those roles have never executed: they do not exist on plain PostgreSQL |
| Lock time and duration of a migration on a production-sized, live database | Providers only. The new migration only creates tables, so it takes no lock on an existing table; a future one that alters `parity.runs` or `parity.scenarios` must be timed on staging with production-sized data first |
