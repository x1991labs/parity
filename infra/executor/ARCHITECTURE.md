# Managed-execution executor: architecture and evidence

Status, 28 November 2026: **implemented and tested locally. Nothing is provisioned, deployed or
reachable.** The code is `crates/parity-executor`. The control-plane side of the protocol below is
implemented too, locally and gated off, in `apps/web/src/server/managed/` (§8); the two were run
against each other on one machine (`apps/web/tests/managed-e2e.test.ts`). Everything below that says "proven" names a
test that was executed on a developer machine (macOS, loopback only). Everything that needs a real
host, a real network or the control plane is listed as **not verified** and stays that way until
it has a recorded result.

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
```

| Module | What it is |
|---|---|
| `netpolicy.rs` | Which addresses may be connected to. IPv4 outside every special-purpose block; IPv6 inside `2000::/3` and outside the special blocks carved from it; plus the operator's own blocks |
| `destination.rs` | Which URLs may be requested: scheme, no credentials, no address literal in any spelling, name deny-list, exact scheme + host + port on the signed list, unexpired, the right environment |
| `resolve.rs` | The HTTP client's resolver. Resolves, validates every answer, returns only what it validated |
| `guard.rs` | `GuardedTransport`, the engine's only transport: the checks above, the budget, the peer-address check on every response, no redirect following, no proxy |
| `limits.rs` | Per-run limits and their accounting |
| `job.rs` | Envelopes, Ed25519 verification, replay protection, sealed credentials |
| `child.rs` | The run process: plan checks, the engine, the result |
| `supervisor.rs` | One process per run, cancellation, deadlines, runner time, the result's tenant |
| `control.rs` | The outbound poll loop |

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
bytes. Contexts: `parity-executor/job/v1`, `…/cancel/v1`, `…/result/v1`, `…/request/v1`. A signed
cancellation therefore cannot be presented as a job, and nothing depends on JSON canonicalisation.

| Endpoint (executor → control plane, POST) | Body | Response |
|---|---|---|
| `/v1/executor/poll` | `executor_id, sent_at, nonce, free_slots, active[], wait_s, version` | `200 { jobs: [envelope], cancels: [envelope] }` or `204` |
| `/v1/executor/progress` | `executor_id, sent_at, nonce, job_id, tenant_id, completed, total` | `2xx` (best effort, at most two a second per job) |
| `/v1/executor/results` | A result envelope: `{kind: "result", …}` or `{kind: "rejection", …}` | `2xx`, retried otherwise |

Headers on every request: `x-parity-executor`, `x-parity-key-id`, `x-parity-signature` (over
`"POST <path>\n" + body`).

A job (`job.rs::Job`): `version, job_id, tenant_id, executor_id, issued_at, expires_at, nonce,
destinations[], limits, allow_mutations, plan { config, files }, sealed_credentials`.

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
Expiry is checked on every request, so a verification that lapses mid-run stops the run's
requests. Verifying that a workspace controls a host (DNS TXT or well-known HTTP token, §5.1 of the
specification) is the control plane's job (`apps/web/src/server/managed/verification.ts`, tested
locally, never against real DNS); the executor enforces what the signed list says.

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

## 6. What is proven locally, and what is not

Commands (from the repository root, after `export PATH="$HOME/.cargo/bin:$PATH"`):

```bash
cargo test -p parity-executor                 # 107 tests; one more is run on purpose, below
cargo test --workspace
cargo build -p parity-executor --target-dir target/prod-check
PARITY_EXECUTOR_PROD_BIN=$PWD/target/prod-check/debug/parity-executor \
  cargo test -p parity-executor --test executor -- --ignored a_production_build
```

The tests reach servers on loopback through a feature, `test-hooks`, that lets a test build treat
named loopback addresses as public and script the resolver. `parity-executor self-check` fails on
such a build, the service unit runs it before starting, and the last command above shows that a
build without the feature ignores the hooks. Test names below are `file::name`; `lib` is the unit
tests under `src/`.

### 6.1 The owner's requirements

| Requirement | Proven locally by | Not verified |
|---|---|---|
| Authorised destinations | `lib destination::*` (13 tests), `guard::requests_outside_the_authorised_scope_are_not_sent`, `guard::a_verification_that_expires_during_a_run_stops_requests`, `executor::a_tenant_cannot_target_a_host_its_job_does_not_list`, `executor::an_expired_verification_refuses_the_job` | Host verification itself is built and tested with a local resolver and probe (`apps/web/tests/managed-verification.test.ts`, 36 tests); **never against real DNS or a real host** |
| Connection-time validation and IP enforcement | `guard::a_request_goes_to_the_validated_address_with_the_original_host_name`, `guard::a_public_name_resolving_to_each_forbidden_range_sends_nothing`, `guard::an_address_literal_bypasses_no_check_because_it_is_never_sent`, `guard::https_connects_to_the_validated_address_and_speaks_tls_for_the_original_name`, `lib netpolicy::*`, `lib resolve::*` | Against real DNS and real routable private ranges on a host |
| DNS rebinding | `guard::dns_rebinding_public_first_then_private_never_reaches_the_private_address`, `…_over_ipv6_never_reaches_the_private_ipv4_address`, `…_private_first_is_refused_and_a_later_public_answer_is_used`, `…_over_https_never_reaches_the_private_address`, `guard::a_name_with_a_public_and_a_private_address_is_refused_whole`, `executor::dns_rebinding_through_the_whole_executor_never_reaches_the_private_address` | With an authoritative DNS server at TTL 0 on the internet (the fixture of §5.6) |
| Redirect validation | `guard::a_redirect_to_a_private_address_is_returned_as_a_response_and_not_followed`, `guard::a_redirect_within_the_same_origin_can_be_requested_and_is_checked_again`, `executor::a_redirect_to_the_metadata_address_is_compared_and_never_followed` | — |
| Network isolation | `polling::…_with_no_listening_socket`; `guard::proxy_settings_in_the_environment_are_ignored` | The host firewall, the cgroup filter and the VPC rules: design only (`nftables.conf`, `parity-executor.service`) |
| Restricted outbound traffic | In code: all of the above | Below the code: design only. **Not verified** |
| Per-run credential isolation | `executor::credentials_reach_only_their_own_host_and_appear_nowhere_else` (job on the wire, process arguments and environments, run directory, result and report), `executor::the_run_process_starts_with_an_empty_environment`, `guard::one_environments_requests_and_credentials_never_reach_the_other`, `lib job::credentials_*`, `executor::a_job_whose_credentials_were_sealed_for_another_job_is_refused`, the log assertions in `polling::jobs_arrive…` | Logs on a real host and in Cloudflare; swap and core dumps; the separate run user |
| Signed and authenticated dispatch | `lib job::*` (13 tests), `executor::forged_replayed_and_misaddressed_jobs_start_nothing`, the `polling` tests | The control plane's side exists and the two were run together locally (`apps/web/tests/managed-wire.test.ts` for the bytes, `managed-e2e.test.ts` for the real binary). On two real hosts: not verified |
| Resource and spending limits | `executor::the_time_limit_…`, `…the_request_limit_…`, `…a_plan_over_the_scenario_limit_…`, `…an_oversized_response_…`, `…a_job_cannot_ask_for_more_than_the_executor_allows`, `guard::no_more_requests_are_in_flight_than_the_concurrency_limit`, `guard::an_oversized_response_is_refused_and_the_total_limit_stops_the_run`, `guard::a_slow_response_times_out`, `lib limits::*`, `lib child::the_plan_cannot_raise_its_own_limits_or_allow_its_own_writes` | Runs at once and per day per workspace, the deployment's daily ceiling and the kill switch are built on the control plane and tested locally. **Per-host request limits across workspaces are not built.** Memory and CPU ceilings: unit file, design only |
| Cancellation | `executor::a_signed_cancellation_stops_the_run_and_returns_a_partial_report`, `…a_cancellation_that_arrives_before_its_job_…`, `…a_run_process_that_ignores_cancellation_is_killed_after_the_grace_period`, `…a_run_process_that_overruns_its_deadline_is_killed`, `polling::a_cancellation_is_delivered…`, `polling::losing_the_control_plane…`, `polling::stopping_the_service…` | — |
| Strict tenant isolation | `executor::two_tenants_running_at_once_share_nothing`, `…nothing_a_run_process_prints_can_change_the_tenant_of_its_result`, `…a_tenant_cannot_target_a_host_its_job_does_not_list`, `lib child::a_plan_cannot_name_files_outside_the_job` | Kernel-level separation between run processes (separate user, cgroups) |
| Runner time and billing | `executor::time_spent_waiting_for_a_slot_is_not_runner_time`, `…the_time_limit_stops_the_run_names_itself_and_bills_only_the_time_used`, `…a_run_process_that_dies_is_the_executors_fault_and_is_not_billed` | Metering from `usage.runner_ms` into the ledger is built and tested locally, including with this binary (`managed-e2e.test.ts`). Invoicing is not built |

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
| G2 Destination safety | The code layer: every range by name and by redirect fails (§6.1) | From the deployed VM: firewall alone with the code check disabled, code alone with the firewall disabled |
| G2b Connection-time enforcement | Proven in code, IPv4, IPv6, HTTPS, first requests and after redirects (§6.1) | The same from a real network with a real rebinding DNS server |
| G3 Authorisation | All four cases refused: unverified host, expired verification, another workspace's host, a verified host now resolving privately (`executor::a_verified_host_whose_dns_now_points_at_a_private_address_sends_nothing`) | The verification flow exists (specification §5.1, §12); what is missing is real DNS and a real host |
| G4 Credentials | The executor's part (§6.1) | Queue messages, Workflow parameters, API responses, analytics; a traced run on the real host |
| G5 Limits | Every limit the executor owns | The control plane's limits and kill switch exist and are tested locally (specification §12, G5); per-host limits across workspaces do not |
| G6 Cancellation | Proven (§6.1) | — beyond the control plane's own cancel endpoint |
| G7 Abuse | A refused request sends nothing and resolves nothing for an unlisted host | Bounds on verification probes exist (specification §12, G7); discovery does not exist |
| G8 Cost | Not measured | A week of synthetic load |
| G9 Mutation | The executor sends writes only when the signed job says so: `guard::writing_methods_are_sent_only_when_the_job_allows_them`, `lib child::the_plan_cannot_raise_its_own_limits_or_allow_its_own_writes` | The three authorisations of §6, which decide what the control plane signs |

### 6.4 Never executed anywhere

- `nftables.conf` and `parity-executor.service`: written, not loaded, not syntax-checked.
- Running run processes as a separate user (`PARITY_EXECUTOR_RUN_UID`): compiled, never exercised.
- Linux as a whole: every test ran on macOS. The code has no macOS-specific path, but that is a
  statement about the code, not a test.
- The system resolver path (`SystemLookup`) against real names, beyond one lookup of a name that
  does not exist in the production-build check.
- The MSRV: `cargo clippy` checks API use against `rust-version = 1.80`, but the crate was only
  compiled with the installed toolchain.
- Load: nothing was measured beyond single runs.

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
    time used; a cancellation caused by a lost control plane or a shutdown is not. **Owner decision.**
12. **Clocks.** Jobs are refused when dated more than 60 s ahead, when expired, or when issued
    before the executor started. The control plane must sign at hand-out and its clock must be
    within a minute of the executor's. How the control plane does it: §8, point 4.
13. **The `active` list in a poll lags by one poll**: a job handed out in one response appears as
    active from the poll after next. The control plane should rely on its own lease, not on this.

## 8. The control plane's side, and what it found in the protocol

Implemented in `apps/web/src/server/managed/` (`wire.ts`, `executor.ts`, `runs.ts`), locally, gated
off. The specification's §16 describes it; this section is about the wire.

**Byte-level compatibility.** `apps/web/tests/fixtures/executor/vectors.json` was generated once by
a small program that links this crate unchanged (`…/generator`, not a workspace member). The
TypeScript side reproduces the crate's job payload, key ids and signatures byte for byte, verifies
the crate's signed requests and results, and opens a box the crate sealed
(`apps/web/tests/managed-wire.test.ts`, 14 tests). In the other direction, the crate's own
`JobVerifier` admits a job signed in TypeScript and opens a box sealed in TypeScript
(`generator check`), and the real binary does the same in `managed-e2e.test.ts`. Pure JavaScript
(`@noble/curves`, `@noble/ciphers`, `@noble/hashes`); no native module, no WebCrypto algorithm.

**Paths.** The executor signs `/v1/executor/poll`. The application serves it at
`/api/v1/executor/poll`, so `PARITY_EXECUTOR_CONTROL_URL` ends in `/api` and the control plane
verifies the signature over the protocol path, not over its own route path.

Nothing in the crate was changed. These are the places where the protocol, as it is, pushes work
or risk onto the control plane, or cannot do what the specification asks. Each would be a change to
`crates/parity-executor`; none was made.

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
6. **The job has no field for how much of the responses to return.** The specification's default
   is "differences and metadata, not full bodies" (§9, decision 6); reducing a report is the
   engine's job; the executor returns the full report. *Needed:* a `share` field in the job
   (`full` / `differences` / `outline`), applied by the engine before the result leaves.
7. **There is no job kind for a verification probe.** The well-known HTTP check is made by the
   control plane's `fetch`, which cannot connect to the address it validated (specification §5.1,
   residual risk). The executor can. *Needed, if the owner wants that gap closed:* a probe job
   (one GET, fixed path, tiny body, no credentials) with its own result kind.
8. **`billable` is the executor's opinion of a cancellation it cannot classify.** A signed
   cancellation always reads as "requested" (`fault: none`, billable), whether the customer or
   the operator's kill switch asked for it. The control plane remembers who asked and does not
   bill an operator's cancellation. No change needed; a `reason` in the cancellation would let
   the result say it.
9. **A rejection names a dispatch only by the SHA-256 of the payload text**, and the control plane
   stores that hash at hand-out to find the run. It works. `replayed` rejections are ignored (the
   job is already running); every other rejection fails the run as ours.
