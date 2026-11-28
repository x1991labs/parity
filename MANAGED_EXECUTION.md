# Managed cloud execution — specification for review

Status: **draft for owner review, 28 November 2026. Nothing in this document is implemented.**
Implementation starts only after this is approved; public availability is gated separately (§12).

Managed execution lets a signed-in person compare two API environments from the browser, with
nothing installed. Parity's servers send the requests. That is the product's most valuable
capability and its most dangerous one: a service that sends HTTP requests to addresses its users
supply is, by construction, a tool for reaching things those users should not reach. This
specification is written security-first for that reason.

Evidence labels used below: **[CF-doc]** stated in Cloudflare's documentation as read on
28 November 2026; **[unverified]** the documentation is silent, so it must be tested before it is
relied on; **[decision]** a choice made here that the owner may overrule.

---

## 1. What the user does

```
Sign in  →  two API URLs  →  discover or import requests  →  review and authorise  →  run  →  differences
```

Requirements, from the owner's brief:

- **60–120 seconds to a first meaningful comparison** for a developer with two accessible,
  authorised environments.
- Onboarding **is** the product. No organisation to create, no project to name, no token,
  no plan to pick, no configuration file, no tour. A personal workspace and a project named
  after the baseline's host are created silently on first use.
- OpenAPI is optional. A pasted cURL command, a HAR file, a Postman collection, a discovered
  description and a hand-entered request are equal entry points into the same screen.
- Defaults do the work. Authentication, comparison rules, state preparation and workflows are
  disclosed when they are needed, not before.
- Saved projects, GitHub integration, scheduled comparisons and paid features are introduced
  *after* the first result, in context.
- None of this may cost authorisation, security, correctness or meaningful coverage.

### 1.1 The screens

| Step | What is on screen | What happens underneath |
|---|---|---|
| Two URLs | Two fields: baseline, candidate. Nothing else | Syntax and destination checks (§5). A host that is not yet verified shows the verification step inline |
| Requests | One box: "Paste a cURL command, drop a HAR, Postman or OpenAPI file" and a *Discover* action; a single-request editor beneath | The same importers as the CLI (`sources/import.rs`, `sources/discover.rs`), compiled into the service. Discovery probes the conventional description addresses on the **verified** baseline only |
| Review | The scenarios, as a list: method, path, what it does. Mutating ones are visibly separate and **off** | Nothing has been sent yet except verification and discovery probes |
| Authorise and run | One button. Credentials, if the API needs them, are entered here | Run is queued; progress streams back |
| Differences | The existing run view, unchanged | The result is an ordinary `parity.report/v1` report |

The run view, the diff, review and classification already exist. Managed execution adds the
first four steps and an executor; it does not add a second results model.

### 1.2 What counts as "meaningful"

A first result is meaningful when at least one scenario **matched on a successful response or
showed a difference**. A run where everything matched on errors is reported as such
(the existing `matched` breakdown) and does not count. Onboarding is measured on that basis (§11).

---

## 2. Non-negotiable properties

1. **Same engine, same verdicts.** Local, CI and cloud runs produce the same report for the same
   inputs. One comparison implementation; no reimplementation in TypeScript.
2. **No request leaves for a destination the workspace has not proved it controls.**
3. **Never private infrastructure.** Not RFC 1918, not loopback, not link-local, not cloud
   metadata, not carrier-grade NAT, not Cloudflare's own addresses, not Parity's own services.
4. **Read-only by default.** Mutating requests need an explicit, per-environment authorisation
   that only makes sense for disposable test environments.
5. **Bounded.** Every run has hard limits on requests, time, bytes and concurrency; every
   workspace and the whole deployment have budgets; there is a kill switch.
6. **Credentials are write-only.** Never returned to a browser, never logged, never in a report,
   never visible to another tenant.
7. **No AI in the verdict.** Unchanged from the rest of the product.

Where the Cloudflare runtime cannot guarantee property 2 or 3, the requirement stands and the
architecture changes (§6). The requirement is not weakened to fit the platform.

---

## 3. Architecture

Cloudflare-first, on the services the hosted workspace already uses.

```
Browser ──HTTPS──▶ Workspace Worker (existing app: auth, tenancy, entitlements)
                       │  create run (validated plan, no secrets in the payload)
                       ▼
                   Queue  ──▶  Run Workflow (one instance per run; durable steps)
                                   │  each step: a bounded batch of scenarios
                                   ▼
                              Executor (the comparison engine, §4)
                                   │  outbound requests ONLY through the Egress Guard (§5)
                                   ▼
                              baseline / candidate
                                   │
              Run Durable Object ◀─┘  progress, cancellation flag, live WebSocket
                                   │
                              R2 (encrypted artifacts) + Postgres (run, scenarios)  ◀── same ingestion path as a CLI upload
```

| Concern | Component | Why |
|---|---|---|
| Admission, back-pressure | Queue | A burst cannot start unbounded concurrent runs; a dead-letter queue catches poison runs. Messages are capped at 128 KB **[CF-doc]**, so the queue carries a run id, never the scenarios |
| Durable, resumable execution | Workflow, one per run | Steps are retried and persisted; no per-step wall-clock cap; 10,000 steps by default on the paid plan **[CF-doc]**. A run is a sequence of steps, each executing a batch |
| Live progress and cancellation | Durable Object per run, hibernating WebSocket | The browser subscribes; the object holds counts and a cancel flag the executor checks before every request. Hibernation keeps idle cost near zero **[CF-doc]** |
| Results | R2 + Postgres via the existing ingestion code | One stored form for local, CI and cloud runs; history, review, retention and deletion already work on it |
| Scheduling (later) | Cron Trigger → Queue | Same path as a manual run, started by the scheduler |

Limits that shape the design **[CF-doc]**: 128 MB memory per isolate; six simultaneous outbound
connections waiting for headers; 10,000 subrequests per invocation by default on the paid plan,
with every redirect hop counted; no response-body size limit enforced by the platform, so the
executor enforces its own.

### 3.1 A run, step by step

1. **Plan.** The Workspace Worker validates the request, resolves entitlements and limits,
   re-checks destination verification (§5.1), and writes a `run` row in state `queued` with the
   frozen scenario set and limits. Secrets are referenced by id, not copied.
2. **Admit.** A queue consumer starts the Workflow if the workspace is under its concurrency and
   budget; otherwise the run waits or is refused with the limit named.
3. **Prepare.** Destination checks again (DNS may have changed). If the environment is authorised
   for it, `state.reset` / `seed` / `verify` run exactly as in the CLI. A state mismatch ends the
   run as "starting state differs", as it does locally.
4. **Execute.** Scenarios in batches. Before each request: cancel flag, budget, deadline. Each
   response is size-capped while streaming.
5. **Finish.** The report is assembled by the engine, redacted, stored through ingestion.
   Counters are settled. The Durable Object announces completion and can be evicted.
6. **Cancel / time out.** The flag stops new requests; teardown for already-created resources
   still runs within a short grace period; the partial report is stored and marked cancelled.

---

## 4. One engine: Rust to WebAssembly

The requirement is identical semantics, which means the same code. Two ways to get there:

| Option | How | Assessment |
|---|---|---|
| **A. Compile the engine to WebAssembly and run it in the Worker** | Split the engine into a pure core (configuration, scenario model, importers, generation, comparison, redaction, report, rendering, the run loop) and thin hosts. The core talks to the world through two traits: an HTTP transport (already a trait) and a small runtime trait for sleeping and deadlines. Native host: reqwest + tokio. Worker host: `fetch` through the Egress Guard | Preferred. Threads are unavailable and there is no Tokio runtime in Workers, but `tokio::sync` primitives work **[CF-doc]**; the engine's concurrency is `futures` streams, which do not need threads. File access, shell commands (`state` commands) and signal handling live in the native host only. reqwest is not documented as working inside Workers, which is fine: the Worker host must use `fetch` anyway to control redirects **[CF-doc]** |
| **B. Run the native binary in Cloudflare Containers** | A container per run, internet disabled, outbound HTTP intercepted by a Worker | Fallback. Containers are generally available on the paid plan, default to no internet, and only intercepted traffic can leave **[CF-doc]**. No porting work, but slower cold start, higher cost, and the intercepted traffic still leaves through a Worker `fetch`, so it inherits the same destination questions |

**[decision]** Start with a time-boxed spike on option A. It passes when the conformance suite
(below) is green on the WebAssembly build and the compressed bundle starts within the Worker
start-up limit. If it does not pass, use option B without changing anything else in this document.

**Conformance suite.** The existing end-to-end scenarios and the three sample APIs
(`examples/shop-api`, `tests/fixtures/apis/*`) are run through the CLI and through the cloud
executor. Reports must be equal after removing run ids, timestamps and durations. This suite is a
release gate and runs in CI for both builds from then on.

What is deliberately **not** available in the cloud executor: `state` steps that are local
commands, file references, and anything else that assumes a local machine. They are rejected at
planning with a clear message, not silently skipped.

---

## 5. Destination security

### 5.1 Authorisation: prove control of the host

A workspace may only target a host it has verified, by one of:

- **DNS:** a TXT record `_parity-verification.<host>` containing a token unique to the workspace
  and host. Checked over DNS-over-HTTPS; this is the same pattern Cloudflare uses for custom
  hostnames **[CF-doc]**.
- **HTTP:** the token served at `https://<host>/.well-known/parity-verification/<token>`. This is
  the method for hosts on shared platforms where the user controls the application but not DNS.

Rules:

- Verification is for an exact host and port, belongs to one workspace, is recorded in the audit
  log with who did it, and expires. It is re-checked at least every 30 days and whenever the
  host's resolved addresses change class.
- The verification request itself is an outbound request to an unverified host, so it goes
  through the same guard with the strictest limits: one GET, no redirects, 64 KiB, 5 seconds.
- A TXT record proves control of DNS, not of the addresses the name later resolves to. That is
  why §5.2 applies on every request, not once.
- Third-party APIs (a payment provider, a CRM) cannot be verified and are **out of scope for
  managed execution** in this version. Comparing against services you do not control is a
  separate decision with its own abuse model.

### 5.2 The Egress Guard: every outbound request

A single module through which every request passes; no other code calls `fetch` on a customer URL.

| Layer | Rule |
|---|---|
| URL | `https` only. `http` only for a verified host that explicitly opted in. No credentials in the URL. No IP-address literals. Port 443 by default; other ports only as verified |
| Host name | Must equal a verified host of this workspace. Explicit deny-list regardless: `localhost`, single-label names, `.internal`, `.local`, `.localhost`, `.test`, cloud metadata names, Parity's own domains and Cloudflare's |
| Resolution | Resolve A and AAAA over DNS-over-HTTPS before the run and again whenever a batch starts. Refuse the host if **any** answer is loopback, private (RFC 1918), link-local including `169.254.169.254`, carrier-grade NAT `100.64.0.0/10`, unique-local or link-local IPv6, IPv4-mapped IPv6 of any of those, multicast, or reserved |
| Redirects | `redirect: "manual"` always. At most three hops. Each hop is re-validated in full and must stay on the same verified host. Credentials are never sent to a different host: by default a followed redirect forwards every header, `Authorization` included **[CF-doc]**, which is why following is never delegated to the platform |
| Platform | Compatibility flag `global_fetch_strictly_public`, so a request to a name in our own zone cannot reach our origin behind the front door **[CF-doc]** |
| Response | Headers and body size-capped while streaming (default 1 MiB per response, lower on the free plan). Per-request timeout. Content is treated as data: never executed, never rendered as HTML |
| Rate | Per host and per workspace token buckets; `429` and `Retry-After` are honoured and count against the run |
| Identity | A fixed `User-Agent` naming Parity and a contact address, and a run identifier header, so a target's operator can recognise and report traffic |

### 5.3 What Cloudflare does and does not guarantee

| Question | Finding |
|---|---|
| Can a Worker reach private networks with `fetch`? | The outbound proxy only allows requests "addressed to a public Internet service or to the Worker's zone's own origin server" **[CF-doc]**. There is **no published list** of blocked ranges and no documented behaviour for a public name that resolves to a private address **[unverified]** |
| Can we pin the connection to the address we validated? | **No.** A Worker cannot see or choose the address a `fetch` connects to. `resolveOverride` only works within our own zone. The raw socket API blocks Cloudflare, localhost and private addresses but documents no way to set the TLS server name, so "connect to a checked IP, then speak HTTPS for the original name" is not supported **[CF-doc]** |
| Consequence | Our DNS check and Cloudflare's connection are two separate resolutions. **A DNS-rebinding window cannot be closed on Workers alone** |
| Dedicated, allow-listable egress addresses? | Not for plain `fetch`. Policy-enforced egress through Gateway exists as a beta binding, and static addresses require an Enterprise Zero Trust plan **[CF-doc]** |
| A hard spending cap? | No. Spending limits exist for Workers and Durable Objects, are best-effort ("not an exact maximum bill"), and do not cover Workflows, Queues, R2 or Containers **[CF-doc]** |

### 5.4 What the rebinding gap means, precisely

With verified hosts, the party who could exploit rebinding is the workspace that controls the
host's DNS — an identified, signed-in, rate-limited account. What they could attempt:

- **Reach a private or internal address.** Blocked only if Cloudflare's outbound proxy refuses
  such destinations at connection time. The security model says it does; the exact ranges are
  undocumented. **This must be established by test, not assumed** (§12, gate G2).
- **Reach another public host through our egress.** Possible in principle. The attacker gains
  little they could not do from their own machine, but the traffic carries our name. Mitigated by
  read-only defaults, low rate limits, small response caps, our identifying headers, logging, and
  account termination.

### 5.5 Decision

**[decision]** Two stages, with an explicit rule for moving between them.

- **Stage 1 — Workers-native, restricted.** Verified public hosts only, read-only requests only,
  the full guard of §5.2. Ships **only if** gate G2 shows empirically that a Worker `fetch`
  cannot reach loopback, private, link-local, metadata or carrier-grade NAT addresses, including
  by redirect and by a public name that resolves to them. The residual risk — rebinding between
  public addresses by an accountable account — is accepted, stated in the security documentation,
  and monitored.
- **Stage 2 — hardened egress gateway.** A small, separately hosted proxy that does what the
  platform cannot: resolve once, validate the address, connect to *that* address with the original
  server name, and present stable egress addresses customers can allow-list. Required before any
  of: mutating or stateful runs, hosts that need allow-listing, or any G2 failure. It is paid
  infrastructure outside Cloudflare and **needs the owner's approval** before it is provisioned.

If G2 fails, Stage 1 does not ship in a weakened form. Managed execution waits for Stage 2.

---

## 6. Mutating and stateful execution

Off by default, at three levels:

1. **Product:** a managed run sends only GET and HEAD unless every condition below holds.
   Scenarios that would mutate are shown in review, greyed, with the reason.
2. **Environment:** an admin marks a verified environment as a *disposable test environment*,
   typing the host name to confirm. The marking is audited, belongs to that host, and can be
   revoked. It is never available for a host that was verified less than an hour ago
   **[decision]**, to blunt verification-then-abuse.
3. **Run:** the person starting the run confirms the count of writing requests each time.

Stateful runs also require a `state` configuration (reset or verify), because without it a
difference cannot be attributed to the code — the same rule as the CLI. Generated chaining, which
creates resources, is only used when mutation is authorised; otherwise generation falls back to
described examples and the result says how many scenarios were not exercised.

Mutating runs are Stage 2 only (§5.5).

---

## 7. Credentials

- Entered once in the run screen; sent over TLS to the Workspace Worker; never echoed back. The
  API returns only "set", the type, and when it was last changed.
- Stored with envelope encryption: a per-workspace data key encrypts the credential (AES-256-GCM,
  bound to workspace and environment id); a key-encryption key held as a Worker secret wraps the
  data key. Cloudflare's Secrets Store is account-level and capped at 100 secrets, so it cannot
  hold per-tenant credentials **[CF-doc]**; it is a candidate home for the key-encryption key.
- Decrypted only inside the executor, for the duration of a run. Registered with the redactor as
  literal secrets, so they are scrubbed from every string of the report as in the CLI.
- "Use for this run only" is offered and is the default for a first run **[decision]**: the
  credential is held encrypted with a short expiry and deleted when the run ends.
- Baseline and candidate credentials are separate and are only ever sent to their own verified
  host. A redirect never carries them elsewhere.
- Deleting an environment or a workspace deletes its credentials. Rotation of the
  key-encryption key re-wraps data keys; it does not require customers to re-enter anything.
- Never in logs, analytics, error reports, queue messages or Workflow parameters.

---

## 8. Limits, metering and spend

All limits are entitlements: values in configuration, enforced on the server, never only in the UI.
The numbers are starting points for review, not commitments.

| Limit | Free (proposed) | Paid (proposed) | Enforced by |
|---|---|---|---|
| Managed runs per day | 5 | 200 | Atomic counter, as for uploads today |
| Concurrent runs per workspace | 1 | 3 | Queue admission |
| Scenarios per run | 50 | 1,000 | Planner |
| Requests per run (both sides, replays included) | 500 | 10,000 | Executor budget |
| Run duration | 3 minutes | 15 minutes | Workflow deadline |
| Response size | 256 KiB | 1 MiB | Egress Guard |
| Requests per second per host | 5 | 20 | Token bucket |
| Scheduled comparisons | — | Yes | Scheduler |

Safeguards above the workspace:

- A deployment-wide daily budget for managed requests and a switch that stops new runs.
- Per-target-host limits across all workspaces, so one host cannot be flooded by many accounts.
- Our own metering is the control. Cloudflare's spending limits are an extra tripwire, not the
  mechanism, because they are best-effort and do not cover every product used here.
- Runs are metered (requests, bytes, CPU time, duration) per workspace, visible on the usage
  page that already exists.

**Cost per run [estimate].** A 100-scenario read-only run is roughly 300 outbound requests and
under a second of CPU. At published rates that is well under a tenth of a cent in Workers,
Workflows and Durable Objects charges combined. Free-tier managed execution is affordable at the
proposed limits; the cost risk is abuse, not legitimate use, which is what the limits are for.

---

## 9. Tenancy and data

- A run belongs to a workspace; every read and write is scoped by it, as in the existing code.
  The Durable Object id is derived from workspace and run, so a guessed run id cannot subscribe to
  another tenant's progress.
- The executor never holds two workspaces' data in one invocation.
- Stored results follow the existing rules: redacted by the engine, redacted again on ingestion,
  encrypted at rest, deleted by retention. Response bodies are stored only when the workspace has
  chosen to keep them; by default a managed run stores differences and metadata, not full bodies.
- Scenario content (imported requests) is customer data and is treated like reports.

---

## 10. Commercial model

From the owner's brief of 28 November 2026. The distinction is **occasional testing versus
continuous automated protection**.

| | Free | Paid workspace — $9.99 / month, to be evaluated before any per-seat pricing |
|---|---|---|
| Comparison accuracy and findings | Full. Nothing hidden or degraded | Full |
| Manual comparisons, scenario generation, importers | Yes | Yes |
| Local execution (CLI) | Yes | Yes |
| Interactive diff viewer | Yes | Yes |
| Managed execution | Limited (§8) | Higher limits |
| Continuous CI integration, pull-request annotations | 14-day trial, no card | Yes |
| Scheduled comparisons | — | Yes |
| History | Short | Extended |
| Notifications | — | Yes |
| Collaboration (shared review, roles, audit) | — | Yes |

Rules that follow:

- Entitlements stay configurable until limits are final.
- The CLI has no invasive licence enforcement and no mandatory online dependency.
- **An expired entitlement must never turn a failed or unexecuted check into a successful one.**
  When a paid capability is unavailable, the check says so and fails or is neutral; it never
  reports success.
- Stripe stays in test mode until legal, operational and security prerequisites are met and the
  owner authorises live billing.

---

## 11. Measuring onboarding

Measured with fresh accounts, fresh environments and real supported APIs, not estimated:

| Metric | Definition |
|---|---|
| Time to first meaningful result | From landing on the URL screen to a result that meets §1.2 |
| Required interactions | Clicks, pastes and typed fields on the shortest successful path |
| Failure rate | Sessions that do not reach a meaningful result, by cause: verification, discovery, authentication, nothing exercised, limits |
| Manual configuration effort | Fields the user had to understand and fill beyond the two URLs |

The three sample APIs give a repeatable baseline (documented, self-described with Swagger 2, and
undocumented); the same journeys are then run against real public test APIs the owner approves.
Target: 60–120 seconds, with verification time reported separately because DNS propagation is
outside our control.

---

## 12. Release gates

Managed execution is not publicly available until every gate has a recorded, passing result.

| Gate | What must be shown |
|---|---|
| G1 Conformance | CLI and cloud executor produce equal reports on the conformance suite (§4) |
| G2 Destination safety | From the deployed executor, with the guard disabled in a test build so the platform is what is being tested: requests to loopback, each private range, link-local and metadata addresses, carrier-grade NAT, unique-local IPv6, a public name resolving to each of those, and a redirect to each of those, **all fail**. Then the same with the guard enabled. Any success is a stop |
| G3 Authorisation | An unverified host, an expired verification, another workspace's verified host, and a verified host whose DNS now points at a private address are all refused |
| G4 Credentials | No credential appears in any log, queue message, Workflow parameter, report, API response or analytics event in a traced run; cross-tenant access attempts fail |
| G5 Limits | Each limit in §8 refuses or stops a run that exceeds it, with the limit named; the kill switch stops new runs within one minute |
| G6 Cancellation | Cancelling stops new requests within one request, runs teardown, stores a partial report marked cancelled |
| G7 Abuse | A workspace cannot use verification, discovery or runs to make more than a bounded number of requests to a host it has not verified |
| G8 Cost | A week of synthetic load at the proposed free limits stays within the agreed budget |
| G9 Mutation (Stage 2 only) | Writing requests are impossible without all three authorisations of §6 |

---

## 13. Later: scheduled comparisons and the GitHub App

- **Scheduled comparisons** reuse everything above; a schedule is a stored plan and a Cron
  Trigger. They also enable comparing an environment with *itself over time* (a stored baseline
  result), which is what an API consumer watching a third party would need — subject to the
  out-of-scope note in §5.1.
- **GitHub App**, longer term: reads a repository the user grants access to and opens a pull
  request proposing a complete Parity integration (configuration, workflow, scenarios). The
  developer reviews and merges; nothing is committed without that. Any use of a language model is
  confined to proposing files a person approves; it never executes requests unreviewed and never
  takes part in a verdict.

---

## 14. Decisions needed from the owner

1. **Approve the two-stage approach (§5.5)**, including: Stage 1 ships only if gate G2 passes,
   and the residual public-to-public rebinding risk is accepted and documented.
2. **Stage 2 gateway:** approve in principle a small paid proxy outside Cloudflare (to be costed)
   as the precondition for mutating runs and allow-listable egress.
3. **Third-party APIs out of scope** for managed execution in this version (§5.1).
4. **Verification methods:** DNS TXT and well-known HTTP token, both.
5. **Proposed limits (§8)** and the free allowance for managed runs.
6. **Default for response bodies:** not stored unless the workspace opts in (§9).
7. **Engine path:** WebAssembly spike first, Containers as the fallback (§4).
