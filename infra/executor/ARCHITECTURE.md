# Managed-execution executor: architecture and evidence

Status, 29 November 2026: **implemented and tested locally. Nothing is provisioned, deployed or
reachable.** The code is `crates/parity-executor`. The control-plane side of the protocol below is
implemented too, locally and gated off, in `apps/web/src/server/managed/` (§8); the two were run
against each other on one machine (`apps/web/tests/managed-e2e.test.ts`). Everything below that says "proven" names a
test that was executed on a developer machine (macOS, loopback only). Everything that needs a real
host, a real network or the control plane is listed as **not verified** and stays that way until
it has a recorded result.

**The verification probe is implemented** (§9): the request that proves control of an origin by
the well-known HTTP token is made by this crate, through the same egress guard as every request of
a run. It was specified here as a deferred change on 28 November and built on 29 November, after
the owner's decision of that day ("Approve implementing the executor-side verification probe
now."). The same day's decisions on expiry, the credential preflight and plain http are in §10.
**No probe has been sent to a real host, over real DNS, or from a deployed executor**: every probe
so far went to a TLS server on loopback, from a test build.

Read with [`MANAGED_EXECUTION.md`](../../MANAGED_EXECUTION.md) (the specification) and
[`DEPLOYMENT_PLAN.md`](./DEPLOYMENT_PLAN.md) (the Google Cloud configuration awaiting approval).

## 1. Shape

```
Cloudflare control plane (apps/web: built locally, gated off, not deployed; see §8)
        ▲  HTTPS, opened by the executor: poll for work, post progress, post results
        │  every request signed by the executor; every job and cancellation signed by the control plane
        │
parity-executor serve            one long-lived process, no listening socket
   │  verifies the envelope, opens the sealed credentials, creates a run directory
   ▼
parity-executor run-job          one process per run: empty environment, own directory
   │  the native engine, unchanged, with one transport: the egress guard
   ▼
baseline / candidate             only the two origins the signed job verifies, only at addresses
                                 validated in the same lookup that the connection uses

parity-executor run-probe        one process per verification probe: empty environment, no key,
   │  one GET through the same egress guard, authorised for one origin until the probe expires
   ▼
the origin being verified        only `https://<host>[:port]/.well-known/parity-challenge/<id>`
```

| Module | What it is |
|---|---|
| `netpolicy.rs` | Which addresses may be connected to. IPv4 outside every special-purpose block; IPv6 inside `2000::/3` and outside the special blocks carved from it; plus the operator's own blocks |
| `destination.rs` | Which URLs may be requested: scheme, no credentials, no address literal in any spelling, name deny-list, exact scheme + host + port on the signed list, unexpired, the right environment |
| `resolve.rs` | The HTTP client's resolver. Resolves, validates every answer, returns only what it validated |
| `guard.rs` | `GuardedTransport`, the engine's only transport: the checks above, the budget, the peer-address check on every response, no redirect following, no proxy |
| `limits.rs` | Per-run limits and their accounting |
| `job.rs` | Envelopes, Ed25519 verification, replay protection, sealed credentials |
| `child.rs` | The run process: plan checks (the mandatory credential preflight among them), the engine, the end of an authorisation during a run, the result |
| `probe.rs` | The verification probe: one request through `GuardedTransport`, four facts back (§9) |
| `supervisor.rs` | One process per run and per probe, cancellation, deadlines, runner time, the result's tenant |
| `control.rs` | The outbound poll loop: jobs, cancellations and probes in; progress, results and probe results out |

## 2. Dispatch: outbound polling instead of an inbound service

The deployment plan put a Cloudflare Tunnel in front of an executor that listens. The owner asked
for an outbound-only design to be evaluated. It was, it is sound, and it is what is implemented.

| | Inbound through a tunnel (the plan) | Outbound polling (implemented) |
|---|---|---|
| Listening socket on the VM | Yes, on loopback, reached through `cloudflared` | **None.** Proven: `polling::jobs_arrive_and_results_leave_over_outbound_polls_with_no_listening_socket` asks the operating system which sockets the running service listens on |
| Extra trusted components | `cloudflared`, a tunnel credential, an Access application and service token, a DNS record | None |
| Authentication of the control plane | Access service token on the connection, plus the job signature | The job signature alone. A job is trusted because of its Ed25519 signature, never because of the connection it arrived on. Proven: `polling::a_forged_job_in_a_poll_response_is_rejected_and_reported` |
| Authentication of the executor | Tunnel identity | Every poll, progress report and result is signed with the executor's own Ed25519 key over method, path and body; the body carries a timestamp and a nonce. Proven with the stand-in: `polling::an_executor_with_the_wrong_key_is_given_nothing` |
| Dispatch latency | Immediate | Immediate while a poll is held open, which is the steady state. After an error, at most the back-off (250 ms doubling to 15 s) |
| Cancellation delivery | Immediate push | In the response to the poll that is already open: the executor keeps one poll in flight while runs are active. Measured locally at under 2.5 s from cancel to delivered result, most of it the run's own teardown (`polling::a_cancellation_is_delivered_by_the_poll_that_is_already_open`) |
| Control plane unreachable | Runs continue; nobody can stop them | Running jobs are cancelled after `PARITY_EXECUTOR_CONTROL_LOSS_S` (default 120 s) and reported as the executor's fault, not billable. Results wait and are retried for 15 minutes. Proven: `polling::losing_the_control_plane_cancels_the_run_and_the_result_is_delivered_when_it_returns` |
| Executor dies mid-run | Same | Same: the control plane gives each dispatched job a lease (job validity + `limits.max_duration_ms` + 30 s + a 300 s margin) and treats a job with no result by then as failed, ours and not billable. Built: `apps/web/tests/managed-dispatch.test.ts`, "a lease that runs out is ours" |
| Result delivered twice | Possible | Possible (a retry after a lost response). Results carry the job id and the job's nonce; the control plane stores the first and acknowledges the rest without changing anything. Built: same file, "a result delivered twice, or five times at once, is settled once" |
| Cost on the Cloudflare side | Tunnel is free | One request per poll: about 104,000 a month at a 25 s hold, 2.6 million at a 1 s short poll. Holding a request open needs a Durable Object (or similar) to wake it. The control plane holds the request by looking in Postgres once a second (no Durable Object). **Whether a Worker may hold a request for 25 s on the current plan was not verified**; a shorter hold is the fallback and changes nothing in the executor (`PARITY_EXECUTOR_POLL_WAIT_S`). The hold is not optional: see §8, point 1 |
| Does it protect outbound traffic? | No. A tunnel is an inbound path | No, and it does not claim to. Outbound security is §3 below, in code, plus the host firewall |

Consequence for the deployment plan: question 4 of its §8 (a tunnel, an Access application and a
DNS record on `x1991labs.com`) is no longer needed. **No DNS change is required by this design.**

### Wire format

Every signed message is an envelope: `{ key_id, payload, signature }`. `payload` is base64 of the
exact bytes that were signed; the signature is Ed25519 over a context string followed by those
bytes. Contexts: `parity-executor/job/v1`, `…/cancel/v1`, `…/result/v1`, `…/request/v1`,
`…/probe/v1`, `…/probe-result/v1`. A signed cancellation therefore cannot be presented as a job, a
probe is never a job, and nothing depends on JSON canonicalisation.

| Endpoint (executor → control plane, POST) | Body | Response |
|---|---|---|
| `/v1/executor/poll` | `executor_id, sent_at, nonce, free_slots, active[], wait_s, version, capabilities[]` (`["probe"]`) | `200 { jobs: [envelope], cancels: [envelope], probes: [envelope] }` or `204` |
| `/v1/executor/progress` | `executor_id, sent_at, nonce, job_id, tenant_id, completed, total` | `2xx` (best effort, at most two a second per job) |
| `/v1/executor/results` | A result envelope: `{kind: "result", …}` or `{kind: "rejection", …}` (a rejected probe is reported here too) | `2xx`, retried otherwise |
| `/v1/executor/probe-results` | A probe-result envelope (§9.1) | `2xx`, retried otherwise |

Headers on every request: `x-parity-executor`, `x-parity-key-id`, `x-parity-signature` (over
`"POST <path>\n" + body`).

A job (`job.rs::Job`): `version, job_id, tenant_id, executor_id, issued_at, expires_at, nonce,
destinations[], limits, allow_mutations, share, plan { config, files }, sealed_credentials`.
`share` is `full`, `differences` or `outline`: how much of what the two environments returned the
report in the result carries (§8, point 6). It is required; a job that does not say is malformed.

A result (`supervisor.rs::RunResult`): `kind: "result", version, job_id, tenant_id, executor_id,
nonce, status, detail?, limit?, refusal?, fault, billable, usage, limits?, refused_requests?,
credential_check?, report?`. The identifiers are copied from the verified job by the supervisor.
`credential_check` is present only as `"nothing_to_ask"` (§5): the engine ran, and no scenario of
the plan was a read its credential check could use. The vectors pin the spelling for the control
plane.

A job is accepted when: the signature verifies against a pinned key; version and executor match;
it expires within 15 minutes of being issued; it is not dated more than 60 s in the future; it has
not expired; it was issued **after this executor process started**; and neither its id nor its
nonce has been accepted before. The last two together are the replay protection: memory covers the
life of the process, and the start-time floor covers a restart. The control plane must therefore
sign a job when it hands it out, and sign it again if it hands it out again.

### Keys

| Key | Private half | Public half | Purpose |
|---|---|---|---|
| Dispatch, Ed25519 | Control plane | Executor, pinned (`PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS`, several allowed for rotation) | Jobs and cancellations |
| Sealing, X25519 | Executor | Control plane | Credentials, as a libsodium-compatible sealed box (`crypto_box_seal`) |
| Executor, Ed25519 | Executor | Control plane | Polls, progress, results |

`parity-executor keygen dispatch|executor <directory>` writes new pairs (private files mode 0600,
never overwriting). No key has been generated for production. Who generates and holds them is
question 5 of the deployment plan.

## 3. Destination security

**Authorised destinations.** A destination is `scheme + host + port + verified_until`, on the signed
job. Scope is exact: no sub-domains, no other port, no other scheme. A request must go to the
origin of the environment it belongs to, and that origin must be an unexpired entry of the list.
A job whose authorisation has already ended is refused before anything is sent
(`verification_expired`). Expiry is checked again on every request, and the run process watches
the clock as well: **at the moment the first authorisation ends, the run ends**, as a limit named
`verification_expired`, with a partial report and the time used (§5, §10). For a shared-platform
host name (`*.vercel.app`, `*.herokuapp.com`, …) `verified_until` is eight hours after the last
successful check, not days (specification §5.1); the executor enforces the moment it is given.

**Plain http is refused here too.** The control plane never signs an `http` destination (owner,
28 November 2026: "Plain HTTP destinations can remain unsupported in managed execution
initially."), and since 29 November the crate refuses the scheme whatever a signed job lists
(`destination.rs::parse_target`, refusal `scheme`: "plain http is not supported in managed
execution"). The one exception is a `test-hooks` build told so by `PARITY_EXECUTOR_TEST_PLAIN_HTTP`,
which the crate's own tests use for their loopback stubs; a production build has no such setting
and the production-build check (§6) shows it ignores the variable.

Deciding that a workspace controls a host is the control plane's job
(`apps/web/src/server/managed/verification.ts`), but **the request that proves it by the
well-known HTTP token is made here**, by a probe (§9), because only the executor connects to
the address it validated. The control plane makes no request to a customer's host.

### One boundary

Every kind of request that can reach a customer-controlled host, and where it is enforced
(the specification's §5.7 has the same table with the web application's side in full):

| Kind of request | Sent by | Enforced by | Status |
|---|---|---|---|
| Comparison requests of a run (both sides, replays, the engine's credential preflight, state reads) | The run process | `GuardedTransport`, the engine's only transport: every check of this section | Built, proven locally (§6.1) |
| Verification probe (the well-known HTTP token) | A probe process started by the supervisor (`run-probe`) | The same `GuardedTransport`, constructed by the same function with the same options type as a run's, with an authorisation of exactly one origin (§9.3) | Built, proven locally (§9.4), and with the real binary against the control plane's routes (`managed-e2e.test.ts`). **Not on a real host** |
| Description discovery | To be: a run, or its own job kind | To be: `GuardedTransport`, for an origin on a signed list only | **Does not exist** on either side |
| A redirect's target | Nobody: never followed | — | Proven (§6.1) |
| DNS lookups of a destination's name | The run or probe process's resolver (system resolver, trailing dot) | `GuardResolver`: one lookup, every answer validated, only validated addresses handed to the client | Built, proven locally. The control plane's own TXT/address lookup goes to a public DNS-over-HTTPS resolver and connects to nothing the answer names (owner, 29 November 2026, §10; `apps/web/tests/managed-dns.test.ts`) |
| The control connection (poll, progress, results, probe results) | The supervisor | Not a customer host: `PARITY_EXECUTOR_CONTROL_URL`, HTTPS, signed both ways | Built, proven locally |

**Connection-time validation.** The client is given our resolver. For each new connection it
resolves once, checks every address, and hands the client only those addresses; the client
connects to what it was handed, with the URL's host name for the `Host` header, the TLS server name
and certificate verification. There is no second lookup. When response headers arrive, the peer
address of the connection is checked again against the validated set; a mismatch can only be our
own defect, so it stops the run as an executor fault.

**Several addresses.** If a name's answer contains any refused address, the whole answer is
refused, in either order, across A and AAAA. Nothing is sent, not even to the public address.

**Address literals.** The HTTP client does not consult a resolver for a URL whose host is an
address (shown by `guard::the_underlying_client_really_does_skip_the_resolver_for_address_literals`),
so the resolver cannot be what stops one. The URL check is: any host the parser reads as an
address, in decimal, octal, hexadecimal, shortened, bracketed or mapped form, is refused before
the client is involved, and a second check refuses anything that parses as an address regardless
of how the parser classified it. The URL that is sent is the parser's normalised form, not the
caller's text, so the client cannot read it differently from the check.

**Redirects.** Never followed. A redirect is a response the engine compares. Anything that then
asks for the redirect's target is a new request and meets every check again.

**Names.** Refused whatever a signed job says: single-label names, `localhost`, `.local`,
`.internal`, `.test`, `.invalid`, `.example`, `.onion`, `.lan`, `.home`, `.corp`, `.home.arpa`,
reverse-lookup zones, cloud metadata names, `x1991labs.com`, the control plane's own host, and the
operator's additions. A trailing dot is refused. The system lookup is made with a trailing dot so a
resolver search list cannot append an internal zone.

**Also refused:** a `Host` header that differs from the URL's host (on a shared platform it would
reach another customer's application at the same address); any method other than GET and HEAD
unless the job allows writes; credentials in the URL, including an empty `:@`; whitespace, control
characters and backslashes in the URL; proxy settings from the environment.

**Connection reuse.** The client keeps connections alive within one run. A reused connection is to
an address that was validated when it was opened; a later change in DNS is seen at the next new
connection. Authorisation and expiry are still checked on every request.

## 4. Per-run isolation, credentials, tenants

- One operating-system process per run, started with an **empty environment**, in a new directory
  that holds this job's plan files and nothing else. The supervisor writes the files; the run
  process only reads them. The directory is removed when the run ends, however it ends.
- Credentials are sealed to the executor by the control plane, so the queue, the poll response and
  every log on the way hold ciphertext. The **supervisor** opens the sealed box, writes the
  plaintext to the run process's standard input and wipes its copy; the run process never holds a
  long-term key. Credentials are never in an argument list, an environment or a file.
- The sealed plaintext repeats the job id, tenant id and nonce and is refused when they differ from
  the signed job, so a sealed box cannot be attached to another tenant's job.
- A plan reaches a credential only as `${NAME}`. The values are registered with the engine's
  redactor and scrubbed from every string the run process emits.
- A probe process is started the same way (empty environment, standard input and output only) and
  is given no key and no credential: a probe has no field one could be in (§9).
- A managed plan may not: run a command (`state` steps with `command` are refused), name a file
  that is not part of the job (absolute paths and `..` are refused), read the process environment
  (it is empty), raise its own limits, or allow its own writes.
- A result's `tenant_id` is copied from the signed job by the supervisor. Nothing a run process
  prints can change it.
- Linux, optional and **not verified**: run processes as a separate user (`PARITY_EXECUTOR_RUN_UID`),
  so a run process cannot read the key files or the supervisor's memory.

## 5. Limits, cancellation, billing

| Limit (in the signed job, capped by the executor) | Enforced by | When exceeded |
|---|---|---|
| `max_duration_ms` | The run process, and the supervisor with a hard kill after a grace period | Run stops; `limit_exceeded: duration`; partial report |
| `max_requests` | Guard, before each send | Run stops; `limit_exceeded: requests` |
| `max_response_bytes` | Engine transport, while streaming | That response is refused (`too_large`); the run continues |
| `max_total_response_bytes` | Guard | Run stops; `limit_exceeded: total_response_bytes` |
| `max_scenarios` | Run process, before anything is sent | Nothing runs; `limit_exceeded: scenarios`; not billable |
| Ten seconds to read the plan (`child.rs::PLAN_READ_LIMIT`; not a number the job chooses) | Run process, before anything is sent: the plan is read on a thread of its own, and the process answers and exits when the time is up | Nothing runs; `refused: plan` ("reading the plan took more than 10 seconds…"); not billable |
| Each destination's `verified_until` (not a number the job chooses: the end of the workspace's authorisation) | Before the run: `Authorisation::new`. During it: the guard on every request, and a watchdog in the run process | Before: refused, `verification_expired`, nothing sent, not billable. During: the run stops at that moment; `limit_exceeded: verification_expired`; partial report; billable for the time used |
| `concurrency` | Guard (semaphore) and the engine's own setting | Requests wait |
| `requests_per_second` (per host) | Guard (spacing) | Requests wait |
| `request_timeout_ms` | Engine transport | That request times out |
| Runs at once on the machine | Supervisor | Jobs wait; the wait is `queued_ms`, never billed |

Cancellation: a signed cancellation, a lost control plane, or a shutdown. The supervisor tells the
run process, which stops sending (the engine abandons in-flight requests), lets teardown run within
the engine's own grace, and returns a partial report marked cancelled. If it has not exited within
`PARITY_EXECUTOR_CANCEL_GRACE_MS` it is killed.

Billing fields on every result: `usage.runner_ms` is wall-clock time from the start of the run
process to its exit, measured by the supervisor; `usage.queued_ms` is separate. `fault` is `none`,
`job` (the dispatched job could not be run) or `executor` (ours). `billable` is true only for a
completed, limited or customer-cancelled run with `fault: none`.

One more member, present only when it has something to say: `credential_check: "nothing_to_ask"`,
on the result of a run in which the engine ran and its credential check had nothing to ask (next
paragraphs). Absent otherwise.

**The credential preflight is part of the run and of its time** (owner, 29 November 2026, §10).
The engine's check runs inside the run process, so its requests pass the guard, count against
`max_requests`, and its time is runner time; `max_duration_ms` starts with the process, so a slow
preflight cannot outlast the limit the reservation was sized from. A plan that switches the check
off (`execution.preflight: false`) is refused before anything is sent (`preflight_disabled`, not
billable); the decision is made with the engine's own parser, in `child.rs::prepare`, which is why
it does not depend on what the control plane's admission check made of the plan's text. A run
whose credentials an environment rejects ends as `completed` with the engine's report saying so,
billable for the time the check took. A probe has no usage at all: it is not a run and nothing
about it is billable.

What the crate does **not** decide: what the engine's check concluded. The check has three
outcomes for each environment (accepted, rejected, not established); only a rejection stops a run,
and the engine's report states which it was. The executor does not touch what the report says
about the check: it reduces the report to the level the job asked for
(`parity_engine::upload::disclose`, which leaves `preflight` and `credentials` as the engine wrote
them) and changes nothing else; the
control plane reads the outcome from the report's structure and records it on the run
(`MANAGED_EXECUTION.md` §16.3). The number and order of the check's requests, whether one of them
is sent without credentials, and the wording of its message are the engine's and are changing; no
test of this crate or of the control plane depends on them (§6.5).

**The setting being on is not the check being made.** The engine makes its check with the plan's
own reads, and only with a scenario that is a plain read: one that is expected to succeed, has no
setup and no bindings, changes nothing, and begins with a `GET` that does not say which status it
expects (`crates/parity-engine/src/runner.rs`, `check_credentials`). A plan in which no scenario
is one (every `GET` carries `expect: {status: …}`, the reads are `HEAD`s, each scenario has setup
steps) is accepted by `prepare`, the setting is on, and the check asks nothing: an environment
that rejects the run's credentials is found by the scenarios, one after another, and the whole run
is billable. That is the effect a plan with `execution.preflight: false` would have had, reached
without the setting. The engine is frozen and its check was not changed. What the crate does about
it is say so: `child.rs::credential_check_can_ask` restates the engine's rule over the scenarios
the engine loaded, and when it finds none the run process puts `credential_check:
"nothing_to_ask"` in its result (`CredentialCheckNote`), which the supervisor passes on and the
control plane records as `not_checked` (`MANAGED_EXECUTION.md` §16.3). Three things about that
restatement:

- It is given in the one direction that is certain. `false` means no scenario has the shape the
  engine requires, so the engine asked nothing. `true` promises nothing (the engine also drops a
  read whose request it cannot build, and may find fewer), and then the result says nothing.
- It is the engine's rule copied, and the engine's rule is being redesigned on the main line.
  `executor::a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so`
  runs such a plan through the real binary against a baseline that answers 401, and fails if the
  engine stops the run after all: then the copy is stale and must follow the engine. Where an
  engine's report states the check's outcomes itself, the control plane uses that statement and
  does not consult the note.
- Whether such a plan should be **refused** instead (the same function, in `prepare`, before
  anything is sent) is the owner's decision: `MANAGED_EXECUTION.md` §14, row 30. It is not refused
  today.

## 6. What is proven locally, and what is not

Commands (from the repository root, after `export PATH="$HOME/.cargo/bin:$PATH"`):

```bash
cargo test -p parity-executor                 # 164 tests; one more is run on purpose, below
cargo test --workspace
cargo build -p parity-executor --target-dir target/prod-check
PARITY_EXECUTOR_PROD_BIN=$PWD/target/prod-check/debug/parity-executor \
  cargo test -p parity-executor --test executor -- --ignored a_production_build
```

The tests reach servers on loopback through a feature, `test-hooks`, that lets a test build treat
named loopback addresses as public and script the resolver. `parity-executor self-check` fails on
such a build, the service unit runs it before starting, and the last command above shows that a
build without the feature ignores the hooks, in `run-job` and in `run-probe`, plain http included
(run on 29 November 2026: 1 passed; it makes real DNS queries for a name that does not exist,
`no-such-host-7f3a9c.example.net`). Test names below are `file::name`; `lib` is the unit
tests under `src/`. Counts on 29 November 2026: `lib` 75, `executor` 39 (and the one ignored),
`guard` 24, `polling` 8, `probe` 13.

### 6.1 The owner's requirements

| Requirement | Proven locally by | Not verified |
|---|---|---|
| Authorised destinations | `lib destination::*`, `guard::requests_outside_the_authorised_scope_are_not_sent`, `guard::a_verification_that_expires_during_a_run_stops_requests`, `executor::a_tenant_cannot_target_a_host_its_job_does_not_list`, `executor::an_expired_verification_refuses_the_job`, `executor::a_verification_that_expires_during_a_run_ends_the_run_promptly_and_bills_the_time_used`, `lib destination::plain_http_is_refused_even_when_a_signed_job_lists_it` | Host verification is built on the control plane and tested with a local resolver, a stand-in executor and this crate's real binary on loopback (`apps/web/tests/managed-verification.test.ts`, `managed-probes.test.ts`, `managed-e2e.test.ts`); **never against real DNS, and never against a real host** |
| Connection-time validation and IP enforcement | `guard::a_request_goes_to_the_validated_address_with_the_original_host_name`, `guard::a_public_name_resolving_to_each_forbidden_range_sends_nothing`, `guard::an_address_literal_bypasses_no_check_because_it_is_never_sent`, `guard::https_connects_to_the_validated_address_and_speaks_tls_for_the_original_name`, `lib netpolicy::*`, `lib resolve::*` | Against real DNS and real routable private ranges on a host |
| DNS rebinding | `guard::dns_rebinding_public_first_then_private_never_reaches_the_private_address`, `…_over_ipv6_never_reaches_the_private_ipv4_address`, `…_private_first_is_refused_and_a_later_public_answer_is_used`, `…_over_https_never_reaches_the_private_address`, `guard::a_name_with_a_public_and_a_private_address_is_refused_whole`, `executor::dns_rebinding_through_the_whole_executor_never_reaches_the_private_address` | With an authoritative DNS server at TTL 0 on the internet (the fixture of §5.6) |
| Redirect validation | `guard::a_redirect_to_a_private_address_is_returned_as_a_response_and_not_followed`, `guard::a_redirect_within_the_same_origin_can_be_requested_and_is_checked_again`, `executor::a_redirect_to_the_metadata_address_is_compared_and_never_followed` | — |
| Network isolation | `polling::…_with_no_listening_socket`; `guard::proxy_settings_in_the_environment_are_ignored` | The host firewall, the cgroup filter and the VPC rules: design only (`nftables.conf`, `parity-executor.service`) |
| Restricted outbound traffic | In code: all of the above | Below the code: design only. **Not verified** |
| Per-run credential isolation | `executor::credentials_reach_only_their_own_host_and_appear_nowhere_else` (job on the wire, process arguments and environments, run directory, result and report), `executor::the_run_process_starts_with_an_empty_environment`, `guard::one_environments_requests_and_credentials_never_reach_the_other`, `lib job::credentials_*`, `executor::a_job_whose_credentials_were_sealed_for_another_job_is_refused`, the log assertions in `polling::jobs_arrive…` | Logs on a real host and in Cloudflare; swap and core dumps; the separate run user |
| Signed and authenticated dispatch | `lib job::*` (19 tests), `executor::forged_replayed_and_misaddressed_jobs_start_nothing`, the `polling` tests | The control plane's side exists and the two were run together locally (`apps/web/tests/managed-wire.test.ts` for the bytes, `managed-e2e.test.ts` for the real binary). On two real hosts: not verified |
| Resource and spending limits | `executor::the_time_limit_…`, `…the_request_limit_…`, `…a_plan_over_the_scenario_limit_…`, `…an_oversized_response_…`, `…a_job_cannot_ask_for_more_than_the_executor_allows`, `guard::no_more_requests_are_in_flight_than_the_concurrency_limit`, `guard::an_oversized_response_is_refused_and_the_total_limit_stops_the_run`, `guard::a_slow_response_times_out`, `lib limits::*`, `lib child::the_plan_cannot_raise_its_own_limits_or_allow_its_own_writes` | Runs at once and per day per workspace, the deployment's daily ceiling and the kill switch are built on the control plane and tested locally. **Per-host request limits across workspaces are not built.** Memory and CPU ceilings: unit file, design only |
| A plan that cannot be read promptly is refused promptly | `executor::a_plan_that_cannot_be_read_promptly_is_refused_promptly_and_sends_nothing` (the real binary: flow sequences nested 110,000 deep, refused after the ten seconds, nothing sent, not billable; with the limit taken out, 101 s and then the parser's own "recursion limit exceeded"), `lib child::a_plan_that_takes_too_long_to_read_is_refused_when_the_time_is_up`, `lib child::an_ordinary_plan_as_large_as_a_plan_may_be_is_read_well_within_the_limit`. What the control plane's admission check relies on this side for: `lib child::a_plan_nested_deeper_than_the_engine_reads_is_an_invalid_plan`, `lib child::a_yaml_directive_changes_nothing_about_what_a_boolean_is` | **Memory: nothing limits what a plan's aliases expand to** (§7, point 14). An optimised build: the limit is wall-clock time and the test was run in an unoptimised one. A loaded host |
| Cancellation | `executor::a_signed_cancellation_stops_the_run_and_returns_a_partial_report`, `…a_cancellation_that_arrives_before_its_job_…`, `…a_run_process_that_ignores_cancellation_is_killed_after_the_grace_period`, `…a_run_process_that_overruns_its_deadline_is_killed`, `polling::a_cancellation_is_delivered…`, `polling::losing_the_control_plane…`, `polling::stopping_the_service…` | — |
| Strict tenant isolation | `executor::two_tenants_running_at_once_share_nothing` (every request carries its own environment's credential or none, each scenario's own request carries it, and nothing of the other tenant or the other environment is anywhere in any request), `…nothing_a_run_process_prints_can_change_the_tenant_of_its_result`, `…a_tenant_cannot_target_a_host_its_job_does_not_list`, `lib child::a_plan_cannot_name_files_outside_the_job` | Kernel-level separation between run processes (separate user, cgroups) |
| Runner time and billing | `executor::time_spent_waiting_for_a_slot_is_not_runner_time`, `…the_time_limit_stops_the_run_names_itself_and_bills_only_the_time_used`, `…a_run_process_that_dies_is_the_executors_fault_and_is_not_billed`, `…the_time_limit_covers_the_preflight_too`, `…credentials_an_environment_rejects_stop_the_run_before_any_scenario_and_only_that_time_is_billed` | Metering from `usage.runner_ms` into the ledger is built and tested locally, including with this binary (`managed-e2e.test.ts`). Invoicing is not built |
| Mandatory credential preflight: the setting cannot be switched off | `executor::a_plan_that_switches_the_preflight_off_is_refused_and_sends_nothing`, `lib child::a_plan_that_switches_the_credential_preflight_off_is_refused`, `lib child::other_spellings_of_false_are_an_invalid_plan_and_never_a_way_around_the_preflight`, `lib child::a_member_named_preflight_anywhere_else_in_a_plan_is_not_the_setting`, `lib child::the_setting_is_read_by_the_engines_parser_whatever_another_parser_would_make_of_the_text`, `lib child::a_key_given_twice_anywhere_in_a_plan_is_an_invalid_plan` (the control plane's admission check looks for a repeated key only where it reads one, and relies on this for the rest) | What the engine's check concludes for a real API. The engine's check is being redesigned on the main line (§6.5) |
| A plan that gives the check nothing to ask is run, and its result says so | `executor::a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so` (six pinned reads, a baseline that answers 401: twelve requests, no stop, `credential_check: "nothing_to_ask"`), `lib child::the_credential_check_has_something_to_ask_only_where_a_scenario_is_a_plain_read`, `lib child::a_read_that_waits_for_an_identifier_found_at_run_time_is_not_one_the_check_can_use`, `lib child::a_result_names_the_unasked_check_in_a_member_of_its_own_and_only_then`; with the real binary and the control plane, `managed-e2e.test.ts`, "a plan that gives the credential check nothing to ask…" | **That such a plan runs at all is not a requirement met: it is the gap of §5, stated.** The owner has not decided whether it should be refused (`MANAGED_EXECUTION.md` §14, row 30) |
| Verification probe | §9.4 | A real host, real DNS, a real certificate chain, a deployed executor |

### 6.2 Tests T1–T9 of the specification, §5.6

| Test | What it asks | Status |
|---|---|---|
| T1 | Gateway binding: is the policy's address the dialled address? | **Not run.** Concerns a Cloudflare-native alternative the executor does not use |
| T2 | Is a Worker socket's reported remote address real? | **Not run.** Cloudflare-only. The executor's own analogue is proven: `guard::the_connection_check_sees_the_real_peer_and_can_discard_a_response` |
| T3 | Do Gateway rules cover every range, in IPv4 and IPv6 forms? | **Not run** for Gateway. The same addresses (`::ffff:10.0.0.1`, `64:ff9b::a00:1`, `169.254.169.254`, `fd00:ec2::254`, `100.64.0.1`) are refused by the executor's code: `lib netpolicy::refuses_every_forbidden_ipv4_range`, `…_ipv6_range` |
| T4 | Gate G2 for plain `fetch` and raw sockets | **Not run**: it is written about Workers. For the executor the equivalent is G2 and G2b below |
| T5, T6, T9 | Raw-socket server name, `startTls`, TLS inside a Worker | **Not run.** Cloudflare-only; they gate alternatives |
| T7 | What can a Cloudflare container reach? | **Not run** |
| T8 | Are the executor's egress addresses stable, and are the platform's internal ranges denied by code and by firewall? | **Not verified.** Needs the VM. In code, operator-supplied blocks are refused (`lib netpolicy::operator_blocks_are_refused_even_when_public`); nothing has been tried against Google's real ranges |

### 6.3 Release gates of the specification, §12

This table is the executor's part. The combined table, with the control plane's tests, is §12 of
`MANAGED_EXECUTION.md`; where the two differ, that one is current.

| Gate | Locally | Still needed before the gate can be called passed |
|---|---|---|
| G1 Conformance | Partial: `executor::the_executor_reaches_the_same_verdicts_as_the_engine_run_directly` (four requests) | The conformance suite of §4 through the executor |
| G2 Destination safety | The code layer: every range by name and by redirect fails, for a run's requests (§6.1) and for a probe's (`probe::a_name_resolving_to_each_forbidden_range_sends_nothing`, `probe::a_redirect_is_reported_and_never_followed`) | From the deployed VM: firewall alone with the code check disabled, code alone with the firewall disabled |
| G2b Connection-time enforcement | Proven in code, IPv4, IPv6, HTTPS, first requests and after redirects (§6.1); for a probe, `probe::dns_rebinding_*` (three tests) | The same from a real network with a real rebinding DNS server |
| G3 Authorisation | All four cases refused: unverified host, expired verification (before a run and during one), another workspace's host, a verified host now resolving privately (`executor::a_verified_host_whose_dns_now_points_at_a_private_address_sends_nothing`). The probe that establishes an authorisation: §9.4 | The verification flow exists on both sides (specification §5.1, §12); what is missing is real DNS and a real host |
| G4 Credentials | The executor's part (§6.1) | Queue messages, Workflow parameters, API responses, analytics; a traced run on the real host |
| G5 Limits | Every limit the executor owns | The control plane's limits and kill switch exist and are tested locally (specification §12, G5); per-host limits across workspaces do not |
| G6 Cancellation | Proven (§6.1) | — beyond the control plane's own cancel endpoint |
| G7 Abuse | A refused request sends nothing and resolves nothing for an unlisted host. A probe is one request, never retried (`probe::one_request_and_no_more`), and at most `PARITY_EXECUTOR_MAX_PROBES` run at once | Bounds on how many probes are asked for are the control plane's (specification §12, G7); discovery does not exist |
| G8 Cost | Not measured | A week of synthetic load |
| G9 Mutation | The executor sends writes only when the signed job says so: `guard::writing_methods_are_sent_only_when_the_job_allows_them`, `lib child::the_plan_cannot_raise_its_own_limits_or_allow_its_own_writes` | The three authorisations of §6, which decide what the control plane signs |

### 6.4 Never executed anywhere

- `nftables.conf` and `parity-executor.service`: written, **not loaded and not run**. Checked for
  syntax only, on 29 November 2026, in a throwaway Debian 13 container on the development machine
  (arm64, kernel 6.8): `nft -c -f nftables.conf` (nftables 1.1.3) and
  `systemd-analyze verify parity-executor.service` (systemd 257, with a stand-in executable at the
  `ExecStart` path) both exit 0. The check found one thing: the input chain named ICMPv6 as
  `ipv6-icmp`, which is resolved through `/etc/protocols`; on a host without that file the whole
  ruleset failed to load ("Could not resolve protocol name"). It now uses nft's own keyword,
  `icmpv6`. The ruleset also fails to load until the users `parity-run` and `parity-executor`
  exist, which is by design and now said in the file. None of this is evidence about what the
  rules do to traffic or whether the unit's sandboxing lets the service run.
- A verification probe against anything but a TLS server on loopback, from a `test-hooks` build.
- Running run processes as a separate user (`PARITY_EXECUTOR_RUN_UID`): compiled, never exercised.
- Linux as a whole: every test ran on macOS. The code has no macOS-specific path, but that is a
  statement about the code, not a test.
- The system resolver path (`SystemLookup`) against real names, beyond one lookup of a name that
  does not exist in the production-build check.
- The MSRV: `cargo clippy` checks API use against `rust-version = 1.80`, but the crate was only
  compiled with the installed toolchain.
- Load: nothing was measured beyond single runs.

### 6.5 What the tests do not depend on

The engine's credential preflight is the engine's: how many reads it makes, in which order, on
which of the plan's paths, whether one read is repeated without credentials (to learn whether an
operation answers anyone), and how its message is worded all changed on the main line on
29 November 2026 and will change again. The tests of this crate and of the control plane were
rewritten that day to assert what matters and nothing incidental:

- **A run stopped by rejected credentials** stopped before any scenario (the report's `preflight`
  names the environment; no scenario has a verdict about behaviour; each environment was asked for
  fewer of the plan's paths than one pass over them asks), only that time is billed, and the
  diagnostic names the environment and holds no credential.
- **Request accounting**: every request a run counted is one a server saw, there are at least as
  many as its scenarios need, and the total is within the job's `max_requests`
  (`support/world.rs::assert_accounted`).
- **Credentials and tenants, strictly**: every request a server saw carried that environment's
  own credential or none at all, at least one carried it, and nothing of another environment or
  another tenant (a token, a host name, a job id) appears anywhere in any request
  (`assert_only_own_credentials`; `executor::two_tenants_running_at_once_share_nothing`). A request
  without credentials is allowed before the scenarios. A request with anyone else's is not.
- **Every scenario's own request carries its environment's credential.** "Its own credential or
  none" is the rule for the check's reads only. As first rewritten, the assertion stopped there,
  and a run that sent the credential with the check and left it off every scenario would have
  passed the whole managed suite (the independent review of 29 November 2026 found it). The
  scenarios' requests are identified without counting the check's: they are the last ones a
  server saw, in the plan's order, because the check comes before any scenario and these plans
  run one scenario at a time with nothing replayed afterwards. Two tests show that the assertion
  notices a scenario sent without its credential
  (`executor::the_credential_assertion_notices_…`), and a third that it still accepts a check
  that asked once without credentials. The control plane's end-to-end test has the same assertion
  and the same test of it.

One thing the tests **do** depend on, deliberately: which of a plan's scenarios the engine's check
can use (§5, "The setting being on is not the check being made"). `executor::a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so`
fails when an engine starts asking something of a plan made only of pinned reads; that failure is
the signal to bring `child.rs::credential_check_can_ask` into line with the engine.

Checked on 29 November 2026 against the main line's engine as it then was (three outcomes, a
control request without credentials): this branch merged with `main` at `71fb304` in a throwaway
worktree, twice. Before `share` was added: `cargo test -p parity-executor` 149 passed and
1 ignored, and the end-to-end test with that binary 13 passed and 1 skipped (the vector check,
whose helper binary was not built there). After it, at the code this document describes: 151
passed and 1 ignored, the end-to-end test 14 passed with none skipped (the vector helper built in
that tree too), and `managed-wire.test.ts` 20 passed. A third time, with `main` at `293c40e`, after
the last point above and the unasked check of §5 were added (this branch at `33aa4eb`): 158
passed and 1 ignored, the end-to-end test 16 passed with none skipped, and `managed-wire.test.ts`
21 passed. And the crate's tests once more on the same merge at `bfbb829`, after
`lib child::a_key_given_twice_anywhere_in_a_plan_is_an_invalid_plan` was added: 159 passed and
1 ignored. No merge was kept, and a later engine has not been tried.

## 7. Differences from the specification, and decisions it needs

1. **Dispatch is outbound polling, not a tunnel** (§2). The plan's tunnel, Access application and
   DNS record are not needed.
2. **The supervisor, not the run process, opens the sealed credentials.** The plan says the child
   decrypts. Doing so would give every run process the long-term sealing key.
3. **The job carries the tenant id.** The plan says the executor never learns the workspace beyond
   an opaque run id; results that name their tenant and credentials bound to a tenant need it. It
   is an opaque identifier and is the only tenant data the executor sees besides the plan.
4. **Cloudflare's addresses cannot be on the deny-list.** The specification and the plan list
   "Cloudflare's own addresses". An executor outside Cloudflare reaches every customer API that
   sits behind Cloudflare, and the control plane itself, at those addresses. Parity's own services
   are refused by host name instead, and the `Host` header is bound to the URL. **Owner decision.**
5. **Resolution is per connection with the system resolver, not DNS-over-HTTPS per batch.**
   Stronger than the specification's rule; it also means the firewall must allow port 53 to the
   resolver, which on a GCP VM is the metadata address unless a local stub is used.
6. **"At most three redirect hops" does not apply.** The engine never follows a redirect.
7. **Odd ports and a static firewall.** The plan has the firewall open a port "only where the job
   says the host was verified with it". A static firewall cannot follow jobs. Either managed
   execution is limited to 80 and 443 plus an operator's list, or other ports are enforced by code
   alone. **Owner decision.**
8. **A limit the specification does not have:** total response bytes per run. It needs a value in
   the entitlements.
9. **OPTIONS and TRACE are not read-only here.** The engine counts them as safe; the specification
   says GET and HEAD; the executor follows the specification.
10. **T4 gates the recommended path but is written about Workers** (`fetch` and raw sockets). It
    needs restating for the executor, or the gate is G2 and G2b on the VM.
11. **Who pays when we cancel.** Implemented: a customer-requested cancellation is billable for the
    time used; a cancellation caused by a lost control plane or a shutdown is not. The second half
    is decided (owner, 29 November 2026: "Do not charge customers for destination ownership
    verification, queue time or infrastructure failures attributable to x1991 Labs."). The first
    half follows from "actual per-second runner usage" but a customer's own cancellation is not
    named in that message: **to confirm.**
12. **Clocks.** Jobs are refused when dated more than 60 s ahead, when expired, or when issued
    before the executor started. The control plane must sign at hand-out and its clock must be
    within a minute of the executor's. How the control plane does it: §8, point 4.
13. **The `active` list in a poll lags by one poll**: a job handed out in one response appears as
    active from the poll after next. The control plane should rely on its own lease, not on this.
14. **What reading a plan may cost, and a limit the specification does not have.** The run
    process reads the plan with the engine's YAML parser on text the customer wrote. Two things
    about that parser (measured on 29 November 2026, in unoptimised builds):
    - It takes time quadratic in the depth of nested flow sequences before it refuses them:
      flow sequences nested 110,000 deep, inside the 256 KiB a configuration may be, held a run
      process for 101 seconds,
      after which the job was `refused: plan` and not billed. **Built:** reading a plan has ten
      seconds (`child.rs::prepare_within`, `PLAN_READ_LIMIT`); a plan that takes longer is
      refused, saying so, and nothing is sent. The limit is wall-clock time, so a plan whose
      reading takes close to it may be read on one day and refused on another; an ordinary plan
      of 250 KiB is read in about a third of a second.
    - It expands every alias in full, and limits only how many aliases it follows (a hundred for
      every event of the document), not the size of what they stand for. A plan of 7.7 KB in
      which a list of 1,500 members is aliased 1,500 times is a valid plan of 2.25 million values,
      read in 5.9 seconds; the cost is the product of the two numbers, in memory as in time, and
      the plan may be thirty times that size (nothing larger was tried). **Not built: any limit
      on it.** The ten seconds do
      not limit memory; the unit file's `MemoryMax` is one ceiling for the whole service, design
      only, and the unit does not set `OOMPolicy`, whose default in systemd stops the whole unit
      when the kernel ends one of its processes for memory (not tried on a host). Before the gate
      opens this needs the per-run memory ceiling of the deployment plan,
      or a limit on expansion in the engine's parser (an engine change), or a count made here
      before the engine reads the plan. **Owner decision** (`MANAGED_EXECUTION.md` §14, row 32).

## 8. The control plane's side, and what it found in the protocol

Implemented in `apps/web/src/server/managed/` (`wire.ts`, `executor.ts`, `runs.ts`), locally, gated
off. The specification's §16 describes it; this section is about the wire.

**Byte-level compatibility.** `apps/web/tests/fixtures/executor/vectors.json` is generated by
a small program that links this crate unchanged (`…/generator`, not a workspace member); it was
regenerated on 29 November 2026 with a probe, two signed probe results, the probe-result request,
the capability and the failure classes, and again the same day when the job gained `share`. The TypeScript side reproduces the crate's job and probe
payloads, key ids and signatures byte for byte, verifies the crate's signed requests, results and
probe results, and opens a box the crate sealed (`apps/web/tests/managed-wire.test.ts`, 20 tests).
In the other direction, the crate's own `JobVerifier` admits a job and a probe signed in
TypeScript and opens a box sealed in TypeScript (`generator check`), and the real binary does the
same in `managed-e2e.test.ts`. Pure JavaScript
(`@noble/curves`, `@noble/ciphers`, `@noble/hashes`); no native module, no WebCrypto algorithm.

**Paths.** The executor signs `/v1/executor/poll`. The application serves it at
`/api/v1/executor/poll`, so `PARITY_EXECUTOR_CONTROL_URL` ends in `/api` and the control plane
verifies the signature over the protocol path, not over its own route path.

These are the places where the protocol, as it was on 28 November, pushes work or risk onto the
control plane, or cannot do what the specification asks. Each would be a change to
`crates/parity-executor`; points 6 and 7 were made on 29 November, the others were not.

1. **The executor has no delay between polls.** `control::serve` sends the next poll the moment
   one returns. A control plane that answers an empty poll at once is therefore hammered in a
   tight loop. The control plane here holds every empty poll for `wait_s` (capped at 25 s),
   looking for work once a second. That works, but it makes correctness of the executor's load
   depend on the server's behaviour. *Suggested:* a minimum interval between polls in the
   executor (for example 1 s after an empty answer), so that a server which answers at once, or a
   proxy that cuts the hold short, costs one request a second and not thousands.
2. **A result can be larger than the control plane accepts.** The report travels inside the result
   envelope, base64-encoded, in one request. The executor allows a run process 256 MiB of output;
   a Worker cannot take that (memory), and the control plane caps a result at the size of an
   upload (8 MiB of report by default). A larger result gets `413`, which the executor retries for
   15 minutes and then drops; the lease then expires and the run is recorded as our failure,
   unbilled. *Suggested:* the control plane states its limit in the job (or the poll response),
   and the executor either caps the report or delivers result and report separately.
3. **A hand-out is not acknowledged.** If the poll response that carries a job is lost, the
   control plane cannot tell: `active` in later polls lags, and its absence also describes a job
   that has finished and whose result is still being delivered. So a job is handed out once, and
   a lost hand-out is only noticed when the lease ends (maximum duration + 6.5 minutes).
   This is not hypothetical: it happened in the local end-to-end test, where a poll still being
   held for an executor that had been killed took the next job and answered into a closed
   connection. The control plane now stops a held poll as soon as it can see its client is gone
   (`request.signal`), which removes that case where the platform reports disconnects — **whether
   a Worker's request signal fires on client disconnect in this deployment was not verified** —
   and leaves the narrow one where the connection dies between hand-out and delivery.
   *Suggested:* an explicit acknowledgement (job ids accepted, in the next poll), after which a
   hand-out without one could be repeated safely within a minute.
4. **`issued_before_start` depends on two clocks.** A job issued by a control plane whose clock is
   even one second behind the executor's is refused for the first second after the executor
   starts, and, with one hand-out per job, that run is lost. The control plane avoids it by
   setting `issued_at` to the later of its own clock and the poll's `sent_at` (which the executor
   wrote after it started). It also refuses polls more than 60 s from its clock, records the skew
   of every poll, and names both clocks in the refusal. No change is needed; the rule is worth
   writing into the protocol.
5. **A result carries no timestamp or nonce of its own** (polls and progress do). Replay protection
   for results is therefore idempotency by job id and job nonce, which is sufficient: a replayed
   result changes nothing. Noted because the request-level rule is not uniform.
6. **The job had no field for how much of the responses to return.** The specification's default
   is "differences and metadata, not full bodies" (§9, decision 6). Built on 29 November 2026:
   the job carries `share` (`full` / `differences` / `outline`), and the run process applies the
   engine's own reduction (`parity_engine::upload::disclose`, the one an upload from the command
   line goes through; nothing in the engine was changed) before the report leaves it. What a job
   did not ask for is never sent to the control plane. The control plane signs `differences`
   unless the run asked otherwise. Proven: `lib job::a_job_must_say_how_much_of_the_responses_its_report_carries`,
   `executor::the_report_carries_what_the_job_asked_for_and_no_more_of_what_the_apis_returned`;
   on the control plane `managed-dispatch.test.ts`, "how much of the responses a managed report
   carries"; with the real binary `managed-e2e.test.ts` (a default run is stored as
   `differences`, one that asked for it as `outline`). The verdicts are the same at every level.
7. **There was no job kind for a verification probe.** The well-known HTTP check was made by the
   control plane's `fetch`, which cannot connect to the address it validated. **Decided (owner,
   28 November 2026): that is not acceptable, even for one unauthenticated GET.** The control
   plane's probe is deleted; it stores a probe for the executor, signs it at hand-out and
   accepts only a signed result (`apps/web/src/server/managed/probes.ts`, `probe-dispatch.ts`,
   `wire.ts`). The crate's side is built (§9), and this is the one place where "nothing in the
   crate was changed" above stopped being true.
8. **`billable` is the executor's opinion of a cancellation it cannot classify.** A signed
   cancellation always reads as "requested" (`fault: none`, billable), whether the customer or
   the operator's kill switch asked for it. The control plane remembers who asked and does not
   bill an operator's cancellation. No change needed; a `reason` in the cancellation would let
   the result say it.
9. **A rejection names a dispatch only by the SHA-256 of the payload text**, and the control plane
   stores that hash at hand-out to find the run. It works. `replayed` rejections are ignored (the
   job is already running); every other rejection fails the run as ours.

## 9. The verification probe

**Status: implemented on 29 November 2026 and tested locally** (owner, that day: "Approve
implementing the executor-side verification probe now."). It was specified in this document on
28 November as a deferred change, while `crates/` was frozen for an acceptance evaluation; this
section is that specification turned into a description of what was built, with the places where
the two differ listed in §9.5. The control plane implemented its half first, against a stand-in
(`apps/web/tests/managed-helpers.ts`, `runProbe`), and that stand-in is still the reference its
unit tests use; with the real binary the two halves are exercised together in
`apps/web/tests/managed-e2e.test.ts`.

**Not verified:** a probe against a real host, over real DNS, with a certificate from a public
authority, from a production build, or from a deployed executor. Every probe ever carried out went
to a TLS server on loopback from a `test-hooks` build that was told to treat `127.0.0.1` as a
public address and to trust a throwaway root.

The probe is one job kind: one GET of the well-known challenge URL of one origin, through the
egress guard, answered with four facts.

### 9.1 Wire format

Envelopes are as in §2 (`{ key_id, payload, signature }`, Ed25519 over a context followed by the
payload bytes). Two contexts of its own, so that a probe is never a job or a cancellation and a
probe result is never a run's result:

| Constant (`job.rs`) | Value | Signed by |
|---|---|---|
| `PROBE_CONTEXT` | `parity-executor/probe/v1\n` | Control plane (dispatch key) |
| `PROBE_RESULT_CONTEXT` | `parity-executor/probe-result/v1\n` | Executor (signing key) |

**Poll request**: one more field, always serialised: `"capabilities": ["probe"]`. The control
plane hands out probes only to a poll that names `probe`, and stores the list of the last poll: an
executor that stops naming it stops being given any.

**Poll response**: one more field, `#[serde(default)]`: `"probes": [envelope, …]`.

**The probe** (payload of an envelope under `PROBE_CONTEXT`; `#[serde(deny_unknown_fields)]`;
fields in this order, which is the order the control plane serialises and the vector test pins):

| Field | Type | Meaning |
|---|---|---|
| `version` | u32 | `1` |
| `probe_id` | string, `valid_id` | Names the probe; repeated in the result |
| `tenant_id` | string, `valid_id` | The organisation the probe is for; repeated in the result |
| `executor_id` | string | Must equal this executor's id |
| `issued_at`, `expires_at` | u64, Unix seconds | Signed at hand-out; the control plane uses a lifetime of 60 s; more than 300 s is refused |
| `nonce` | string, 16–128 chars | Single-use; repeated in the result |
| `origin` | `{ "scheme": "https", "host": "…", "port": 443 }`, `deny_unknown_fields` | The exact origin. Any scheme but `https` is malformed |
| `challenge_id` | string, exactly 32 lower-case hex digits | The last segment of the URL |
| `expected_body_sha256` | string, exactly 64 lower-case hex digits | SHA-256 of the token. The token itself is not in the probe |
| `timeout_ms` | u64 | Whole-request timeout. The control plane sends 5000; capped at 10000 |
| `max_body_bytes` | u64 | The control plane sends 1024; capped at 4096 |

There is **no credential field, no header field, no URL and no path**, and `deny_unknown_fields`
keeps it that way: a probe with `sealed_credentials`, `headers` or `path` in it is malformed.

**The result** (payload of an envelope under `PROBE_RESULT_CONTEXT`, POSTed to
`/v1/executor/probe-results` in a request signed like every other, retried like a run's result;
`2xx` ends the retries):

```json
{ "kind": "probe_result", "version": 1,
  "probe_id": "…", "tenant_id": "…", "executor_id": "…", "nonce": "…",
  "origin": { "scheme": "https", "host": "…", "port": 443 }, "challenge_id": "…",
  "answered": true, "matched": true, "address": "93.184.216.34", "failure": "none" }
```

Exactly these twelve fields. The control plane parses strictly and refuses a result that carries
anything else: **no status code, no header, no byte of the body, no error text, ever.**

| Field | Meaning |
|---|---|
| `answered` | An HTTP response was received from the origin, whatever it was |
| `matched` | The body equalled the token: see §9.3, step 7. `true` only with `answered: true`, `failure: "none"` and an `address` |
| `address` | The peer address of the connection, which the resolver validated, as `IpAddr` prints it. `null` when no response arrived on a connection the guard approved |
| `failure` | One of the classes below; `none` only with `matched: true` |

| `failure` | When | `answered` | What the control plane does with it |
|---|---|---|---|
| `none` | The body matched | true | Verifies or extends |
| `destination_refused` | `Authorisation::check` refused the URL (name rules, scheme, address literal) | false | Definite: revokes a verification |
| `no_address` | `ResolveRefusal::NoAddresses` | false | Definite |
| `address_not_public` | `ResolveRefusal::Denied` (any refused address in the answer) | false | Definite |
| `dns_unavailable` | `ResolveRefusal::Failed` | false | Proves nothing |
| `connect` | TCP connection failed or was refused, or ended before a complete response | false | Proves nothing |
| `tls` | Handshake or certificate verification failed | false | Proves nothing |
| `timeout` | No complete answer within `timeout_ms` | false | Proves nothing |
| `redirect` | Status 300–399 (never followed, wherever it points) | true | Definite |
| `http_status` | Any status other than 200 that is not a redirect | true | Definite |
| `content_type` | Status 200 without `Content-Type: text/plain` (parameters allowed) | true | Definite |
| `body_too_large` | More than `max_body_bytes` of body | true | Definite |
| `token_mismatch` | A readable body that is not the token | true | Definite |
| `executor` | Anything that is the executor's own failure, including a peer address the resolver did not validate, a probe process that printed something other than four consistent facts, and one that had to be killed | false | Proves nothing; nothing of the response is reported |

**A probe the executor will not accept** (bad signature, unknown key, expired, replayed, another
executor, malformed) is reported as a `rejection` message on `/v1/executor/results`, with the
`payload_sha256` of the envelope's payload text, exactly as a rejected job is. The control plane
matches it to the probe.

### 9.2 Where it is in the crate

| File | What is there |
|---|---|
| `job.rs` | The two contexts; `Probe` and `ProbeOrigin` as in §9.1; `open_probe` (signature and structure) and `JobVerifier::admit_probe`, with **the same rules as `admit`**: signature under `PROBE_CONTEXT` against the pinned dispatch keys, version, executor id, a lifetime of at most 300 s, not dated more than `CLOCK_LEEWAY_S` ahead, not expired, issued after this process started, and neither its id nor its nonce accepted before. Probe ids and nonces share the replay memory of jobs, so a probe id can never collide with a job id |
| `probe.rs` | `ProbeFacts { answered, matched, address, failure }`, `ProbeFailure` (snake_case, as the table), `carry_out` (§9.3), and the `run-probe` process |
| `guard.rs` | Nothing in the checks. One addition: the guard records the peer address its connection check approved and exposes it as `last_peer()`. The probe takes the address from there and from nowhere else |
| `destination.rs` | Plain http is refused in `parse_target` unless a `test-hooks` build asks for it (§3). Not needed by the probe, whose origin is `https` by type; it is the crate's half of "plain http is not supported" |
| `main.rs` | The `run-probe` sub-command, the probe's analogue of `run-job` |
| `supervisor.rs` | `execute_probe`: verifies the envelope, starts one probe process, and builds the result. At most `PARITY_EXECUTOR_MAX_PROBES` (default 4) probe processes at once, outside the run slots (`free_slots` does not count them); a hard kill at `timeout_ms` + 5 s, reported as `failure: "executor"`; the result's `probe_id`, `tenant_id`, `nonce`, `origin` and `challenge_id` are **copied from the verified probe by the supervisor**, never taken from what the probe process printed (as `tenant_id` is for a run). Output that is not exactly four mutually consistent facts is `executor` |
| `control.rs` | `capabilities: ["probe"]` in the poll; `probes` in the poll response; each probe envelope goes to `execute_probe`, a refusal to the existing rejection path; `/v1/executor/probe-results`, queued and retried like a run's result; log lines `probe_finished` and `probe_rejected` with the probe id, tenant and failure class, and **never** the digest or anything of the response |
| `settings.rs`, `.env.example` | `PARITY_EXECUTOR_MAX_PROBES` |
| `apps/web/tests/fixtures/executor/generator` | Emits a probe payload, its signature, two signed probe results and the probe-result request into `vectors.json`, so that `managed-wire.test.ts` pins the TypeScript bytes against the crate's, as it does for jobs |

### 9.3 What the probe process does, and the checks it passes through

The probe process is started by the supervisor with an **empty environment**. On standard input it
is given the signed envelope and the pinned dispatch public keys, and **it verifies the envelope
again** before doing anything (it holds no private key, no sealing key and no credential); on
standard output it prints one JSON line, the four facts. In a `test-hooks` build it reads the same
test variables as `run-job`; a production build ignores them (the production-build check, §6).

The request is sent through **`GuardedTransport`, unmodified, constructed exactly as for a run**,
so that verification and comparison requests cannot diverge:

1. **Authorisation.** `Authorisation::new` with one destination, `{ scheme: https, host, port,
   verified_until: probe.expires_at }`. The probe is its own authorisation: one origin, until the
   probe expires. Everything `Authorisation::check` does therefore applies: scheme, no credentials
   in the URL, no address literal in any spelling, the name deny-list (`HostRules`, including the
   control plane's own host and the operator's additions), exact scheme + host + port, expiry on
   the request.
2. **URL.** Built here, not received: `https://{host}[:{port}]/.well-known/parity-challenge/{challenge_id}`,
   then passed through `parse_target` like any URL; what is sent is the parser's normalised form.
   `challenge_id` was checked to be 32 hex digits, so it cannot carry a path, a query or a dot.
3. **Limits.** One request (`max_requests: 1`), `max_response_bytes` and
   `max_total_response_bytes` of `max_body_bytes`, `concurrency: 1`, the request timeout and the
   duration both `timeout_ms`, `allow_mutations: false`, no connection retry. One request: no
   second attempt, on this address or another.
4. **Request.** `GET`, no body. Headers: `User-Agent: parity-verification/1 (+https://parity.x1991labs.com; destination ownership check)`,
   `Accept: text/plain`, `x-parity-run: probe:<probe_id>`. No `Authorization`, no cookie, no
   header from the probe (it has none). `Host` is the URL's host (the guard refuses anything else).
5. **Resolution and connection.** `GuardResolver`: one lookup with a trailing dot; every answer
   checked by `NetPolicy` (the built-in blocks and `PARITY_EXECUTOR_DENY_CIDRS`); one refused
   address refuses the whole answer; the client connects only to an address it was handed, with
   the host name for SNI and certificate verification against the public roots; when the response
   headers arrive the peer address is checked against the validated set. No proxy from the
   environment. **No redirect is followed.**
6. **Response.** The body is read up to the cap while streaming (the engine transport's cap).
   Status 3xx → `redirect`; not 200 → `http_status`; `Content-Type` not `text/plain`
   (case-insensitive, parameters allowed) → `content_type`; body over the cap → `body_too_large`.
7. **Comparison.** ASCII whitespace (TAB, LF, FF, CR, SPACE) is stripped from both ends of the
   body; SHA-256 of what is left is compared with the 32 bytes of `expected_body_sha256` by
   `subtle::ConstantTimeEq`. Equal → `matched: true`. The body, its length and its digest end
   there and are not returned or logged.
8. **Report.** The four facts. `address` is `GuardedTransport::last_peer()`.

### 9.4 Tests

All in `crates/parity-executor`, with the scripted resolver and loopback TLS servers the other
tests use. Executed on 29 November 2026 (§6 for the counts).

| What | Test |
|---|---|
| The address in the result is the peer the server saw; SNI and `Host` are the name | `probe::a_probe_reaches_the_validated_address_and_reports_it` |
| DNS rebinding: the canary records no connection | `probe::dns_rebinding_public_first_then_private_never_reaches_the_private_address`, `probe::dns_rebinding_over_ipv6_never_reaches_the_private_ipv4_address`, `probe::dns_rebinding_private_first_is_refused_and_proves_nothing_about_the_token`; over TLS in all of them, since a probe is `https` only |
| Every forbidden range, and a mixed answer → `address_not_public`, no connection | `probe::a_name_resolving_to_each_forbidden_range_sends_nothing` |
| An address literal or a denied name → `destination_refused`, no lookup | `probe::an_address_literal_or_denied_name_is_refused` |
| A redirect is reported and never followed, including to a server that would answer with the token and to the metadata address | `probe::a_redirect_is_reported_and_never_followed` |
| Only `200`, `text/plain`, exactly the token (a trailing newline allowed) matches: other statuses, other content types, an echo of the path, a prefix, a suffix, another case, an empty body, a body over the cap, a body that never ends | `probe::only_200_text_plain_with_exactly_the_token_matches`; `lib probe::the_body_is_trimmed_of_ascii_whitespace_only_and_compared_by_digest`, `lib probe::only_text_plain_is_text_plain` |
| One request, never a second | `probe::one_request_and_no_more` |
| Slow or silent → `timeout`; a bad certificate → `tls` | `probe::a_slow_or_silent_server_times_out`, `probe::a_bad_certificate_is_tls` |
| No credential, no cookie, no proxy | `probe::the_request_carries_no_credentials`; `executor::the_probe_process_starts_with_an_empty_environment_and_is_given_no_key` |
| An expired probe sends nothing | `probe::a_probe_that_has_expired_sends_nothing_and_blames_nobody` |
| The URL is built from the origin and the challenge and nothing else | `lib probe::the_url_is_built_from_the_origin_and_the_challenge_and_nothing_else` |
| A probe is not a job; no field for a credential, a header or a path; forged, expired, future-dated, replayed and misaddressed probes start nothing; one replay memory with jobs | `lib job::a_probe_is_not_a_job`, `lib job::a_probe_has_no_field_for_a_credential_a_header_or_a_path`, `lib job::a_probe_must_be_https_with_a_hex_challenge_and_digest`, `lib job::forged_expired_future_replayed_and_misaddressed_probes_are_refused`, `lib job::probes_and_jobs_share_one_replay_memory`; through the supervisor, `executor::forged_replayed_expired_and_misdirected_probes_start_nothing` |
| The result has exactly the twelve fields, and nothing of the response | `executor::a_signed_probe_runs_in_its_own_process_and_returns_exactly_the_specified_fields`; `lib probe::the_facts_have_exactly_four_fields` |
| Nothing a probe process prints can change the tenant, origin or challenge of its result; contradictory facts are `executor` | `executor::nothing_a_probe_process_prints_can_change_the_tenant_origin_or_challenge_of_its_result`; `lib probe::facts_that_contradict_each_other_are_not_consistent` |
| A probe process that hangs is killed | `executor::a_probe_process_that_hangs_is_killed_and_the_failure_is_the_executors` |
| Through the real process: forbidden addresses, redirects, wrong tokens | `executor::probes_through_the_real_process_refuse_forbidden_addresses_redirects_and_wrong_tokens` |
| A probe arrives in a poll and its result leaves signed; nothing of the response is in the result or the log | `polling::a_probe_arrives_in_a_poll_and_its_result_leaves_signed` |
| A probe takes no run slot | `polling::a_probe_takes_no_run_slot` |
| A production build ignores the test variables in `run-probe` too | `executor::a_production_build_has_no_test_hooks` (ignored by default; §6) |
| The bytes, against the control plane's | `apps/web/tests/managed-wire.test.ts`, "a verification probe" (5 tests) |
| With the real binary and the control plane's routes: two destinations verified by the token it fetched, then a run to them; a wrong token, a redirect, a private address and IPv6 loopback verify nothing; the control plane's own examination of the reported address; a probe signed by a key the binary does not trust | `apps/web/tests/managed-e2e.test.ts`, "verification probes carried out by the real executor" (4 tests) |

Two of these were unreliable or wrong when first written and were corrected on 29 November: the
two `executor::` tests that examine a serialised result searched its text for the digits of a
status code (`"404"`, `"418"`), which a random hexadecimal nonce or an ephemeral port number
contains by chance (three failures in sixty runs, each a nonce containing `404`). They now compare
the whole result with the value it must have, member by member, which is also the stronger
assertion (fifty runs, no failure).

### 9.5 Where what was built differs from what was specified on 28 November

All small; none changes the wire format.

1. The supervisor's function is `execute_probe`, not `start_probe`.
2. The probe process is given the **signed envelope and the dispatch public keys and verifies the
   envelope again**, instead of "the verified probe as JSON". Stricter: a supervisor defect cannot
   hand the process a probe nobody signed. It still holds no private key.
3. There is no `probe_started` log line; `probe_finished` and `probe_rejected` only.
4. `connect` and `timeout` can carry the approved peer address with `answered: false` (the
   specification said `null` whenever no response was received). A connection was approved and
   then failed. The control plane accepts it: it checks `answered` against the failure class.
5. A body over the cap is detected by the transport before the status is examined, so an oversize
   answer with a status other than 200 is `body_too_large`, not `http_status`. Both are definite
   failures and mean the same to the control plane.
6. The specification's `probe::nothing_of_the_response_is_in_the_result_or_the_log` is not a test
   of its own name; the check is inside
   `polling::a_probe_arrives_in_a_poll_and_its_result_leaves_signed` and the two `executor::`
   tests named above.
7. **The owner has not reviewed the probe protocol as such.** The decision was to implement it
   ("Approve implementing the executor-side verification probe now."); the specification's own
   row 26 had asked for a review before both sides were pinned to it. Both sides are now pinned to
   it by the vector test. Recorded as open in `MANAGED_EXECUTION.md` §14.

### 9.6 Not part of it

Discovery as a job kind. A DNS-TXT probe: the owner decided on 29 November 2026 that the TXT
lookup stays in the control plane (§10). Any change to how runs are dispatched.

## 10. The owner's decisions of 29 November 2026, and where each is in the crate

Quoted from the owner's message of 29 November 2026, 00:05 UTC ("Acceptance round 1 — decisions
and next steps", sections "Managed execution" and "Managed execution billing"). The control
plane's half of each is in `MANAGED_EXECUTION.md` §14 and §16.

| The owner's words | In this crate | Proven locally by | Not verified |
|---|---|---|---|
| "Approve implementing the executor-side verification probe now." | §9 | §9.4 | A real host, real DNS, a deployed executor |
| "Approve eight-hour authorization for exact-origin HTTPS token verification on shared-platform hostnames." "Reverification and expiration must be enforced. Authorization must never extend to parent domains, sibling deployments or subdomains." | The number is the control plane's. The crate enforces the `verified_until` it is given, for the exact scheme, host and port | `lib destination::*` (exact scope); the tests of the next row | — |
| "Check authorization expiry before admitting a run and enforce it during execution." | Before: `Authorisation::new` refuses the job (`verification_expired`). During: `Authorisation::check` on every request, `guard.rs::refuse` ends the run on the first such refusal, and a watchdog in `child.rs` ends it at the moment itself (`destination.rs::authorised_until`, the earliest of the destinations), whether or not a request is being made. The result is `limit_exceeded` with `limit: "verification_expired"`, a partial report, `fault: none`, billable for the time used | `executor::an_expired_verification_refuses_the_job`; `executor::a_verification_that_expires_during_a_run_ends_the_run_promptly_and_bills_the_time_used`; `lib destination::the_authorisation_ends_with_the_first_destination_to_expire`, `lib destination::an_expired_verification_refuses_the_job_and_later_requests`; with the real binary, `managed-e2e.test.ts`, "an eight-hour authorisation that runs out during a run…" | Clock agreement between a deployed control plane and executor beyond the 60 s the protocol tolerates |
| "Destination ownership verification does not replace connection-time destination safety checks." | A probe passes every connection-time check a run's request does (§9.3), and a verified destination's requests pass them again on every connection (§3). Verification adds an entry to the signed list; it removes no check | `probe::dns_rebinding_*`, `probe::a_name_resolving_to_each_forbidden_range_sends_nothing`; `executor::a_verified_host_whose_dns_now_points_at_a_private_address_sends_nothing` | From a real network |
| "Keep DNS TXT verification in the control plane, provided it uses the fixed trusted resolver, validates query inputs and never connects to addresses returned by DNS." | Nothing: there is no DNS-TXT probe (§9.6). The conditions are the control plane's | `apps/web/tests/managed-dns.test.ts` (10 tests) | Against a real resolver: no DNS query has ever been sent to one |
| "All customer-directed HTTP requests, including discovery and verification, must pass through the hardened executor boundary." | §3, "One boundary": a run's requests and a probe's go through `GuardedTransport`, which is constructed in two places in the crate (`child.rs` for a run, `probe.rs` for a probe) and is the crate's only `Transport`. Discovery does not exist | The tests of §6.1 and §9.4; on the control plane's side `managed-boundary.test.ts` (8 tests) | A deployed Worker; a dependency that opens a connection of its own |
| "Credential preflight is mandatory for managed comparisons." | `child.rs::prepare` refuses a plan with `execution.preflight: false` (`preflight_disabled`), after parsing it with the engine's own parser; nothing is sent. **This makes the setting mandatory, not the check**: a plan with no read the check can use is run with the check asking nothing, and the result says so (§5; `credential_check_can_ask`) | The two "Mandatory credential preflight" rows of §6.1 | Whether "mandatory" means such a plan must be refused: the owner's decision (`MANAGED_EXECUTION.md` §14, row 30) |
| "Count its execution time toward actual per-second runner usage. Do not introduce a separate per-request fee." | The preflight runs inside the run process, whose life is `usage.runner_ms`. A result has no price and no per-request quantity that is priced: `usage.requests` is a count | `executor::the_time_limit_covers_the_preflight_too`, `executor::credentials_an_environment_rejects_stop_the_run_before_any_scenario_and_only_that_time_is_billed` | — |
| "Do not charge customers for destination ownership verification, queue time or infrastructure failures attributable to x1991 Labs." | A probe result has no usage and no `billable`. `usage.queued_ms` is separate from `usage.runner_ms`. `fault: executor` is never `billable` | `executor::time_spent_waiting_for_a_slot_is_not_runner_time`, `executor::a_run_process_that_dies_is_the_executors_fault_and_is_not_billed`, `polling::losing_the_control_plane_cancels_the_run_and_the_result_is_delivered_when_it_returns` | — |
| "Customer-caused configuration failures should terminate promptly, with clear diagnostics and accurate usage accounting." | Rejected credentials, where the plan has a read the check can use: the engine stops after its check; the run is `completed`, billable, with the engine's report. A plan the executor cannot run (`preflight_disabled`, an unauthorised host, an invalid plan): refused before anything is sent, not billable, with the reason. An authorisation that ends: the row above. **Not met for a plan that gives the check nothing to ask**: rejected credentials do not end such a run promptly; every scenario is sent and billed, and the diagnostic comes with the result (`credential_check: "nothing_to_ask"`) | The tests named in the rows above; `executor::a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so` shows the unmet case | The engine's diagnostic for real APIs |
| "Enforce spending reservations and hard spending limits across preflight and execution." | Reservations and spending limits are the control plane's. The crate's part: `max_duration_ms`, from which the reservation is sized, starts with the run process and so covers the preflight | `executor::the_time_limit_covers_the_preflight_too` | — |

**What a managed run does when the check establishes nothing** (credentials neither accepted nor
rejected). The owner's words on the engine's check, same message: "A successful public request
must not be treated as proof that configured credentials work." "Do not introduce false
authentication failures for mixed public/private APIs." "If credential validity cannot be
established within the six-request limit, communicate the uncertainty rather than fabricating a
successful preflight." So: the run is **not stopped** (stopping would be a false authentication
failure for an API whose operations answer anyone), it is **billed like any run**, and it is
**not shown as a successful check**: the control plane records `not_established` for that
environment, with the engine's message, on the run (`credential_check`), and records nothing at
all when the engine's report states nothing. The executor's part is to leave what the report says
about the check as the engine wrote it, which it does (the reduction to the level the job asked
for does not touch `preflight` or `credentials`). That this is the right behaviour for a mandatory preflight (rather than
stopping the run) is a choice made while implementing; it is listed for the owner in
`MANAGED_EXECUTION.md` §14 (row 29).

**What a managed run does when the check has nothing to ask** (no scenario of the plan is a read
the check can use; §5). The same three sentences of the owner's apply, and so does "Credential
preflight is mandatory for managed comparisons." The two pull apart here, and the owner has not
said which governs. Built meanwhile, on the same reasoning as above: the run is **not refused and
not stopped**, it is **billed like any run**, and it is **not shown as a successful check**: the
run process says `nothing_to_ask`, and the control plane records `not_checked` for both
environments with what the plan would need. Unlike the case above, this one costs the customer
something the owner's rule was written to prevent: with credentials an environment rejects, the
whole run is sent and billed before anyone is told. Refusing such a plan instead is a small change
in `prepare`. Listed for the owner in `MANAGED_EXECUTION.md` §14 (row 30).
