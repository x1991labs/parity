---
internal: true
title: Managed execution — operating the control plane
description: Keys, the kill switch, the periodic job and what to watch for the managed-execution control plane. Internal; not published.
section: Reference
order: 96
---

# Managed execution: operating the control plane

Written on 28 November 2026, brought up to date on 29 November. **Managed execution is off
everywhere and no executor is provisioned.** This describes how the control-plane side
(`apps/web/src/server/managed/`) is operated once it is, so that the first deployment does not
have to work it out. Every procedure here was run locally against PostgreSQL 17 and the local
executor binary; the table at the end says what that does and does not show. **Nothing here has
been run against a real host, real DNS or a Worker.**

Read with [`MANAGED_EXECUTION.md`](../../MANAGED_EXECUTION.md) (the specification; §12 is the gate
table) and [`infra/executor/ARCHITECTURE.md`](../../infra/executor/ARCHITECTURE.md) (the executor).

## The gate

`PARITY_MANAGED_EXECUTION=1` opens it; anything else leaves it shut. While it is shut:

- all eleven managed route files (fourteen handlers) answer `503 managed_execution_disabled`,
  before authentication and before the database is read, to everyone alike
  (`tests/managed-dispatch.test.ts`, "managed execution stays off": every route and method, with a
  fully authorised caller, the executor's probe-results route included);
- the usage ledger accepts no reservation;
- the periodic job still closes leases, queued runs and verification probes that ran out (it hands
  nothing out and sends nothing), and does **not** re-check verifications (that asks a DNS
  resolver and stores probes for the executor).

Do not open it in any deployment before every gate of `MANAGED_EXECUTION.md` §12 has a recorded
result. Opening it is the owner's decision.

## Destination verification: what this application does and does not send

**This application sends no request to a host a customer named.** That is a rule of the owner's
(28 November 2026) and a test (`tests/managed-boundary.test.ts`), not a setting: there is nothing
to configure and nothing to turn on.

| Method | Who asks whom | What an operator sees |
|---|---|---|
| DNS record | This application asks the DNS-over-HTTPS resolver in `PARITY_MANAGED_DOH_URL` (Cloudflare's by default) for the TXT record and the host's addresses. The resolver is the only place the request goes | `POST …/destinations/:id/check` answers `200` with what was found |
| Well-known HTTP token | **The executor**, as a signed probe it collects with its poll. This application stores the probe, signs it at hand-out and accepts only a signed result | The check answers `202` and `check.outcome: "pending"`; the destination shows `pending_check` until the result arrives, then `last_check`. Audit: `managed.destination.probe_requested`, `probe_dispatched`, then `verified` / `rechecked` / `check_failed` / `revoked` |

**The well-known method works when an executor that carries out probes is connected.** The
executor (`crates/parity-executor`) implements the probe since 29 November 2026
(`infra/executor/ARCHITECTURE.md` §9) and says so in every poll (`capabilities: ["probe"]`).
`GET /api/internal/managed/dispatch` shows what the executor last said it can do. While that list
does not hold `probe` (no executor has polled, or an older build is running), a check by that
method answers `503 verification_probe_unavailable` and stores nothing. Do not look for a switch:
the capability is the executor's own statement, in a poll signed with its key, and it is forgotten
when the executor has not polled for `PARITY_MANAGED_POLL_MAX_HOLD_S` + 60 seconds. On the
executor, at most `PARITY_EXECUTOR_MAX_PROBES` (4) probes run at once; they take no run slot.

What a host's operator sees of a probe: one `GET /.well-known/parity-challenge/<32 hex digits>`
over HTTPS, with `User-Agent: parity-verification/1 (+https://parity.x1991labs.com; destination
ownership check)` and `x-parity-run: probe:<probe id>`, no credential and no cookie. It is never
retried and never follows a redirect.

**A verification costs the customer nothing**, whatever its outcome: a probe reserves nothing and
writes nothing to the usage ledger (owner, 29 November 2026: "Do not charge customers for
destination ownership verification, queue time or infrastructure failures attributable to x1991
Labs."). A workspace with a spending limit of zero can still verify a destination.

**Plain http** is not a destination. `http://…` is refused with `plaintext_unsupported` when a
challenge is asked for and when a run is admitted; the database refuses such a row.

**Shared-platform host names** (`*.vercel.app`, `*.herokuapp.com`, tunnels, and
`PARITY_MANAGED_SHARED_PLATFORM_SUFFIXES`): verified for their exact origin only, for
`PARITY_MANAGED_SHARED_VERIFICATION_HOURS` (8 by default; decided by the owner on 29 November
2026: "Approve eight-hour authorization for exact-origin HTTPS token verification on
shared-platform hostnames.") after the last successful check, and never renewed by the periodic
job. A customer who says "it worked this morning" about a preview deployment has most likely met
this: they ask for the check again. After 7 days the token itself runs out and they need a new
challenge.

**Expiry is enforced three times**: when a run is admitted (`403 destination_expired`), when its
job is handed out (the run ends there, unbilled), and by the executor, which refuses a job past
the moment and **ends a run at the moment** if it arrives during one. That last case shows on the
run as `status: limit_exceeded`, `limit: verification_expired`, `failure_class: customer`, with
the time used billed; the customer verifies the host again and starts a new run. It is not an
incident.

**The DNS lookup** goes to the resolver in `PARITY_MANAGED_DOH_URL` and nowhere else. The setting
must be an `https` URL with no credentials, no query and no fragment; with anything else nothing
is asked and nothing verifies by DNS, which looks like every DNS check answering "could not be
checked". The name asked about is validated before anything is sent (a lower-case ASCII host
name; an internationalised name only in its `xn--` form), and nothing an answer names is ever
connected to.

**Probes in flight.** One per destination; `PARITY_MANAGED_PROBE_QUEUE_TTL_S` (120) to be
collected, `PARITY_MANAGED_PROBE_TTL_S` (60) valid once handed out. A probe nobody collected or
answered is closed by the periodic job as "could not be checked", which neither verifies nor
revokes. The kill switch below stops probes being handed out, as it stops jobs.

## Runs: the credential preflight, and what a run record says about credentials

The engine's credential preflight cannot be switched off in a managed run (owner,
29 November 2026: "Credential preflight is mandatory for managed comparisons."). It is part of the
run process, so its time is runner time and its requests count against the run's limits. There is
nothing to configure.

**That the setting is always on does not mean every run is checked.** The check is made with the
plan's own reads, and only with a scenario that is a plain read: a `GET` that is expected to
succeed, does not say which status it expects, and has no setup steps and no identifier to be
found first. A plan in which no scenario is one (every `GET` carries `expect: {status: …}`, or
the reads are `HEAD`s, or every scenario has setup) gives the check nothing to ask. Such a run is
**not stopped** when an environment rejects its credentials: every scenario is sent, and the whole
run is billed. Its record says so (`not_checked`, below), after the run and not before it:
admission does not load scenarios and cannot tell. Whether such a plan should be refused instead
is a decision for the owner (`MANAGED_EXECUTION.md` §14, row 30).

| What a customer or an operator sees | What it means | What to do |
|---|---|---|
| `400 preflight_required` when a run is submitted | The plan's `execution.preflight` is `false`, or is there with a value that is not a boolean (`no`, `off`, a quoted word, a number). Nothing was reserved or stored | Remove the line from the plan. A member called `preflight` anywhere else in the plan (a query parameter, a header, a body) is not what is meant and is not refused |
| A run `refused` with `refusal: preflight_disabled` | The executor read `execution.preflight: false` in a plan that admission read differently (the engine's YAML parser is the authority). Nothing was sent; nothing is billed | The same |
| A run `completed` with `failure_class: customer` and a reason beginning "Credentials rejected by the baseline environment before any scenario ran." (or the candidate, or both) | The engine's check found that an environment refuses the credentials it was given. No scenario ran. The run is billed for the seconds the check took; the rest of its reservation was released at once | The customer corrects the credential and starts a new run. The reason carries the engine's own diagnostic |
| `credential_check` on a run: `accepted`, `rejected` or `not_established` for each environment, with the engine's account | What the check established, as the engine's report states it. **`not_established` is not a success**: the check reached only operations that answer anyone, so nothing shows that the credentials work. Such a run is not stopped and is billed like any run | Nothing, unless the customer expected their credentials to be exercised: then the plan needs a read that requires them |
| `credential_check` says `not_checked` for both environments, with a message beginning "The credential check asked nothing" | The plan had no read the check can use (above), so the scenarios ran with credentials nobody had checked. The executor's run process says so in its result (`credential_check: "nothing_to_ask"`); the message is this application's and says what the plan would need. **Not a success.** The run is billed like any run. If the stored report shows every scenario refused with 401 or 403 on one side, the credentials were wrong and the customer paid for the whole run to find out | The customer adds one plain read of an operation that requires the credentials (no `expect`, no setup), or accepts that the check is not made for this plan |
| `credential_check` is `null` on a finished run | Nothing was stated by the engine's report or by the executor. Either the run did not execute; or the engine in the executor reports only rejections (the engine this branch is built with) and the plan had a read of the shape the check uses. With such an engine a check that found nothing wrong, and a check the engine could not make after all (it drops a read whose request it cannot build), look the same. **Not a success either** | Nothing |

The number of requests the check makes, their order, whether one goes without credentials and the
wording of the engine's message are the engine's and have changed; nothing above depends on them.
One thing does depend on the engine: which scenarios the check can use. The executor restates that
rule (`crates/parity-executor/src/child.rs::credential_check_can_ask`) to be able to say
`nothing_to_ask`, in the one direction that is certain, and a test with the real binary fails if
the engine's rule and the restatement part (`executor::a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so`).
Where the engine's own report states an outcome, that statement is used and the executor's word is
not consulted.

**Reading a plan at admission.** The plan's configuration (at most 256 KiB) is parsed as YAML on
the request's own thread to read `execution.preflight`. The parser is a general one, and four
ways of making it spend between three and forty-five seconds of processor time on a plan inside
the size limit were found on 29 November 2026 (`MANAGED_EXECUTION.md` §16.2). Each is closed, by
giving the parser the plan piece by piece and stopping at a bound:

| Admission stops reading a plan | And then |
|---|---|
| nested deeper than the engine reads any plan (128 collections inside one another) | The plan is `unreadable` to this side: it is **not refused here**. It is admitted like any plan this side cannot read, and the executor refuses it before anything is sent, unbilled (`plan`: "recursion limit exceeded") |
| with more than 1,000 lines in a row that are blank or hold only a comment | The same: admitted. The executor reads it with the engine's parser and runs it, or refuses it for the setting (`preflight_disabled`) if it switches the check off |
| at the first thing the parser calls an error, and at a second document | The same: admitted, and refused by the executor as an invalid plan |

What that leaves is **measured, not proven**: the parser is not ours, and another way may exist.
On the development machine, at the size limit: an ordinary plan of 5,000 requests is read in 0.2
seconds of processor time; the known ways at their bounds in 0.2 to 0.6; the slowest shapes
found take 1.0 to 1.3 seconds, and are plans the parser answers with an error for nearly every
character. A random search for shapes that grow faster than their size (generated plans, each
read at two sizes a factor of four apart: 10,000 against a copy of the reader while it was being
written, at 24 and 96 KB, and 5,000 against the reader as committed, at 64 and 256 KiB) found none
with the bounds in place; the slowest of those 5,000 took 1.3 seconds at 256 KiB. Against the reader as it was before, the same search found the nesting
shape once in 1,500 plans and neither of the other two, so it is a weak instrument and says
little about what it did not find.
If a request for a new run ever takes seconds of processor time, look at the plan it carried:
that is a fifth way, and the reading bounds in `runs.ts::readPlan` are where it is closed. The
stop that does not depend on the parser is the Worker's own limit on a request's processor time
(`limits.cpu_ms` in `apps/web/wrangler.jsonc`, 15 seconds), which has never been exercised.
The plan is read after the project, the kill switch and both destinations have been checked, so
only a workspace that could run the plan pays for it. **Not measured on a Worker.**

**Reading a plan in the executor.** The run process reads the plan with the engine's own parser
and gives that ten seconds (`child.rs::PLAN_READ_LIMIT`). The engine's parser also has shapes it
is slow on: flow sequences nested 110,000 deep, inside the 256 KiB a configuration may be, took
it 101 seconds in an unoptimised build before it refused them.

| What a customer or an operator sees | What it means | What to do |
|---|---|---|
| A run `refused` with `refusal: plan` and a reason beginning "reading the plan took more than 10 seconds" | The run process gave up reading the plan. Nothing was sent; nothing is billed. An ordinary plan at the size limit is read in a fraction of a second, so this is a plan built to be slow, or an executor starved of processor time | Look at the plan; if it is an ordinary one, look at the host |
| **Not tried, and not bounded:** a plan whose YAML aliases expand to more than the host's memory. From the code, a run process that is ended from outside is reported as `failed`, ours, "the run process ended without a result" | The engine's parser expands every alias in full: a list of 1,500 members aliased 1,500 times is a valid plan of 7.7 KB and 2.25 million values (read in 5.9 seconds in an unoptimised build; nothing larger was tried). The time limit does not limit memory, and a plan well inside the size limit can ask for more than the host has before the ten seconds are up. The unit file's `MemoryMax` is for the whole service, not for one run | A decision for the owner before the gate opens (`MANAGED_EXECUTION.md` §14, row 32). Until then: the per-run memory ceiling of the deployment plan |
| `report_status: rejected` on a finished run, with a `report_detail` beginning "disclosure:" | The executor returned a report that says it carries more of what the APIs returned than the run asked for, or does not say how far it was reduced. This application did not store it. The executor reduces every report to the level in the signed job, so **this should never be seen**: it means the executor and this application disagree about a job | Stop hand-out (the kill switch) and find out which executor answered. The run was billed like any run (`MANAGED_EXECUTION.md` §14, row 33) |

## Reports: how much of the responses is stored

A managed run's report carries **the differences, with the differing values, and not the bodies
they were found in**, unless the run asked otherwise (`share` in the request: `differences`,
`outline` for no returned value at all, or `full`). The level is in the signed job and the
executor reduces the report before it leaves the run process, so what was not asked for never
reaches this application. `parity.managed_runs.share` says what each run asked for; the stored
run says which copy it holds (`coverage.shared`). A customer who expected to see whole responses
in a managed run's report asked for the default: they start the run again with `share: "full"`.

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
3. closes verification probes nobody collected or answered (they prove nothing);
4. while the gate is open, re-checks up to 20 verifications of **custom domains** whose last check
   is older than `PARITY_MANAGED_RECHECK_DAYS` (7). DNS method: looked up and settled at once
   (extended, revoked, or left when it could not be asked about). HTTP method: a probe is stored
   for the executor, and only while one that carries out probes is connected. **A shared-platform
   host name is never re-checked or extended by this job**;
5. then the ledger's own sweep, which now only finds reservations nothing else accounted for.

It sends no request to any customer's host. Its answer has a `managed` object with seven counts
(`leases_expired`, `queue_expired`, `nonces_purged`, `destinations_rechecked`,
`destinations_revoked`, `probes_queued`, `probes_expired`).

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
| Verifications revoked by the re-check | Audit action `managed.destination.revoked` with `cause: recheck_failed` | A burst across workspaces means the resolver or the executor, not the customers | Ticket |
| Executor cannot carry out probes | `capabilities` in `GET /api/internal/managed/dispatch` lacks `probe`; `503 verification_probe_unavailable` on check routes | Any, while the gate is open | Ticket |
| Runs ended by an authorisation that expired | `limit_kind = 'verification_expired'` on `parity.managed_runs` | Not an incident on its own (a shared-platform authorisation lasts 8 hours). A burst, or one on a custom domain, means verifications are not being renewed | Ticket |
| Runs refused by the executor for the preflight setting | `refusal = 'preflight_disabled'` on `parity.managed_runs` | Any sustained number: admission should have refused them first, so its reading of plans and the engine's differ more than expected | Ticket |
| Runs whose credential check asked nothing | `credential_check->>'baseline' = 'not_checked'` on `parity.managed_runs` | Not an incident: the plan had no read the check can use. A large share of runs, or such runs whose reports are all 401s, means customers are paying for whole runs with credentials the check would have caught: evidence for the decision in `MANAGED_EXECUTION.md` §14, row 30 | Ticket |
| Probes not answered | `managed.probes_expired` in the cron answer | Any sustained number | Ticket |
| A probe result that contradicts itself or reports a non-public address | Audit action `managed.destination.probe_anomaly` | Any: a correct executor never sends one. Treat as a possible fault in the executor's egress guard | **Page** |
| Probe results ignored | Audit action `managed.destination.probe_result_ignored` | Any | Ticket |
| Ledger and runs disagree | `verifyOpenReservations()`; open reservations with no queued or dispatched run | Any | Page |

## What was run locally, and what was not

| Claim | How it was checked | Not checked |
|---|---|---|
| The gate shuts every managed route | `tests/managed-dispatch.test.ts` | On a deployed Worker |
| Kill switch stops hand-out with the next poll | Same file, three tests | Against a deployed executor; the one-minute bound of gate G5 on real infrastructure |
| The periodic job closes expired leases with the gate shut, before the ledger's sweep | Same file | A real cron trigger |
| Keys in the form `keygen` writes are accepted | `tests/managed-e2e.test.ts` writes them in that form for the real binary | `keygen` output itself was not fed in; rotation was not rehearsed |
| A poll is held, not answered at once | `tests/managed-dispatch.test.ts` ("a poll with nothing to do is held") and the real executor in the end-to-end test | **Whether a Worker may hold a request for 25 s on the current plan, and what that costs.** Not verified; `PARITY_MANAGED_POLL_MAX_HOLD_S` shortens it |
| DNS over HTTPS | The answer parser, with a stand-in `fetch`; and `tests/managed-dns.test.ts` (10 tests): the name asked about is validated before anything is sent, the resolver is the operator's setting only, nothing an answer names is connected to | **No real DNS query was made**, to any resolver |
| This application sends nothing to a customer's host | `tests/managed-boundary.test.ts`: the list of outbound call sites, and `fetch` and socket connections recorded while every managed route, a whole run and the periodic job are exercised | On a deployed Worker; a dependency that opens a connection of its own |
| The verification probe: stored, signed, handed out, its result verified and applied once | `tests/managed-probes.test.ts`, against a stand-in executor written in TypeScript; `tests/managed-wire.test.ts`, the bytes against vectors the crate generated | — |
| The real executor carries out probes: a destination is verified by the token it fetched, and a wrong token, a redirect, a private address and IPv6 loopback verify nothing | `tests/managed-e2e.test.ts`, "verification probes carried out by the real executor" (4 tests), with the real binary, a `test-hooks` build, against TLS servers on loopback | **A real host, real DNS, a certificate from a public authority, a production build, a deployed executor.** No probe has ever requested anything from a real host |
| With no executor that carries out probes connected, the HTTP method answers 503 and stores nothing | `tests/managed-boundary.test.ts`, `tests/managed-probes.test.ts` | — |
| A probe is never billed | `tests/managed-probes.test.ts`, "destination ownership verification is never charged for" (4 tests) | — |
| Shared-platform names: exact origin, 8 hours, never renewed automatically; expiry at admission, at hand-out and during a run | `tests/managed-probes.test.ts`, "a host name on a shared platform"; `tests/managed-dispatch.test.ts`; with the real binary, `tests/managed-e2e.test.ts`, "an eight-hour authorisation that runs out during a run…" | The Public Suffix List is the snapshot bundled with `tldts`, never refreshed. Two real clocks |
| The credential preflight cannot be switched off; rejected credentials are billed for the time used; unestablished credentials are never recorded as accepted; a run whose check asked nothing is recorded as `not_checked`; no per-request fee | `tests/managed-dispatch.test.ts`, "billing rules…" (18 tests); with the real binary, `tests/managed-e2e.test.ts`, "billing rules with the real executor" (5 tests) | What the engine's check concludes for a real API. The engine on the main line has a newer check than this branch's; the tests were run against it in throwaway merges (29 November 2026, the last with `main` at `293c40e`: 158 executor tests and 16 end-to-end tests passed) and do not depend on its request count, order or wording |
| The shapes of plan known to cost the parser many seconds inside the size limit are each read, or given up, in under five at admission | `tests/managed-dispatch.test.ts`: "reading a plan, keys…" (eleven shapes; the first took 44 s of processor time in the same test before the duplicate-key check was switched off); "reading a plan, nesting, blank lines and tags…" (every way to nest crossed with every way to leave a line without content, 98 shapes; the review's own plan; the blank-line and tag shapes; the worst cases inside the bounds; two of them through admission. The first of them took 40 s in the same test before reading was bounded); "reading a plan stops at its bounds…" | **That no other shape exists.** Measured, not proven. **On a Worker**: the parser is in the Worker bundle (`npm run cf:build` on 29 November 2026: exit 0, and its code is in the server function) and has never run on one |
| What admission reads is what the engine reads: no plan is refused here that the executor would run with the check on | A comparison made by hand on 29 November 2026: 152 plans (the spellings of the tests, `%YAML` directives, tags, nesting around the limit, 1,000 and 1,001 blank lines) given to `planPreflight` and to the crate's own `child::prepare`. This side refused none that `prepare` accepted with the check on; `prepare` accepted none with the check off. In the crate: `lib child::a_plan_nested_deeper_than_the_engine_reads_is_an_invalid_plan`, `lib child::a_yaml_directive_changes_nothing_about_what_a_boolean_is` | The comparison is not a test: the two sides are in different languages. A later engine |
| The run process gives up reading a plan after ten seconds | `executor::a_plan_that_cannot_be_read_promptly_is_refused_promptly_and_sends_nothing`, with the real binary (11 s; 101 s and "recursion limit exceeded" with the limit taken out); `lib child::a_plan_that_takes_too_long_to_read_is_refused_when_the_time_is_up`, `lib child::an_ordinary_plan_as_large_as_a_plan_may_be_is_read_well_within_the_limit` | **Memory.** Nothing limits what a plan's aliases expand to. An optimised build (the limit is wall-clock time, and the tests ran in an unoptimised one); a loaded host |
| A report that carries more than the run asked for is not stored | `tests/managed-dispatch.test.ts`, "what is stored is decided here…": twelve combinations refused, nine stored | With the real binary, which never returns such a report |
| A scenario's own requests carry its environment's credential; no request carries another environment's or another tenant's | In the crate, `support/world.rs::assert_only_own_credentials` (used by `executor::two_tenants_running_at_once_share_nothing`, `executor::credentials_reach_only_their_own_host_and_appear_nowhere_else`, `polling::jobs_arrive…`), with two tests that the assertion notices a scenario sent without its credential; with the real binary, `expectOwnCredentialsOnly` in `tests/managed-e2e.test.ts`, with the same test of the assertion | Against a real API |
| A production build of the executor ignores the test hooks, plain http included | `cargo test -p parity-executor --test executor -- --ignored a_production_build` with `PARITY_EXECUTOR_PROD_BIN` (run 29 November 2026: 1 passed) | On Linux; on the deployment's own binary |
| A report carries what the job asked for: differences by default, outline or full when asked | `tests/managed-dispatch.test.ts`, "how much of the responses a managed report carries"; in the crate, `executor::the_report_carries_what_the_job_asked_for_and_no_more_of_what_the_apis_returned`; with the real binary, `tests/managed-e2e.test.ts` (default and `outline`) | Reports of real APIs; `full` with the real binary |
| The three managed migrations apply and reverse | `tests/operations.test.ts`, on PGlite; the suite itself on PostgreSQL 17 | Applied to no remote database |
