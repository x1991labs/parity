---
internal: true
title: Managed execution — operating the control plane
description: Keys, the kill switch, the periodic job and what to watch for the managed-execution control plane. Internal; not published.
section: Reference
order: 96
---

# Managed execution: operating the control plane

Written on 28 November 2026. **Managed execution is off everywhere and no executor is
provisioned.** This describes how the control-plane side (`apps/web/src/server/managed/`) is
operated once it is, so that the first deployment does not have to work it out. Every procedure
here was run locally against PostgreSQL 17 and the local executor binary; the table at the end
says what that does and does not show.

Read with [`MANAGED_EXECUTION.md`](../../MANAGED_EXECUTION.md) (the specification; §12 is the gate
table) and [`infra/executor/ARCHITECTURE.md`](../../infra/executor/ARCHITECTURE.md) (the executor).

## The gate

`PARITY_MANAGED_EXECUTION=1` opens it; anything else leaves it shut. While it is shut:

- all ten managed route files answer `503 managed_execution_disabled`, before authentication and
  before the database is read, to everyone alike (`tests/managed-dispatch.test.ts`, "managed
  execution stays off": every route and method, with a fully authorised caller);
- the usage ledger accepts no reservation;
- the periodic job still closes leases and queued runs that ran out (it hands nothing out and
  sends nothing), and does **not** re-check verifications (that sends requests).

Do not open it in any deployment before every gate of `MANAGED_EXECUTION.md` §12 has a recorded
result. Opening it is the owner's decision.

## Keys

Three key pairs, none of them shared secrets. Generate them with the executor binary; nothing has
been generated for any deployment.

```bash
parity-executor keygen dispatch <directory>    # on the control-plane side
parity-executor keygen executor <directory>    # on the executor
```

| File | Goes to | As |
|---|---|---|
| `dispatch.key` (**secret**) | The Worker | Secret `PARITY_MANAGED_DISPATCH_SIGNING_KEY` (`wrangler secret put`, never `wrangler.jsonc`) |
| `dispatch.pub` | The executor | `PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS` |
| `signing.pub` | The Worker | `PARITY_MANAGED_EXECUTOR_SIGNING_PUBLIC_KEYS` |
| `sealing.pub` | The Worker | `PARITY_MANAGED_EXECUTOR_SEALING_PUBLIC_KEY` |
| `signing.key`, `sealing.key` (**secret**) | Stay on the executor | — |

Also set `PARITY_MANAGED_EXECUTOR_ID` to the executor's `PARITY_EXECUTOR_ID`, and the executor's
`PARITY_EXECUTOR_CONTROL_URL` to `https://<the application's host>/api` (the executor appends
`/v1/executor/poll` and signs that path, not the `/api` prefix).

The Worker holds one secret of this relationship, the dispatch key. It cannot open a sealed box.
Whoever holds the dispatch key can make the executor run a job against any destination they write
into it: it is the most sensitive secret this application has.

**Rotation.** Dispatch key: add the new public key to the executor's list (it accepts several),
restart it, switch the Worker's secret, then remove the old public key. Executor signing key: add
the new public key to `PARITY_MANAGED_EXECUTOR_SIGNING_PUBLIC_KEYS` (comma-separated), switch the
executor, remove the old one. Sealing key: there is one at a time; a run admitted before the switch
and collected after it is refused by the executor (`credentials`), recorded as a failure of ours
and not billed. Pause dispatch, let the queue drain, switch, resume. **None of these rotations has
been rehearsed.**

## The kill switch

Two switches; either stops hand-out. Neither needs the gate to be shut.

```bash
# The stored switch: takes effect with the executor's next poll, no deployment.
curl -sS -X POST https://<host>/api/internal/managed/dispatch \
  -H "Authorization: Bearer $CRON_SECRET" -H 'content-type: application/json' \
  -d '{"paused": true, "reason": "<why>"}'

# Also stop what is in flight: queued runs fail unbilled; running ones are sent a signed
# cancellation and are not billed, whatever the executor reports.
  -d '{"paused": true, "reason": "<why>", "stop_running": true}'

# State: the switch, and the executor's last poll (liveness, version, clock skew).
curl -sS https://<host>/api/internal/managed/dispatch -H "Authorization: Bearer $CRON_SECRET"

# Resume.
  -d '{"paused": false}'
```

`PARITY_MANAGED_DISPATCH_PAUSED=1` in the environment does the same without the database, at the
cost of a deployment.

While paused: no job is handed out, no run is admitted (`503 managed_execution_paused`),
cancellations are still delivered and results are still accepted, so runs in flight end and are
settled. Shutting the gate instead is harsher: the executor's requests are refused, it cancels its
runs itself after `PARITY_EXECUTOR_CONTROL_LOSS_S` (120 s) and cannot deliver their results; the
periodic job closes them at zero when their leases run out.

## The periodic job

`POST /api/internal/cron` (every five minutes) now also, in this order:

1. closes dispatched runs whose lease ran out (failed, attributable to us, settled at zero with
   the reason) and queued runs no executor collected within `PARITY_MANAGED_QUEUE_TTL_S`;
2. deletes executor request nonces older than the freshness window;
3. while the gate is open, re-checks up to 20 verifications whose last successful check is older
   than `PARITY_MANAGED_RECHECK_DAYS` (7): extends those that still hold, revokes those that
   answer definitely otherwise, leaves those it could not ask about;
4. then the ledger's own sweep, which now only finds reservations nothing else accounted for.

Its answer has a `managed` object with the five counts.

## What to watch

No alert is configured anywhere; this is the specification, in the form of
[Monitoring](./monitoring.md).

| Signal | Source | Threshold | Level |
|---|---|---|---|
| Executor not polling | `last_poll_at` in `GET /api/internal/managed/dispatch` | Older than 2 minutes while the gate is open | Page |
| Executor clock skew | `clock_skew_s`, same place | Beyond ±30 s (jobs are refused beyond ±60 s) | Ticket; Page beyond ±50 |
| Leases expiring | `managed.leases_expired` in the cron answer; audit action `managed.run.finished` with `failure_class: platform` | Any | Ticket |
| Runs not collected | `managed.queue_expired` in the cron answer | Any | Ticket |
| Executor requests refused | 401 on `/api/v1/executor/*` | Any (a correct executor never gets one) | Ticket |
| Results ignored | Audit action `managed.run.result_ignored` | Any | Ticket |
| Reports not stored | `report_status = 'rejected'` on `parity.managed_runs` | Any | Ticket |
| Verifications revoked by the re-check | Audit action `managed.destination.revoked` with `cause: recheck_failed` | A burst across workspaces means the resolver, not the customers | Ticket |
| Ledger and runs disagree | `verifyOpenReservations()`; open reservations with no queued or dispatched run | Any | Page |

## What was run locally, and what was not

| Claim | How it was checked | Not checked |
|---|---|---|
| The gate shuts every managed route | `tests/managed-dispatch.test.ts` | On a deployed Worker |
| Kill switch stops hand-out with the next poll | Same file, three tests | Against a deployed executor; the one-minute bound of gate G5 on real infrastructure |
| The periodic job closes expired leases with the gate shut, before the ledger's sweep | Same file | A real cron trigger |
| Keys in the form `keygen` writes are accepted | `tests/managed-e2e.test.ts` writes them in that form for the real binary | `keygen` output itself was not fed in; rotation was not rehearsed |
| A poll is held, not answered at once | `tests/managed-dispatch.test.ts` ("a poll with nothing to do is held") and the real executor in the end-to-end test | **Whether a Worker may hold a request for 25 s on the current plan, and what that costs.** Not verified; `PARITY_MANAGED_POLL_MAX_HOLD_S` shortens it |
| DNS over HTTPS | The answer parser, with a stand-in `fetch` | **No real DNS query was made**, to any resolver |
| The HTTP probe | The probe's options and body cap, with a stand-in `fetch` | **No real request was made to any host** |
| The migration applies and reverses | `tests/operations.test.ts`, on PostgreSQL 17 | Applied to no remote database |
