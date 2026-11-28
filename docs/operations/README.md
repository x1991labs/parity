---
internal: true
title: Hosted workspace operations
description: Environments, migrations, rollback, monitoring and backups for the hosted workspace. Internal; not published.
section: Reference
order: 95
---

# Hosted workspace operations

How the hosted workspace (`apps/web`) is operated. Written on 28 November 2026, before anything
is provisioned: **no staging or production environment exists.** Every procedure here was
rehearsed against a local PostgreSQL 17, and each document ends with a table that says exactly
what was run locally and what can only be verified on the managed providers.

| Document | What it covers |
|---|---|
| [Environments](./environments.md) | Staging versus production: variables, Clerk instance, database, bucket, queues; the check that refuses a mis-pointed configuration; the four release gates |
| [Migrations](./migrations.md) | Applying migrations to a named database, the record that is kept, and the staging gate in front of production |
| [Rollback](./rollback.md) | Rolling back the Worker; which migrations are reversible; the forward-fix procedure |
| [Monitoring](./monitoring.md) | What is measured, thresholds, where alerts go; the health and readiness endpoints |
| [Backup and restore](./backup-and-restore.md) | The restore drill, its timings on a production-sized synthetic dataset, and what it cannot show |
| [Managed execution](./managed-execution.md) | The control plane of managed execution: the gate, keys, the kill switch, the periodic job, what to watch. **Off everywhere; no executor is provisioned** |

## Commands

All from `apps/web`. None of them reads `.env.local` or `.dev.vars`, and none prints a credential.

```bash
npm run env:check -- staging                      # or production; exit 1 = refused
npm run db:migrate:env -- local --status          # DATABASE_URL names the database
npm run db:migrate:env -- staging                 # apply pending
npm run db:migrate:env -- staging --mark-verified "<what was run and what it printed>"
STAGING_DATABASE_URL=… npm run db:migrate:env -- production
npm run db:migrate:env -- production --rollback <name>
scripts/rehearse-migrations.sh postgres://postgres:…@127.0.0.1:<port>          # local rehearsal
scripts/restore-drill.sh --synthetic 100000 postgres://postgres:…@127.0.0.1:<port>/postgres
npm run cf:deploy:staging                         # env:check, build, wrangler deploy --env staging
npm run cf:deploy:production
```

## What is not done

- Nothing is provisioned: no staging Worker, database, bucket or queue; no production ones.
  `npm run env:check -- staging` and `-- production` both refuse today, correctly, with
  "not created".
- No alert is configured anywhere. [Monitoring](./monitoring.md) is a specification.
- The managed provider's own backups and point-in-time recovery have never been exercised.
- No deploy pipeline calls these scripts. `cf:deploy:staging` and `cf:deploy:production` exist and
  run the check first; CI does not use them, and plain `npm run cf:deploy` still deploys without it.
