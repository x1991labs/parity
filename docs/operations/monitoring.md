---
internal: true
title: Monitoring and alerting
description: What is measured on the hosted workspace, the thresholds, where alerts go, and the health and readiness endpoints.
section: Reference
order: 99
---

# Monitoring and alerting

**This is a specification. No monitor and no alert is configured anywhere.** It says what to
measure, the threshold that should wake someone, and where the alert goes, so that setting it up
on the providers is a matter of following the table. The endpoints in the first section exist
and are tested.

## Endpoints

| | `GET /api/health` | `GET /api/health/ready` |
|---|---|---|
| Question | Is the process up and can it reach the database? | May this instance take traffic? |
| Checks | `SELECT 1` | **database** reachable · **schema**: every migration this build needs is recorded (a database *ahead* of the build is fine, which is what a Worker rollback produces) · **configuration**: a production build has the settings it cannot run without · **environment**: the configuration does not point at another environment ([Environments](./environments.md)) |
| Answer | `200 {"ok":true,"auth_mode":"…"}`; `500` when the database is unreachable | `200` when all four pass, otherwise `503`; body `{"ready":bool,"checks":{"database","schema","configuration","environment"}}`, each `ok` or `failed` |
| Authentication | None | None |
| Discloses | The identity mode (also public through `/api/auth/me`) | Which of the four checks failed. Nothing else: no variable names, hostnames, versions, migration names or providers. The detail is written to the Worker log, naming settings but never their values |

Both are excluded from the Clerk proxy and are never cached. On the pre-launch `site` Worker
every `/api/*` path answers 503 `not_available` by design, so neither endpoint means anything there.

`tests/operations.test.ts` ("readiness", 7 tests) pins the response shape, the 503 cases (schema
behind, configuration pointing at another environment), the "ahead is fine" case, and that the
body never contains a credential, a variable name or a hostname.

## Where alerts go

One destination for now: **e-mail to the owner**, through each provider's own notification
channel, plus an uptime monitor that is not on Cloudflare (so that it still works when
Cloudflare is the problem). There is no on-call rotation and no paging service; with one person
that would be theatre. Two levels:

- **Page** — look now. E-mail and a phone notification from the uptime monitor.
- **Ticket** — look the same working day. E-mail only.

Choosing the uptime monitor and creating the notification destinations needs the owner (accounts,
possibly cost). Until then nothing below fires.

## What to measure

Managed execution has its own signals (executor liveness and clock skew, expired leases, refused
executor requests); they are in [Managed execution](./managed-execution.md) and apply only once its
gate is open, which it is not.

### Availability

| Signal | Source | Threshold | Level |
|---|---|---|---|
| `GET /api/health/ready` on production | External uptime monitor, every minute, from two regions | Not 200 for 2 consecutive checks | Page |
| `GET /` (public site) | Same monitor | Not 200 for 2 consecutive checks | Page |
| `GET /api/health/ready` on staging | Same monitor, every 5 minutes | Not 200 for 15 minutes | Ticket |
| TLS certificate expiry | Same monitor | Under 14 days | Ticket |

### The Worker

Cloudflare Workers observability is enabled in `wrangler.jsonc` (`observability.enabled`).

| Signal | Source | Threshold | Level |
|---|---|---|---|
| 5xx responses | Workers metrics, by status | Above 2 % of requests over 5 minutes, with at least 20 requests | Page |
| Exceptions and exceeded CPU or memory limits | Workers metrics, by outcome | Any `exceededCpu` or `exceededMemory`; more than 5 exceptions in 5 minutes | Ticket; Page if sustained 15 minutes |
| CPU time per request | Workers metrics | p99 above 5,000 ms (the limit is 15,000 ms) | Ticket |
| Ingest duration | `Server-Timing` on `/api/v1/ingest` when `PARITY_INGEST_TIMING=1`; otherwise wall time by route | p95 above 10 s | Ticket |
| `[parity] unhandled error` log lines | Workers logs | More than 5 in 5 minutes | Ticket |
| `[parity] not ready` log lines | Workers logs | Any | Page (the uptime monitor will say the same) |
| Cron trigger | Workers cron events | No successful run for 20 minutes (it runs every 5) | Ticket |

### Queue and email

| Signal | Source | Threshold | Level |
|---|---|---|---|
| Queue backlog | Cloudflare Queues metrics | Oldest message older than 15 minutes | Ticket |
| Dead-letter queue | Cloudflare Queues metrics | **Any message.** The DLQ has no consumer (`CLOUDFLARE.md`) | Ticket |
| Outbox rows stuck | `select count(*) from x1991.email_outbox where status in ('queued','sending') and next_attempt_at < now_ms - 30 min` | Above 0 | Ticket |
| Outbox failures | `status = 'failed'` created in the last day | Above 5 | Ticket |
| Bounces and complaints | Resend dashboard and the `bounced` / `complained` outbox statuses | Any complaint; bounce rate above 5 % | Ticket |
| Deployment email cap reached | Audit action `safeguard.triggered`, quota `global_emails_per_day` | Any | Ticket |

### Database

| Signal | Source | Threshold | Level |
|---|---|---|---|
| Connections | Supabase database metrics | Above 80 % of the limit for 5 minutes | Page |
| Disk | Supabase database metrics | Above 75 % | Ticket; Page at 90 % |
| CPU | Supabase database metrics | Above 80 % for 15 minutes | Ticket |
| Slow statements | Supabase query performance | Any statement averaging above 1 s | Ticket |
| Backups | Supabase backups page | No successful backup in 26 hours | Page |
| Schema | `GET /api/health/ready` | `schema: failed` | Page (covered above) |
| Hyperdrive | Cloudflare Hyperdrive metrics | Connection errors above 1 % over 5 minutes | Page |

### Storage (R2)

| Signal | Source | Threshold | Level |
|---|---|---|---|
| Bucket size | R2 metrics, against `sum(artifact_bytes)` in `parity.org_usage` | The two differ by more than 10 % (orphaned or missing artifacts) | Ticket |
| Purge queue | `select count(*), min(created_at) from parity.blob_purge_queue` | Oldest entry older than 1 hour | Ticket |
| Class A / B operations | R2 metrics | Above the monthly budget's pace | Ticket |

### Abuse and spend

| Signal | Source | Threshold | Level |
|---|---|---|---|
| Deployment ingest cap reached | Audit action `safeguard.triggered`, quota `global_ingest_per_day` | Any | Page: either real growth or abuse |
| Organisation quota refusals | Audit action `quota.exceeded` | More than 10 organisations in a day | Ticket |
| Rate-limit refusals (429) | Workers metrics by status | Above 5 % of ingest requests over 15 minutes | Ticket |
| Invalid token attempts (401 on ingest) | Workers metrics | Above 100 in 5 minutes | Ticket |
| Cloudflare and Supabase spend | Provider billing notifications | 50 % and 80 % of the monthly budget ($30) | Ticket |

### Usage accounting (matters once managed execution exists)

Nothing can write to the ledger while `PARITY_MANAGED_EXECUTION` is shut. These are specified
now so they exist before the first charge does.

| Signal | Source | Threshold | Level |
|---|---|---|---|
| Open reservations disagree with the ledger | `verifyOpenReservations()` in `usage-ledger.ts` (returns the reservations that disagree) | Any row | Page |
| Reservations released by the sweep | `usage.reservations_released` in the cron result | Above 0: a run was lost | Ticket |
| Runs waived as our failure | `settlement` entries with `metadata.waived = 'platform_failure'` | Above 2 % of settlements in a day | Ticket |
| Runs capped at their reservation | `settlement` entries with `metadata.unbilled_units` | Any: the executor did not stop a run at its deadline | Ticket |
| Corrections | `adjustment` and `credit_void` entries | Any (each is a human decision; review weekly) | Ticket |
| Refusals for a spending limit | Not recorded. `reserveUsage` returns the refusal to its caller and writes nothing | — | Gap: see below |

## Gaps

- **Nothing is configured.** Every row above is to be created on Cloudflare, Supabase, Resend
  and an uptime monitor, by someone with access.
- No structured logs: log lines are prefixed `[parity]` text. Counting them needs Workers Logs
  queries or Logpush, neither of which is set up.
- Spending-limit refusals and reservation counts are not recorded as metrics or audit entries.
- The SQL-based signals (outbox, purge queue, ledger checks) have no runner. The natural place is
  the cron tick returning them in its result; only `usage.reservations_released` is there today.
- The dead-letter queue still has no consumer.
- No status page.

## Verified locally / only on the providers

| Claim | Status |
|---|---|
| Both endpoints exist, need no session, and answer as specified | Run locally (`tests/operations.test.ts`, `tests/platform.test.ts`) |
| Readiness discloses no configuration | Run locally |
| Readiness on Workers, behind Hyperdrive | Not run. The route uses the same request scope as every other route; it was not exercised in the Workers preview in this work |
| Every threshold in the tables | **Not verified against real traffic.** They are starting points chosen from the limits in the code (15 s CPU, 5-minute cron, 60 requests a minute per token) and must be tuned once there is a week of data |
| Any alert reaches anyone | Not configured |
