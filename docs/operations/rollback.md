---
internal: true
title: Rollback
description: Rolling back a Worker deployment and a schema change, which migrations are reversible, and the forward-fix procedure.
section: Reference
order: 98
---

# Rollback

Two different things, done in this order of preference:

1. **Roll the Worker back.** Seconds, no data involved. This is the answer to almost every bad
   release.
2. **Leave the schema where it is.** Migrations are additive, so the previous Worker runs on
   the newer schema. A schema rollback is the exception and is usually not possible once data
   has been written.

## Worker

Cloudflare keeps previous versions of a Worker.

```bash
cd apps/web
npx wrangler deployments list --env production          # find the version that was good
npx wrangler rollback <version-id> --env production --message "<why>"
curl -fsS https://parity.x1991labs.com/api/health/ready
```

What a Worker rollback does and does not restore:

| | Rolled back with the version |
|---|---|
| Code and static assets | Yes |
| Plain vars and bindings in `wrangler.jsonc` as of that version | Yes — confirm on the provider; see the table at the end |
| Secrets changed since that version | **Confirm on the provider before relying on it** |
| The database schema and data | No |
| R2 objects, queue contents | No |
| The queue consumer and cron trigger | They belong to the Worker, so the rolled-back code handles them |

After the rollback, `GET /api/health/ready` on the old version answers according to the old
build. A build from before the readiness endpoint existed has no such route: use
`GET /api/health` (200 = up, database reachable).

Decide to roll back, rather than fix forward, when any of these holds for five minutes after a
deploy: readiness is not 200; the 5xx rate is above 2 % of requests; ingestion answers 5xx; sign-in
fails. Rolling back is always allowed without asking; redeploying the fix is a normal release.

**If the release included a migration**, roll back the Worker only. Check that the previous
Worker is healthy on the newer schema (it should be: additive migrations). Then decide about the
schema from the table below, without hurry.

## Schema: what is reversible

| Migration | Reversible? | Why |
|---|---|---|
| `20261128170000_x1991_platform` | **No.** | It is the schema. Reversing it deletes every organisation, user mirror, subscription and outbox row. |
| `20261128170100_parity_product` | **No.** | Same: every project, run, review and audit entry. |
| `20261128180000_parity_usage_quotas` | **No**, in practice. | It added `runs.org_id` and `runs.scenario_rows`, the totals table, the counters and two triggers that every later run depends on. Dropping them loses the daily and monthly counters (not recomputable for past windows) and no released Worker runs without them. |
| `20261128190000_parity_run_coverage` | **No**, once a run has been stored. | One nullable column. Dropping it destroys the coverage facts of every run uploaded since; they are not in any other column. The previous Worker ignores the column, so there is nothing to gain. |
| `20261128200000_x1991_usage_ledger` | **Yes, while the ledger is empty.** After the first entry, **no.** | New tables only; nothing existing changes. `supabase/rollbacks/20261128200000_x1991_usage_ledger.down.sql` drops them and refuses, changing nothing, if the ledger holds an entry, a workspace has set a limit, or a rate was added. A ledger entry is a financial record. |
| `20261128210000_parity_managed_execution` | **Yes, while no managed run exists.** After the first run, **no.** | New tables only; nothing existing changes. `supabase/rollbacks/20261128210000_parity_managed_execution.down.sql` drops them and refuses, changing nothing, if `parity.managed_runs` holds a row: a managed run is the subject of a reservation in the ledger. Destinations, challenges and the kill switch are configuration and go with the tables. Roll back in reverse order: this one before the ledger. |
| `20261129000000_parity_managed_probes` | **Yes.** | One new table (`parity.managed_probes`), two nullable-or-defaulted columns (`managed_executors.capabilities`, `managed_destinations.last_verified_at`) and one constraint (https-only destinations, not validated against old rows). `supabase/rollbacks/20261129000000_parity_managed_probes.down.sql` drops them. A probe is not a financial record: nothing is billed for one, and a destination verified through one stays verified. It must be reversed before `…_parity_managed_execution` can be (newest first). Roll the Worker back first: the build that introduced it reads the columns. |

| `20261129010000_parity_managed_run_report` | **Yes.** | Two columns on `parity.managed_runs`: `share` (how much of the responses a run's report was asked to carry; defaulted) and `credential_check` (what the credential check of a run established; nullable), and one constraint on the first. `supabase/rollbacks/20261129010000_parity_managed_run_report.down.sql` drops them. Neither is a financial record: what a run cost is in the ledger and why a run failed is in `failure_reason`, both of which stay; what is lost is the two notes on runs (the stored reports say which copy they are themselves). It must be reversed before `…_parity_managed_probes` can be (newest first). Roll the Worker back first: the build that introduced it reads and writes the columns. |

So: **four of eight are not reversible, two stop being reversible the first time they are used,
and two (verification probes, the two notes on a managed run) stay reversible.** The procedure that
always exists is the forward fix.

Running a down script, where one exists:

```bash
# Roll the Worker back first: the build that needs these tables reports "not ready" without them.
npm run db:migrate:env -- production --rollback 20261128200000_x1991_usage_ledger
```

The tool only reverses the newest applied migration (reversing out of order leaves a schema no
build was tested against), only when a down script exists, in one transaction, and logs
`rolled_back`. A rollback also discards that migration's `verified` mark.

## Forward fix

For everything else. A schema problem in production is corrected by a **new migration**, through
the same gate as any other:

1. Roll the Worker back if the release is the problem. Stop the bleeding first.
2. If writes themselves are doing damage, shut the gate that feeds them: `PARITY_UPLOADS=0` (or
   `PARITY_INGEST_DISABLED=1`) stops ingestion; `PARITY_MANAGED_EXECUTION=0` stops reservations.
   Reads keep working.
3. Write the corrective migration. Additive where possible: a new column and a backfill rather
   than an in-place rewrite; a new index rather than a changed one.
4. Reproduce the bad state on a copy first: restore the latest backup into a scratch project or
   a local PostgreSQL ([Backup and restore](./backup-and-restore.md)) and apply the fix there.
5. Staging: apply, run the checks, `--mark-verified`.
6. Production: apply. The gate will not let it through otherwise.
7. Never edit the migration that caused the problem. It has been applied; the tool will stop on
   the changed checksum.

Wrong rows in the **usage ledger** are never edited or deleted (the database refuses both). A
wrong charge is corrected with `adjustUsage` — a new entry that names the one it corrects — and a
wrong credit with `voidCredit`. That is the forward fix for money.

## Local rehearsal of the schema part (run on 28 November 2026)

Step D of `apps/web/scripts/rehearse-migrations.sh`, on a database holding 20,000 synthetic runs:

```
D. Schema rollback
   the newest migration, ledger empty:
     rolled back  20261128200000_x1991_usage_ledger
     PENDING   20261128200000_x1991_usage_ledger  9bc9665d2e52
   existing data unchanged by the rollback
   re-applied through the gate (staging still holds its verification):
     applied   20261128200000_x1991_usage_ledger  31 ms
   an older migration, or one without a down script:
   migrate-env: FAILED — 20261128190000_parity_run_coverage is not the newest applied migration (20261128200000_x1991_usage_ledger is). Roll back in reverse order.
   the newest migration once the ledger holds an entry:
   migrate-env: FAILED — x1991.usage_ledger holds entries: this migration is no longer reversible. Fix forward instead.
   refused rollback changed nothing (ledger entry still there)
   forward fix instead: a corrective migration, through the same gate
     BLOCKED   29990101000000_rehearsal_forward_fix: not applied on staging
   staging:      applied   29990101000000_rehearsal_forward_fix  12 ms
   production:   applied   29990101000000_rehearsal_forward_fix  9 ms
   drift: the applied forward-fix file is edited afterwards
   migrate-env: REFUSED — a migration file was changed after it was applied. Restore the file; put the change in a new migration.
```

**The previous Worker's code on the new schema.** The test suite of the commit before this work
(`928f6d5`, 223 tests) was run unchanged against a PostgreSQL 17 database carrying all five
migrations: **221 passed, 2 failed.** The two failures are the tests that pin the exact list of
recorded migrations (`tests/platform.test.ts`, "files are ordered…" and "the runner is
idempotent…"); they fail because a fifth migration is recorded, which is the situation being
rehearsed. Every behavioural test passed: the old code runs on the new schema.

## Verified locally / only on the providers

| Claim | Status |
|---|---|
| The newest migration reverses cleanly while unused, leaving existing data byte-identical | Run locally |
| It refuses once the ledger holds an entry, and changes nothing | Run locally |
| A forward-fix migration goes through the staging gate like any other | Run locally |
| The previous commit's code works on the new schema | Run locally: its own suite, 221 of 223, the 2 being migration-list assertions |
| `wrangler rollback` restores the previous version of this Worker | **Never run.** No Worker with a backend has been deployed, so there is nothing to roll back to. The commands are Cloudflare's documented ones and are untested here |
| What a Worker rollback does to secrets and bindings | Providers only. Read Cloudflare's current documentation and try it on staging before the first production release |
| A rollback while a queue batch or cron tick is in flight | Providers only |
| Restoring the database to a point in time as a way out of a bad migration | Providers only; see [Backup and restore](./backup-and-restore.md) |
