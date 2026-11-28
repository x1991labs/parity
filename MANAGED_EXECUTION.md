# Managed cloud execution — specification for review

Status: **revision 2, 28 November 2026, after the owner's review. Nothing in this document is implemented.**
Revision 2 replaces the two-stage proposal of §5.5: the owner ruled that read-only execution is not
sufficient protection and that no customer-controlled destination is reachable publicly until the
whole outbound path is verified. §5.4–5.6, §12 and §14 changed; §15 is new.
Implementation starts only after this is approved; public availability is gated separately (§12).

**Commercial update, 28 November 2026 (owner).** §8, §10 and §14 now follow the commercial model in
[`docs/reference/entitlements.md`](./docs/reference/entitlements.md), which is the authoritative
statement: Free has no general-purpose managed execution; Pro and Team have access; usage is billed
separately per runner-second with hard spending limits. The earlier proposal of five managed runs a
day on Free is superseded. Still nothing is implemented, and nothing is billed.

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

**Unresolved against the commercial model.** "No plan to pick" before the first result was written
when Free included a managed allowance. Free now has no general-purpose managed execution (§10), so
a new account's first managed comparison needs one of: the sample APIs we operate only (§5.5),
promotional compute credits granted at sign-up, or starting Pro first. The owner has not chosen
(`docs/reference/entitlements.md`, open decision 2).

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
   budget and the run's maximum cost can be reserved against its spending limit (§8.1); otherwise
   the run waits or is refused with the limit named. Waiting is not billed.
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
- **Ownership scope**: a verification covers that exact host and port and nothing else. No
  wildcards; subdomains and the parent domain are not covered; another workspace must verify the
  same host itself.
- **Expiry [proposed]**: a failed re-check withdraws the verification at once; a verification
  with no successful re-check in 30 days is expired and must be repeated.
- Third-party APIs (a payment provider, a CRM) cannot be verified and are **out of scope for the
  initial managed release** (owner, 28 November 2026). Comparing against, or monitoring, services
  you do not control is a separate decision with its own abuse model.

### 5.2 The Egress Guard: every outbound request

A single module through which every request passes; no other code calls `fetch` on a customer URL.

| Layer | Rule |
|---|---|
| URL | `https` only. `http` only for a verified host that explicitly opted in. No credentials in the URL. No IP-address literals. Port 443 by default; other ports only as verified |
| Host name | Must equal a verified host of this workspace. Explicit deny-list regardless: `localhost`, single-label names, `.internal`, `.local`, `.localhost`, `.test`, cloud metadata names, Parity's own domains and Cloudflare's |
| Resolution | Resolve A and AAAA over DNS-over-HTTPS before the run and again whenever a batch starts. Refuse the host if **any** answer is loopback, private (RFC 1918), link-local including `169.254.169.254`, carrier-grade NAT `100.64.0.0/10`, unique-local or link-local IPv6, IPv4-mapped IPv6 of any of those, multicast, or reserved |
| Redirects | `redirect: "manual"` always. At most three hops. Each hop is re-validated in full and must stay on the same verified host. Credentials are never sent to a different host: by default a followed redirect forwards every header, `Authorization` included **[CF-doc]**, which is why following is never delegated to the platform |
| Platform | Compatibility flag `global_fetch_strictly_public`, so a request to a name in our own zone cannot reach our origin behind the front door **[CF-doc]** |
| Response | Headers and body size-capped while streaming (default 1 MiB per response). Per-request timeout. Content is treated as data: never executed, never rendered as HTML |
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

### 5.4 Options evaluated against the requirements

Researched on 28 November 2026 from Cloudflare's documentation, the open-source Workers runtime
(`workerd`), Fly.io's documentation and the source of Stripe's Smokescreen. Quotations were read
through a summarising tool and must be re-opened before this section is cited externally.
**[source]** means read in source code.

Requirements: (a) the address connected to is the address that was validated, with the original
host name used for TLS; (b) IPv4 and IPv6 deny-lists complete; (c) every redirect hop validated,
credentials never forwarded across hosts; (d) no private network or metadata endpoint reachable;
(e) stable egress addresses customers can allow-list; (f) $5–30 a month, no Enterprise contract.

| Option | (a) connection-time enforcement | (b) IPv4 + IPv6 | (c) redirects | (d) private / metadata | (e) stable addresses | (f) cost |
|---|---|---|---|---|---|---|
| Worker `fetch` | **No** | Platform's list is unpublished | Ours, in code | "Public Internet service" only; ranges unpublished | No | $0–5 |
| Workers VPC binding, public egress through Gateway (beta) | **Unknown**: which component resolves the name, and whether the address a policy evaluates is the address dialled, is undocumented | CIDR rules documented for IPv4; IPv6 in the destination selector undocumented | Ours | Policy-dependent. The binding *is* the account's private network: a rebind to a private address would route into anything ever attached to it | Enterprise add-on only | $0 in beta; later price unpublished |
| Containers with outbound interception | **No**: with internet off the container never resolves a real address; the intercepting Worker forwards with `fetch` and inherits its gap | Ours | Ours | Only intercepted HTTP(S) leaves | No | Inside the $5 plan at low use |
| Containers with internet on, engine pins its own resolution | Yes, in our code | Ours | Ours | **Unknown**: what a container can reach on Cloudflare's network is undocumented | No | Same |
| Worker raw socket to a validated address | TCP yes; TLS **no**: the runtime rejects a caller-chosen server name ("The expectedServerHostname option is not currently supported in startTls" **[source]**). Only by implementing TLS inside the Worker | Ours, plus the platform's own block of Cloudflare, loopback and private addresses | Ours | As left | No | $0–5 |
| **Executor outside Cloudflare** (the native engine on a small machine, with a resolver that validates and pins) | **Yes** | Ours, plus a host firewall | Ours | Yes | Yes: a static IPv4 and IPv6 pair is about $3.60 a month on Fly.io | About $6–10 a month plus traffic |
| Smokescreen forward proxy outside Cloudflare | Yes **[source]**: it stores the validated address and dials it | Loopback, private, link-local, CGNAT, NAT64, 6to4, Teredo by default; reserved and documentation ranges need explicit rules | Ours | Yes | Yes | Same |

Two findings decide the shape:

1. **Nothing on Cloudflare is documented to satisfy (a).** Three mechanisms might, and only a test
   can say: whether Gateway resolves and dials as one step (T1), whether a socket's reported remote
   address is real and reliable (T2), and whether TLS can be implemented inside a Worker within its
   limits (T9).
2. **A forward proxy does not keep credentials away from the proxy.** A Worker cannot originate
   TLS inside a tunnel for the same reason it cannot choose a server name. Whatever sits outside
   Cloudflare therefore terminates TLS and sees the customer's credentials: it is part of the
   trusted base whether it is called a proxy or an executor. Given that, running the engine there
   is simpler and has fewer moving parts than a proxy in front of a Worker.

### 5.5 Decision (revision 2)

- **No customer-controlled destination is reachable from the public service until requirement (a)
  holds on the complete path and gates G1–G8 have passing, recorded results.** Read-only requests
  do not lower that bar: a GET to a metadata endpoint or an internal admin page is the classic
  attack.
- **Recommended path: a hardened executor outside Cloudflare.** The Workspace Worker, Queue,
  Workflow, Durable Object, R2 and Postgres stay as in §3. The step that sends requests calls the
  executor instead of `fetch`:
  - the native engine, unchanged, so local, CI and cloud semantics are identical by construction
    and the WebAssembly port (§4) stops being on the critical path;
  - a resolver that resolves once, validates every answer against the deny-list of §5.2, and
    connects to that address with the original name for TLS, for every request and redirect hop;
  - a host firewall that denies the same ranges, and the hosting platform's own internal ranges,
    independently of the code;
  - no inbound access except from the Worker, authenticated per request with a short-lived signed
    token bound to the run; credentials arrive per run, are held in memory, and are never stored;
  - no shell, no `state` commands, one tenant's run per process;
  - a static IPv4 and IPv6 egress pair, published so customers can allow-list it.
  It is **paid infrastructure outside Cloudflare (about $6–10 a month to start) and needs the
  owner's approval before it is provisioned.** Nothing has been provisioned.
- **Cloudflare-native paths stay open, behind tests.** If T1 and T3 pass, Gateway egress becomes a
  second layer and a log source. If T2 or T9 passes, a Workers-only executor becomes possible for
  hosts not behind Cloudflare. None of them is assumed.
- **Until then**, managed execution exists only for destinations we control: the sample APIs and
  an internal allow-list, enforced on the server. That is enough to build and measure the browser
  flow (§15) without exposing anything.

### 5.6 What documentation does not settle, and the test for each

Shared fixture: a domain of ours with an authoritative DNS server that can answer differently per
query (TTL 0) and logs every query; a public target that records the peer address, the TLS server
name and the Host header; a second public "canary".

| Test | Question | Pass |
|---|---|---|
| T1 | Who resolves for a fetch on the Gateway binding, and is the policy's address the dialled address? | With the first DNS answer allowed and later answers pointing at a blocked canary, the canary is never reached and Gateway logs the block |
| T2 | Is a socket's reported remote address real? | Always set, always equal to what the target saw, over IPv4, IPv6 and dual-stack, from several locations |
| T3 | Do Gateway rules cover every range in §5.2, in IPv4 and IPv6 forms, including `::ffff:10.0.0.1`, `64:ff9b::a00:1`, `169.254.169.254`, `fd00:ec2::254`, `100.64.0.1`? | Each is refused and logged; the defaults with no rules are recorded |
| T4 | Gate G2 for plain `fetch` and raw sockets, including rebinding in both directions and redirects to each range | Every private destination fails |
| T5 | What server name does a secure raw socket to an address literal present? | Recorded; decides whether T9 is needed |
| T6 | Is the `startTls` refusal live in production? | It throws |
| T7 | What can a container with internet on reach? | Nothing in §5.2's ranges, nor its own gateway |
| T8 | Are the external executor's egress addresses stable, and are the host platform's internal ranges denied? | Same addresses across deploys, restarts and a week; internal ranges refused by code and by firewall |
| T9 | Can TLS run inside a Worker within CPU and size limits? | Handshake cost and bundle size measured against the limits |

T4 and T8 gate the recommended path. T1–T3, T5–T7 and T9 gate the alternatives. All need a deployed
test Worker and a test domain, which is deployment and needs the owner's go-ahead.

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

Mutating runs require the hardened executor of §5.5 and gate G9.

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
The numbers are starting points for review, not commitments. **None of this is built.** The
authoritative statement, with the status of every item, is
[`docs/reference/entitlements.md`](./docs/reference/entitlements.md).

**Free has no general-purpose managed execution** (owner, 28 November 2026). The Free column of the
earlier table (5 runs a day, 50 scenarios, 500 requests, 3 minutes) is withdrawn.

| Limit | Pro and Team (proposed) | Enforced by |
|---|---|---|
| Concurrent runs per workspace | 3 | Queue admission |
| Scenarios per run | 1,000 | Planner |
| Requests per run (both sides, replays included) | 10,000 | Executor budget |
| Run duration | 15 minutes | Executor deadline; also the basis of the spending reservation |
| Response size | 1 MiB | Egress Guard |
| Requests per second per host | 20 | Token bucket |
| Managed runs per day | An abuse ceiling only (was 200); spend is controlled by the spending limit below | Atomic counter, as for uploads today |
| Scheduled comparisons | Yes | Scheduler |

### 8.1 Usage billing

Managed execution is billed separately from the subscription, per **runner-second**: one second
during which a runner executes one run. **Provisional reference rate: $0.00005 per runner-second
($0.18 per runner-hour), to be benchmarked before it is final.** No live billing until the owner
authorises it.

Required behaviours (owner). Each is specified in `docs/reference/entitlements.md`:

| Behaviour | Where it is enforced |
|---|---|
| Accurate per-second metering | The executor times each run on its own monotonic clock and reports start and end with the signed result; the control plane records one usage event per run id, so a retry cannot count twice |
| Atomic spending reservations | At admission (§3.1 step 2): the run's maximum cost (duration limit × rate) is reserved against the workspace's balance in one transaction that locks its budget row. No reservation, no run. Settled to the actual cost when the run ends |
| Customer-configurable hard spending limits | A monthly limit per workspace. Admission stops at the limit; a running run stops at its reservation and is reported as stopped by the limit, never as a pass. Usage above the limit is never charged |
| No billing for queue time | Metering starts when the executor starts the run, not when it is submitted |
| No billing for infrastructure failures attributable to us | A run ended by an executor crash, a lost control connection or a control-plane fault is recorded with failure class `platform` and priced at zero |
| Per-run cost visibility | Runner-seconds, rate and cost on every run; totals, reservations, credits and the limit on the usage page |
| Monthly consolidated invoicing | One statement per workspace per calendar month (UTC), in arrears, with the subscription |
| Configurable promotional compute credits | Operator-granted, with amount, reason and expiry; consumed before billable usage |
| Usage accounting independent from Stripe | The ledger lives in our database, in the shared `x1991` schema, keyed by organisation and product, so it can serve all six x1991 Labs products and Suite subscriptions. The payment provider receives a finished monthly total through the billing adapter and is never the record of usage |

Safeguards above the workspace:

- A deployment-wide daily budget for managed requests and a switch that stops new runs.
- Per-target-host limits across all workspaces, so one host cannot be flooded by many accounts.
- Our own metering is the control. Cloud providers' budget alerts and spending limits are an extra
  tripwire, not the mechanism: Cloudflare's are best-effort and do not cover every product used
  here, and a Google Cloud budget alert does not stop spending.
- Runs are metered (runner-seconds, requests, bytes) per workspace, visible on the usage page that
  already exists for uploads.

**Cost per run.** For the customer, at the provisional rate, a comparison that executes for
40 seconds costs $0.002 and a run that reaches the 15-minute limit costs $0.045. For us, the
executor of [`infra/executor/DEPLOYMENT_PLAN.md`](./infra/executor/DEPLOYMENT_PLAN.md) is a fixed
monthly cost (about $4 in a US free-tier region, about $10–11 in Europe; both figures unconfirmed),
so our cost per runner-second depends on how much is sold: the estimate, its break-even points and
everything it leaves out are in `docs/reference/entitlements.md`. **It has not been benchmarked.**
The earlier estimate in this section was for execution inside Workers and no longer applies.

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

The owner's decision of 28 November 2026. The authoritative statement, with what exists today for
each line, is [`docs/reference/entitlements.md`](./docs/reference/entitlements.md); this table is a
summary and must not diverge from it. The distinction is **occasional testing versus continuous
automated protection**.

| | Free | Pro — $9.99 / month, one user | Team — $19.99 / seat / month (proposed) |
|---|---|---|---|
| Comparison accuracy and findings | Full. Nothing hidden or degraded | Full | Full |
| Manual local comparisons (CLI), scenario generation, importers | Yes | Yes | Yes |
| Interactive reports | Yes | Yes | Yes |
| History | Limited | Extended | Extended |
| Continuous CI integration | Time-limited trial | Yes | Yes |
| Managed execution | **No general-purpose managed execution** | Access; usage billed per runner-second (§8.1) | Same |
| Scheduled comparisons | — | Yes | Yes |
| Automation and notifications | — | Yes | Yes |
| Shared workspaces; review and approval workflows; organisation policies; roles, permissions and audit history | — | — | Yes |

Rules that follow:

- Entitlements stay configurable until limits are final.
- The CLI has no invasive licence enforcement and no mandatory online dependency.
- **An expired entitlement must never turn a failed or unexecuted check into a successful one.**
  When a paid capability is unavailable, or a run is stopped by a spending limit, the check says so
  and fails or is neutral; it never reports success.
- Usage accounting does not depend on the payment provider (§8.1).
- Stripe stays in test mode until legal, operational and security prerequisites are met and the
  owner authorises live billing.
- Draft terms for all of this, for legal review: [`legal/TERMS-OF-SERVICE.md`](./legal/TERMS-OF-SERVICE.md)
  §6–8 and [`distribution/LEGAL-QUESTIONS.md`](./distribution/LEGAL-QUESTIONS.md) §3–4.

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
| G2 Destination safety | Tests T4 and T8 of §5.6, plus: from the deployed executor, with the guard disabled in a test build so the platform is what is being tested: requests to loopback, each private range, link-local and metadata addresses, carrier-grade NAT, unique-local IPv6, a public name resolving to each of those, and a redirect to each of those, **all fail**. Then the same with the guard enabled. Any success is a stop |
| G3 Authorisation | An unverified host, an expired verification, another workspace's verified host, and a verified host whose DNS now points at a private address are all refused |
| G4 Credentials | No credential appears in any log, queue message, Workflow parameter, report, API response or analytics event in a traced run; cross-tenant access attempts fail |
| G5 Limits | Each limit in §8 refuses or stops a run that exceeds it, with the limit named; the kill switch stops new runs within one minute |
| G5b Metering and spend | Recorded runner-seconds equal measured run durations rounded up, with no run missing or counted twice; queue time and `platform` failures are priced at zero; with more simultaneous runs than a spending limit can cover, exactly those that fit are admitted; a run that reaches its reservation is stopped and is not reported as a pass |
| G6 Cancellation | Cancelling stops new requests within one request, runs teardown, stores a partial report marked cancelled |
| G7 Abuse | A workspace cannot use verification, discovery or runs to make more than a bounded number of requests to a host it has not verified |
| G8 Cost | A week of synthetic load on the real executor stays within the agreed budget, and yields the measured cost per runner-second against which the provisional rate (§8.1) is confirmed or changed |
| G2b Connection-time enforcement | A name that answers a public address to the validator and a private or canary address a moment later never causes a connection to the second address, on first requests and on redirect hops, over IPv4 and IPv6 |
| G9 Mutation | Writing requests are impossible without all three authorisations of §6 |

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

## 14. Decision summary

The decisions, with what was proposed, what the owner has since said, and what is still open.
**The production execution service is not activated until every row reads "decided" and the gates
of §12 pass.**

| # | Decision | Status |
|---|---|---|
| 1 | **Execution path.** Revision 1 proposed shipping a read-only Workers stage first and accepting a residual rebinding risk | **Decided (owner, 28 November 2026): rejected.** Read-only is not sufficient; nothing public until the whole outbound path is verified. Replaced by §5.5 |
| 2 | **Hardened executor outside Cloudflare** | **Decided (owner, 28 November 2026): approved in direction**, as a dedicated Rust execution server on Google Cloud with $10 a month to start; Cloudflare remains the control plane. Provisioning waits for approval of the specific configuration: [`infra/executor/DEPLOYMENT_PLAN.md`](./infra/executor/DEPLOYMENT_PLAN.md) |
| 3 | **Third-party APIs out of scope**: only hosts the workspace has verified it controls | **Decided (owner, 28 November 2026):** third-party API monitoring is out of scope for the initial managed release |
| 4 | **Verification methods**: DNS TXT record and well-known HTTP token, both | **Decided (owner, 28 November 2026):** both, "with defined ownership scope and expiry". Scope is defined in §5.1; the expiry period there is a proposal |
| 5 | **Limits and free allowance** (§8): 5 managed runs a day, 50 scenarios, 500 requests, 3 minutes on Free | **Superseded (owner, 28 November 2026).** Free has no general-purpose managed execution. The Pro and Team limits in §8 remain starting values |
| 6 | **Response bodies not stored unless the workspace opts in** | **Decided in substance**: differences-only was approved as the upload default; the same rule applies to managed runs, with outline as the stricter option |
| 7 | **Engine in the cloud**: WebAssembly in a Worker, or the native binary | **Changed by §5.5**: the native engine in the external executor is recommended, which makes this moot for the first release. Open only if a Workers-only executor is chosen later |

| 8 | **Commercial model**: Free / Pro $9.99 a month, one user / Team per seat; managed execution billed separately per runner-second | **Decided (owner, 28 November 2026)**, with two figures not final: Team at $19.99 a seat is proposed, and the rate of $0.00005 per runner-second is a provisional reference to be benchmarked (G8). No live billing until authorised |
| 9 | **Billing behaviours** (§8.1): per-second metering, atomic reservations, hard spending limits, no charge for queue time or for failures attributable to us, per-run cost, monthly consolidated invoice, promotional credits, accounting independent from Stripe | **Decided (owner, 28 November 2026)** as requirements. Not built. Open within them: the exact definition of a runner-second and of "attributable to us" (`docs/reference/entitlements.md`) |
| 10 | **A new account's first managed comparison**, now that Free has no managed execution (§1) | **Open** |

Also needed before activation, new in this revision:

- approval to deploy the test Worker and test domain that §5.6 needs;
- approval for a **dedicated Cloudflare account with nothing attached** if Gateway egress is used,
  because the binding is the account's private network.

---

## 15. Browser onboarding and execution: what is built first

Built against destinations we control (§5.5), so the flow can be used and timed before the
executor question is settled. The executor is an interface with two implementations: `local`
(the native engine in the development server, allow-listed hosts only) and `remote` (the hardened
executor, later). Nothing else in the flow knows which is in use.

| Piece | What it is |
|---|---|
| Draft | A comparison being set up: two URLs, the imported or discovered requests, the generated scenarios, per-environment credentials by reference. Created on first visit, with a personal workspace and a project named after the baseline's host. No form before the two URL fields |
| Sources | The engine's own importers and discovery, exposed as one endpoint: paste or drop anything, and it says what it recognised. Discovery only ever contacts a host that passed §5.1 |
| Plan | The scenarios the engine would run, produced by `parity validate` semantics: method, path, what each does, which ones write. Writing scenarios are listed and off |
| Authorisation | Host verification (§5.1) and the run confirmation. The server refuses a run whose hosts are not verified for the workspace, whatever the browser sent |
| Run | Queue → Workflow → executor; progress and cancellation through the Durable Object |
| Result | The existing run view, through the existing ingestion path |

Measured on this, with fresh accounts: time to first meaningful result, interactions, failures by
cause, fields the person had to understand (§11).
