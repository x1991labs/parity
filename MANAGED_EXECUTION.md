# Managed cloud execution — specification for review

Status: **revision 2, 28 November 2026, after the owner's review. Implemented locally, gated off, not
provisioned:** the executor (`crates/parity-executor`, see `infra/executor/ARCHITECTURE.md`) and the
control-plane side — destination verification, admission, dispatch, settlement (`apps/web/src/server/managed/`,
see §16). **Nothing is deployed, no executor exists anywhere, and no gate of §12 has passed.** The browser
flow of §1 and §15 is not built.
Revision 2 replaces the two-stage proposal of §5.5: the owner ruled that read-only execution is not
sufficient protection and that no customer-controlled destination is reachable publicly until the
whole outbound path is verified. §5.4–5.6, §12 and §14 changed; §15 is new.
Implementation starts only after this is approved; public availability is gated separately (§12).

**Verification update, 28 November 2026 (owner's second set of decisions, quoted in §5.1).**
Shared-platform host names (Vercel, Heroku, …) are verified by the HTTPS token for their exact
origin, with a short authorisation; tokens are bound to organisation, origin and expiry; plain http
is not supported; **the control plane sends no request to a customer's host**: the well-known check
is a probe job for the executor. §5.1 is rewritten, §5.7 is new, §12, §14 and §16 changed.

**Update, 29 November 2026 (owner's decisions of that day, quoted in §5.1, §8.1 and §14).** The
executor's side of the verification probe **is built** (`crates/parity-executor/src/probe.rs`;
`infra/executor/ARCHITECTURE.md` §9), so a destination can be verified by the HTTP method: locally,
by the real binary, against a TLS server on loopback. The shared-platform authorisation is eight
hours, decided. Authorisation expiry is enforced before a run and during it. The DNS TXT lookup
stays in the control plane, on three conditions that are now tested. The credential preflight is
mandatory in a managed run, in the sense that a plan cannot switch it off, and is billed as runner
time; there is no per-request fee; a probe is never billed. **Mandatory is not the same as every
run being checked**: the check is made with the plan's own plain reads, a plan that has none gives
it nothing to ask, and such a run is not stopped by rejected credentials; its record says the
credentials were not checked (§14, row 30, for the owner; §16.3). §5.1, §5.7, §8.1, §12, §14 and
§16 changed. **What did not change: nothing is
deployed, no executor exists anywhere, no gate of §12 has passed, and nothing here has been run
against a real host, real DNS or a Worker.**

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

**As implemented (§16), the first version is smaller than this diagram.** There is no Queue, no
Workflow and no Durable Object: the run is a row in Postgres, the executor collects it by polling
(`infra/executor/ARCHITECTURE.md` §2), progress is written to the row, and cancellation is a signed
message in a poll response. The diagram remains the target for live progress in the browser.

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

Implemented in `apps/web/src/server/managed/` (`hosts.ts`, `challenge.ts`, `verification.ts`,
`probes.ts`, `probe-dispatch.ts`); the tests are `apps/web/tests/managed-verification.test.ts`,
`managed-probes.test.ts`, `managed-boundary.test.ts` and `managed-address-policy.test.ts`. This
section states what the implementation does. It was rewritten on 28 November 2026 after the owner's
second set of decisions, quoted here because the section is built on them:

> "Allow exact-origin HTTPS token verification for shared-platform hostnames, including Vercel and
> Heroku, with short-lived authorization. DNS verification must not be mandatory for developers
> using preview deployments."
> "Bind verification tokens to the requesting organization, exact origin and expiry. Never extend
> authorization to sibling deployments or parent domains."
> "Plain HTTP destinations can remain unsupported in managed execution initially."
> "Move destination verification into the hardened executor. Do not accept DNS rebinding exposure
> in the control plane, even for a single unauthenticated GET."
> "Discovery, verification and comparison requests must share the same enforced outbound security
> boundary."
> "Keep managed execution gated off. Do not provision infrastructure yet."

And on 29 November 2026 (message of 00:05 UTC, "Acceptance round 1 — decisions and next steps",
section "Managed execution"):

> "Approve implementing the executor-side verification probe now."
> "Approve eight-hour authorization for exact-origin HTTPS token verification on shared-platform
> hostnames."
> "Reverification and expiration must be enforced. Authorization must never extend to parent
> domains, sibling deployments or subdomains."
> "Check authorization expiry before admitting a run and enforce it during execution."
> "Destination ownership verification does not replace connection-time destination safety checks."
> "Keep DNS TXT verification in the control plane, provided it uses the fixed trusted resolver,
> validates query inputs and never connects to addresses returned by DNS."
> "All customer-directed HTTP requests, including discovery and verification, must pass through
> the hardened executor boundary."

Items marked **[confirm]** are choices made while implementing that the owner should confirm (§14).

**The control plane sends no request to a customer's host. None.** The HTTP probe it used to make
(revision 2) is deleted, with its adapter and its setting. What is left of the control plane's
outbound traffic is listed in §5.7; a test fails if a new call site appears
(`managed-boundary.test.ts`).

A workspace may only target an origin it has verified, by one of two methods, both accepted for
every `https` origin:

- **DNS:** a TXT record at `_parity-challenge.<host>` holding `parity-challenge=<token>`. Looked up
  by the control plane over DNS-over-HTTPS from a fixed public resolver. The request goes to the
  resolver and nowhere else (see "The DNS lookup" below).
- **HTTP:** `GET https://<host>[:<port>]/.well-known/parity-challenge/<challenge id>` answers `200`,
  `text/plain`, with the token as its whole body. **The executor makes this request, as a signed
  probe; the control plane does not.** The URL carries the challenge id, not the token, so a page
  that echoes its own address cannot pass.

**Plain `http` is not a destination.** An `http://` origin is refused when a challenge is asked for,
when a run is admitted and when a job is handed out, with the reason `plaintext_unsupported`
("Plain http destinations are not supported in managed execution…"). The opt-in of revision 2
(`allow_plaintext`) and the DNS-only path for http origins are **removed**, not kept: keeping them
would have meant a second class of destination that every later rule (the well-known method, the
token's binding to an origin, credentials in transit) has to special-case, for something the owner
has said can stay unsupported. The database refuses a new http row too
(`managed_destinations_https_only`), and the application treats a stored one as authorising
nothing without relying on that. Proven: `managed-verification.test.ts`, "plain http is not a
managed-execution destination" (2 tests); `managed-dispatch.test.ts`, the admission refusals;
`managed-e2e.test.ts`, with the real executor.

**Ownership scope.** A verification covers exactly one origin — `https`, one host name, one port —
for exactly one workspace, until it expires. No wildcards; sub-domains, the parent domain and a
sibling deployment on the same platform are not covered; another port is another origin; another
workspace must verify the same origin itself, with its own token. The executor enforces the same
exact scope on every request (`destination.rs`). Proven: "ownership scope" in
`managed-verification.test.ts`; for a shared-platform name, `managed-probes.test.ts`, "authorises
that origin for that organisation only…".

**The token is bound, and the binding is checked.** A token is
`pc1_<32 hex random>_<64 hex HMAC-SHA-256>`, the HMAC taken over the organisation's id, the exact
origin (`https://host:port`), the challenge id, the challenge's expiry and the random part, under a
key derived from the deployment's data key (`challenge.ts`). Before a check starts, and again in
the transaction that would write a verification, the token on the row must be the token this
server would have issued for that row's own organisation, origin, challenge and expiry. So a token
copied to another organisation's destination, to a sibling origin, to a later challenge for the
same origin, or kept on a row whose expiry was moved, verifies nothing, whatever the host serves:
the check ends `token_binding` without the executor being asked for anything. Proven:
`managed-probes.test.ts`, "a token is bound to the organisation, the exact origin, the challenge
and the expiry" (5 tests). A token stays valid across a rotation of the data key (the previous keys
are tried); with an unrelated key it is worthless.

**What can never be a destination**, whatever is published: an address literal in any spelling
(decimal, octal, hexadecimal, shortened, bracketed, IPv4-mapped); `localhost` and single-label
names; `.local`, `.internal`, `.test`, `.invalid`, `.example`, `.onion`, `.lan`, `.home`, `.corp`,
`.intranet`, `.private`, `.home.arpa`, reverse-lookup zones, cloud metadata names (the executor's
list, and a test fails if the executor's list grows and this one does not); `x1991labs.com`; this
application's own host; the operator's additions (`PARITY_MANAGED_DENY_HOST_SUFFIXES`); a name
under no public suffix; a name that is itself a public suffix (`co.uk`, `vercel.app`,
`herokuapp.com`); a URL with credentials, a path, a query or a fragment; any `http://` URL.

**Shared-platform host names.** A name under the private section of the Public Suffix List
(`*.vercel.app`, `*.herokuapp.com`, `*.github.io`, `*.pages.dev`, `*.workers.dev`,
`*.azurewebsites.net`, `*.execute-api.<region>.amazonaws.com`, tunnel services such as
`*.ngrok-free.app` and `*.trycloudflare.com`, …) or under a suffix the operator adds
(`PARITY_MANAGED_SHARED_PLATFORM_SUFFIXES`) is a shared-platform name. Revision 2 refused the HTTP
token for these and required a DNS record the customer usually cannot publish. That is reversed:

- It is verified like any other origin, by either method, **for its exact origin**.
  `a-git-branch-team.vercel.app` verified by one workspace authorises neither
  `b-git-branch-team.vercel.app`, nor `vercel.app` (which cannot be verified at all), nor a
  sub-domain of itself, nor another port, nor the same origin for another workspace.
- **The authorisation is short: 8 hours after the last successful check** (decided: owner,
  29 November 2026, "Approve eight-hour authorization for exact-origin HTTPS token verification on
  shared-platform hostnames."). It is the default of `PARITY_MANAGED_SHARED_VERIFICATION_HOURS`
  (1 to 168). The platform can hand the name to someone else after it is released, and a
  tunnel name fronts whatever machine runs the tunnel today, so the proof is trusted for a working
  day, not a month. Expiry is checked when a run is admitted and again when its job is handed
  out; the signed job carries that moment as the destination's `verified_until`, and the executor
  refuses a job that is already past it and **ends a run at that moment** if it arrives during
  one (the run is `limit_exceeded`, limit `verification_expired`, the customer's to renew, billed
  for the time used). Proven: `managed-probes.test.ts`, "authorises nothing after its expiry: at
  admission, at hand-out, and in the job the executor enforces" and "a shared-platform
  authorisation is eight hours when nothing is configured"; `managed-dispatch.test.ts`, "an
  authorisation that expires during a run…"; in the crate,
  `executor::a_verification_that_expires_during_a_run_ends_the_run_promptly_and_bills_the_time_used`;
  with the real binary, `managed-e2e.test.ts`, "an eight-hour authorisation that runs out during
  a run…".
- **It is never extended automatically.** The periodic job does not re-check a shared-platform
  name and does not extend it; a "verified" outcome that reaches the row with no person behind it
  is discarded (`explicit_only`). Renewal is an administrator asking for the check again, which
  gives another 8 hours from that moment.
- **The token renews it only until the token's own expiry** (7 days,
  `PARITY_MANAGED_CHALLENGE_DAYS`). After that a new challenge, with a new token and a new URL, is
  needed: the old file, still deployed, renews nothing.
- The rule is applied when a run asks, not only when the row is written: the period is counted
  from the last successful check (`last_verified_at`) under the rules in force now. A row that
  promises more (a suffix declared shared after it was verified, an older build) is honoured for
  the short period only.

Proven: `managed-probes.test.ts`, "a host name on a shared platform" (7 tests). The list is the
snapshot bundled with the `tldts` package (7.6.3), not a live copy.

**The verification probe.** A check by the HTTP method is not answered at once. The control plane
stores a probe and answers `202` with `check.outcome: "pending"`; the executor collects the probe
with its next poll, makes the request behind the same egress guard as every request of a run, and
posts a signed result; the verification changes when, and only when, that result arrives.

- *The probe* (signed by the dispatch key under its own context, `parity-executor/probe/v1`, so it
  is never a job): `version, probe_id, tenant_id, executor_id, issued_at, expires_at, nonce,
  origin { scheme, host, port }, challenge_id, expected_body_sha256, timeout_ms, max_body_bytes`.
  Signed at hand-out, valid 60 seconds, handed out once. It names one organisation, one exact
  origin and one challenge. It carries **no credential and no field one could be put in**, no URL
  and no path (the executor builds the URL from the origin and the challenge id), and not the
  token: only its SHA-256.
- *The result* (signed by the executor under `parity-executor/probe-result/v1`, inside a signed
  request to `POST /v1/executor/probe-results`): the probe's identifiers repeated (`probe_id,
  tenant_id, executor_id, nonce, origin, challenge_id`) and **four facts: `answered`, `matched`,
  `address`, `failure`**. Whether anything answered; whether the body, less surrounding ASCII
  whitespace, had the expected digest, compared by the executor in constant time; the address that
  was validated and connected to; a failure class. No status code, no header, no byte of the body.
  The message is parsed strictly: one with any other field is refused whole.
- *What a result can do.* It is applied only if every identifier matches the stored probe (another
  organisation, nonce, origin or challenge changes nothing) and the destination still holds that
  challenge. `matched` verifies or extends, after the row's standing and the token's binding and
  expiry are examined again, and only if the reported address is public by the control plane's own
  copy of the address rule. A definite failure (`destination_refused`, `no_address`,
  `address_not_public`, `redirect`, `http_status`, `content_type`, `body_too_large`,
  `token_mismatch`) leaves a pending challenge pending and revokes a verification. A failure that
  proves nothing (`dns_unavailable`, `connect`, `tls`, `timeout`, `executor`), a probe nobody
  collected or answered, and a result whose fields contradict each other change nothing; the last
  is audited as an anomaly. Idempotent by probe id and nonce: five deliveries at once verify once.
- *Who may be handed one.* Only an executor whose signed poll names the capability `probe`. An
  executor that does not is never shown the `probes` key at all.

Proven against a stand-in executor: `managed-probes.test.ts`, "the verification probe" (13 tests),
and the HTTP-method tests of `managed-verification.test.ts`.

**The executor carries out the probe** (since 29 November 2026; owner: "Approve implementing the
executor-side verification probe now."). The crate's side is `crates/parity-executor/src/probe.rs`,
described with its tests in `infra/executor/ARCHITECTURE.md` §9: the request goes through the same
`GuardedTransport` as a run's requests, constructed the same way, with an authorisation of exactly
one origin, so the name rules, the resolver that returns only what it validated, the peer-address
check, "no redirect followed" and "no proxy" all apply to it. The bytes of a probe and of its
result are pinned on both sides by vectors the crate generated (`managed-wire.test.ts`, "a
verification probe", 5 tests). **With the real binary**, against this application's own routes
(`managed-e2e.test.ts`, "verification probes carried out by the real executor", 4 tests): two
destinations, a custom domain and a shared-platform name, are verified because the binary fetched
their tokens, and a run to them is then admitted and completes; a stub that answers another
challenge's token, that redirects (to a server that does serve the token, and to the metadata
address), or that sits at a private address or at IPv6 loopback verifies nothing and no run is
admitted; a match the binary reports at an address the control plane's own rule calls non-public
verifies nothing and is audited; a probe signed by a key the binary does not trust is rejected by
it.

What that evidence is and is not: the binary is a `test-hooks` build, the "hosts" are TLS servers
on loopback under a throwaway root, and the names resolve through a scripted table. **No probe has
been sent to a real host, over real DNS, or from a deployed executor.**

An executor whose poll does not name the `probe` capability is still handed none, and with only
such an executor connected (or none) a check by the HTTP method answers
`503 verification_probe_unavailable` before anything is stored or counted. There is no setting
that changes that and none that makes the control plane fetch the URL itself. Proven:
`managed-boundary.test.ts`, "without an executor that carries out probes";
`managed-probes.test.ts`, "with only an executor that names no probe capability connected…".

**The DNS lookup, analysed.** The owner's rule is about connections to hosts a customer controls.
The DNS method does not make one, and is kept in the control plane:

- The request is an HTTPS GET to the resolver named by `PARITY_MANAGED_DOH_URL` (Cloudflare's by
  default), with the name being asked about as a query parameter. The URL is built from the
  operator's setting; the customer's input cannot become its host, and a redirect is an error.
  The setting itself must be an `https` URL with no credentials, no query and no fragment, or it
  is not used and nothing verifies (`resolverEndpoint`).
- The name asked about is validated before anything is sent (`queryName`): a lower-case ASCII
  host name of at least two labels, each of 1 to 63 characters from `a-z 0-9 - _`, at most 253 in
  all, and not an address in any spelling. An internationalised name is accepted only in its
  `xn--` form, which is what the origin parser stores; a name with any non-ASCII character is
  refused rather than converted a second time by other rules. A name that fails is not asked
  about: no request is made.
- What a customer steers is the *answer*: the TXT strings and the address list, through their own
  authoritative server, which the resolver (not this application) contacts. The answer is read as
  data: the TXT value is compared with the token in constant time; the addresses are classified.
- Nothing is ever connected to at an address the answer names. DNS rebinding is an attack on the
  gap between a validation and a connection; here there is no connection, so there is no gap.
  The address check that remains for the DNS method is advisory (it refuses early a name that
  plainly is not a public API, and revokes one that now resolves privately); the enforcement is
  the executor's, per connection.
- What the lookup does expose: the resolver learns which names are being verified, and an attacker
  with a workspace can make this service ask the resolver about names of their choosing, bounded
  by the limits below. Neither reaches a customer-controlled host from this application.

**Decided (owner, 29 November 2026):** "Keep DNS TXT verification in the control plane, provided
it uses the fixed trusted resolver, validates query inputs and never connects to addresses
returned by DNS." Each of the three conditions is a group of tests in `managed-dns.test.ts`
(10 tests), run against the real adapter and the real verification routes with `fetch` and socket
connections recorded: "query inputs are validated before anything is sent" (3), "the resolver is
fixed: the operator's setting, and only an https URL with nothing attached" (3), "nothing an
answer names is ever connected to" (4, including answers that hold private, loopback, metadata and
IPv6 addresses, a resolver that redirects, and the periodic re-check). **Not verified: no DNS
query has ever been sent to a real resolver**; the resolver in every test is a stub.

**Expiry.** A verification of a name the customer's organisation registered authorises runs for
30 days (`PARITY_MANAGED_VERIFICATION_DAYS`) after its last successful check. A check can be
repeated by an admin at any time, and the periodic job re-checks every such verification 7 days
after its last check (`PARITY_MANAGED_RECHECK_DAYS`): a DNS-method one by lookup, an HTTP-method
one by storing a probe, and only while an executor that can carry one out is connected. A
shared-platform name follows the rules above instead. In both cases expiry is checked at
admission and at hand-out, the job carries each destination's authorised-until moment, and the
executor refuses a job past it and ends a run at it (owner, 29 November 2026: "Check authorization
expiry before admitting a run and enforce it during execution.").

- A successful re-check of a custom domain extends the verification by another 30 days.
- **A re-check that gets a definite negative answer revokes at once**: the record is gone or
  different, the URL answers anything but the token, the host has no address or a non-public one,
  the name is no longer accepted, the token is not bound to the row. A revoked verification needs
  a new challenge, with a new token; putting the old record back does nothing.
- **A re-check that could not get an answer changes nothing [confirm]**: resolver unreachable,
  host unreachable, probe not collected or not answered. It neither extends nor revokes.
- A challenge nobody met stops being accepted after 7 days.

**Abuse bound (gate G7).** Verification attempts are counted in the database, per hour: 6 per
destination, 60 per workspace, 30 per host name across all workspaces; a workspace holds at most
50 destinations. They are counted before a probe is stored. The DNS method sends nothing to the
host. The HTTP method is one GET by the executor per probe, and one probe is in flight per
destination: asking again while it is open returns the same probe and counts nothing. So the
number of requests sent to a host nobody has verified is bounded by those limits, however many
accounts ask.

**Audit.** Issuing a challenge, asking for a probe, handing it out, a first verification, a
re-check, a failed check, a revocation, a result that was ignored and a result that was an anomaly
are each written to the audit log with who did it (or that the periodic job did).

- Third-party APIs (a payment provider, a CRM) cannot be verified and are **out of scope for the
  initial managed release** (owner, 28 November 2026). Comparing against, or monitoring, services
  you do not control is a separate decision with its own abuse model.
- A proof of control today says nothing about the addresses the name resolves to later. That is
  why §5.2 applies on every request, not once.

### 5.2 The Egress Guard: every outbound request

A single module through which every request passes; no other code calls `fetch` on a customer URL.

| Layer | Rule |
|---|---|
| URL | `https` only. Plain `http` is not supported (owner, 28 November 2026): the control plane never signs an `http` destination into a job. No credentials in the URL. No IP-address literals. Port 443 by default; other ports only as verified |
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

### 5.7 One boundary: every request that can reach a customer-controlled host

Owner, 28 November 2026: "Discovery, verification and comparison requests must share the same
enforced outbound security boundary." The boundary is the executor's egress guard
(`crates/parity-executor`: `destination.rs`, `resolve.rs`, `guard.rs`, `netpolicy.rs`; §5.2 and
`infra/executor/ARCHITECTURE.md` §3): name rules, exact scheme + host + port on a signed list, the
address validated in the same lookup the connection uses, no redirect followed, no proxy. Owner,
29 November 2026: "All customer-directed HTTP requests, including discovery and verification, must
pass through the hardened executor boundary." This is every kind of request, found by reading and
searching `apps/web` and the crates on 28 November 2026 and brought up to date on 29 November:

| Kind of request | Who sends it | Where it is enforced | Status |
|---|---|---|---|
| **Comparison requests** of a managed run (baseline and candidate, replays, the engine's credential preflight, state reads) | The executor's run process, through `GuardedTransport`, the engine's only transport | The egress guard, on every request; the signed job's destination list and each destination's authorised-until moment | Built and tested locally (`infra/executor/ARCHITECTURE.md` §6.1). Not deployed |
| **Verification probe** (the well-known HTTP token, §5.1) | **The executor**, in a probe process of its own, as a signed probe. Never the control plane | The same egress guard, by construction: `GuardedTransport` is the crate's only transport and is constructed in two places, for a run and for a probe, by the same function (`infra/executor/ARCHITECTURE.md` §9.3) | **Built on both sides and tested locally**, the two together with the real binary (`managed-e2e.test.ts`). Never against a real host or real DNS. Not deployed |
| **Verification by DNS** (the TXT record and the host's addresses, §5.1) | The control plane, to the DNS-over-HTTPS resolver the operator configures | Not a request to a customer host: the destination is the resolver, fixed by configuration; the customer's name is a validated query parameter and the answer is data that is never connected to. Kept there by the owner's decision of 29 November 2026 on three conditions (§5.1) | Built; the three conditions tested (`managed-dns.test.ts`). Never run against a real resolver |
| **Description discovery** (probing the conventional OpenAPI addresses of a verified baseline, §1.1, §15) | To be: the executor, as part of a run or as its own job kind | To be: the egress guard, and only for an origin on the signed list | **Does not exist** anywhere in `apps/web`. When it is built it must be an executor job; a `fetch` of a description URL from the web application would fail `managed-boundary.test.ts` |
| **Importing a description, cURL command, HAR or Postman file** (§1.1) | Nobody: the content is supplied by the browser | — | Does not exist in `apps/web`. "Import from a URL" must not be added there; see the row above |
| **State preparation** (`state.reset` / `seed` / `verify` over HTTP, §3.1) | The executor's run process | The egress guard (they are requests of the run); command steps are refused in a managed plan | Built in the engine; reachable only through a run |
| **Redirect targets** | Nobody: a redirect is a response the engine compares, never followed | The guard does not follow; a later request for the target meets every check again | Built and tested |
| **Webhooks or callbacks to a customer's URL** (run finished, a difference found) | — | — | Do not exist. Notifications are email, through the email provider |
| **Links and images from a stored report** (`ci.url`, a scenario's URL) | The customer's own browser, if a person clicks a link | The application never fetches them: they are validated as `http(s)` and rendered as text or links (`server/schemas.ts`, `server/ingest.ts`); there is no image proxy and `next/image` has no remote pattern | Built |

**The search, and what it found.** Every file under `apps/web/src`, `apps/web/cloudflare` and
`packages/email/src` was searched for anything that can open a connection (`fetch` and injected
fetches, sockets, `node:http` and its relatives, `cloudflare:sockets`, WebSocket, the client
libraries in use). Twelve files match; they are listed with their destinations in
`apps/web/tests/managed-boundary.test.ts`, which fails when the list changes:

| Call site | Connects to | Destination taken from a customer? |
|---|---|---|
| `server/adapters/dns` | The DNS-over-HTTPS resolver (`PARITY_MANAGED_DOH_URL`) | No: the customer's host name is a query parameter |
| `server/adapters/blob/r2.ts` | Cloudflare R2, the configured endpoint | No |
| `server/adapters/billing/stripe.ts` | Stripe, the configured API base | No |
| `server/adapters/analytics/posthog.ts` | PostHog, the configured host | No |
| `server/adapters/identity/clerk.ts`, `proxy.ts` | Clerk | No |
| `server/adapters/database/pg.ts` | PostgreSQL (`DATABASE_URL`) | No |
| `packages/email` (Resend provider) | Resend | No |
| `lib/api-client.ts`, `lib/demo/data.ts`, `components/site/docs-search.tsx` | This application, from the browser | No |
| `cloudflare/worker.ts` | Nothing: it hands the inbound request to the application | — |

**Finding: one.** The control plane's own HTTP probe of the well-known URL
(`server/adapters/probe`, used by `verification.ts`) was the only code in the web application that
requested a user-supplied URL outside the executor. It is **deleted**, with its setting
(`PARITY_MANAGED_HTTP_PROBE`). Nothing else was found: there is no discovery, no import from a URL,
no webhook delivery and no image or link fetch on the server side.

**What this table is not.** It is a statement about source code read on one day and a test that
watches `fetch` and socket connections in a Node process. It does not show what a deployed Worker
does, and it would not notice a dependency that opens a connection of its own.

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

**What is implemented (28 November 2026), and what is not.** Only "use for this run only". The
stored-credential design above (a per-workspace data key, a key-encryption key) is **not built**.
For a run:

- The credentials arrive in the body of `POST /api/orgs/:org/managed/runs`. **Plaintext exists on
  the control-plane side in exactly one place: the memory of that one request**, from the moment
  its body is read until it returns.
- Before anything is written, they are sealed to the executor's X25519 public key
  (`crypto_box_seal`: X25519, XSalsa20-Poly1305) together with the job id, the tenant id and the
  nonce, so the box cannot be attached to another job. The control plane holds no key that opens
  it. The byte buffer that held the plaintext is wiped; the JavaScript strings of the parsed body
  cannot be wiped and live until the request's memory is collected.
- The database holds the sealed box and the credentials' **names**; the audit log holds the names.
  No log line, error message, API response, poll response or ledger entry holds a value. Proven by
  searching all of them for the secret after a run, in `managed-dispatch.test.ts` and, with the
  real executor, in `managed-e2e.test.ts`.
- The sealed box is deleted from the row when the run ends, however it ends.
- On the executor: the supervisor opens the box, writes the values to the run process's standard
  input and wipes its copy; the run process holds them until it exits
  (`infra/executor/ARCHITECTURE.md` §4).

---

## 8. Limits, metering and spend

All limits are entitlements: values in configuration, enforced on the server, never only in the UI.
The numbers are starting points for review, not commitments. This section is the specification;
**what is built of it, locally and gated off, is described in §16** (admission, the limits a job
carries, the ledger's reservation and settlement), and what is not built is named there. Nothing
is billed. The authoritative statement of the commercial model is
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

**Billing rules decided on 29 November 2026** (owner, message of 00:05 UTC, section "Managed
execution billing", quoted whole):

> "Credential preflight is mandatory for managed comparisons."
> "Count its execution time toward actual per-second runner usage. Do not introduce a separate
> per-request fee."
> "Do not charge customers for destination ownership verification, queue time or infrastructure
> failures attributable to x1991 Labs."
> "Customer-caused configuration failures should terminate promptly, with clear diagnostics and
> accurate usage accounting."
> "Enforce spending reservations and hard spending limits across preflight and execution."

How each is implemented, and the test that holds it, is in §16.3. In one paragraph: the one meter
is the runner-second, which is the life of the run process and therefore includes the engine's
credential preflight; a plan that switches the preflight off is refused before anything is
reserved, and again by the executor before anything is sent; there is no per-request, per-run or
per-verification charge anywhere in the ledger; a run stopped by rejected credentials or by an
authorisation that ended is billed for the seconds it used and says what to correct; the
reservation and the spending limit are sized from the run's maximum duration, which the executor
counts from the start of the run process, preflight included.

**Where the first and the fourth of these are not met.** "Mandatory" is implemented as "cannot be
switched off". The engine's check is made with the plan's own reads, and only with a scenario
that is a plain read: a `GET` that is expected to succeed, does not say which status it expects,
and has no setup steps and no identifier to be found first. A plan in which no scenario is one
gives the check nothing to ask, with the setting on. Run with credentials an environment rejects,
such a plan does not "terminate promptly": every scenario is sent and the whole run is billed.
Shown with the real binary: six reads that each carry `expect: {status: 200}`, a baseline that
answers 401 to the token it was given, twelve requests sent, six scenarios reported as changed, no
`preflight` member in the report
(`executor::a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so`;
`managed-e2e.test.ts`, "a plan that gives the credential check nothing to ask…"). What is built
for it: the run process says so in its result and the run's record says `not_checked`, with what
the plan would need, never a successful check (§16.3). What is not built: refusing such a plan, or
checking it some other way. The engine is frozen, so its check was not changed. **The owner's
decision: §14, row 30.**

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
**No gate has passed.** "Proven locally" below means a named test was executed on a developer
machine (macOS, loopback, PostgreSQL 17 in a local container); it is evidence about the code, not
about a deployment. Executor tests are `crates/parity-executor` (`file::name`); control-plane tests
are in `apps/web/tests/` (file, then the test's title in quotes or its group).

| Gate | What must be shown | Proven locally (as of 29 November 2026) | Not proven: needed before the gate can pass |
|---|---|---|---|
| G1 Conformance | CLI and cloud executor produce equal reports on the conformance suite (§4) | Partial: `executor::the_executor_reaches_the_same_verdicts_as_the_engine_run_directly` (four requests). The end-to-end test stores an executor report through ingestion and reads the expected verdict back | The conformance suite of §4 through the executor. The engine is being reworked; this gate waits for it |
| G2 Destination safety | Tests T4 and T8 of §5.6, plus: from the deployed executor, with the guard disabled in a test build so the platform is what is being tested: requests to loopback, each private range, link-local and metadata addresses, carrier-grade NAT, unique-local IPv6, a public name resolving to each of those, and a redirect to each of those, **all fail**. Then the same with the guard enabled. Any success is a stop | The code layers. Executor: every range by name and by redirect fails (`infra/executor/ARCHITECTURE.md` §6.1). Control plane: it sends nothing to a customer host at all (G2c); the same address rule in TypeScript against the executor's own lists (`managed-address-policy.test.ts`); a host resolving to any such address is not verified by DNS (`managed-verification.test.ts`: "a host that resolves to a non-public address is not verified, whatever its TXT record says"), and a probe result that claims a match at a non-public address verifies nothing (`managed-probes.test.ts`: "a "matched" that contradicts itself, or names an address that is not public, verifies nothing"). The probe's own path through the guard: every forbidden range by name, a mixed answer, an address literal and a redirect send nothing or are not followed (`probe::a_name_resolving_to_each_forbidden_range_sends_nothing`, `probe::an_address_literal_or_denied_name_is_refused`, `probe::a_redirect_is_reported_and_never_followed`); with the real binary, `managed-e2e.test.ts` "a stub that answers the wrong token, redirects, or sits at a forbidden address verifies nothing, and no run is admitted" | Everything on a real host and network: the firewall alone, the code alone, real routable private ranges, real DNS, for a run's requests and for a probe's |
| G2b Connection-time enforcement | A name that answers a public address to the validator and a private or canary address a moment later never causes a connection to the second address, on first requests and on redirect hops, over IPv4 and IPv6 | Executor, in code, IPv4, IPv6, HTTPS, first requests and after redirects (`guard::dns_rebinding_*`). The probe that replaced the control plane's verification GET goes through the same resolver and client: `probe::dns_rebinding_public_first_then_private_never_reaches_the_private_address`, `probe::dns_rebinding_over_ipv6_never_reaches_the_private_ipv4_address`, `probe::dns_rebinding_private_first_is_refused_and_proves_nothing_about_the_token` (all over TLS) | The same from a real network with a real rebinding DNS server, for a run's requests and for a probe's. The control plane's verification GET, which did not have this property, **no longer exists** (G2c) |
| G2c One boundary | Nothing but the executor sends a request to a customer-controlled host: verification, discovery and comparison requests all pass the egress guard (§5.7) | `managed-boundary.test.ts` (8 tests): every outbound call site in the application is on a list with its destination, and a new one fails; with `fetch` and socket connections recorded, verification by both methods, a run from admission to result, the periodic job and every managed route contact only the configured DNS resolver; no setting makes the application fetch a well-known URL; without an executor that carries out probes, the HTTP method verifies nothing. The DNS lookup, which stays in the control plane by the owner's decision of 29 November 2026: `managed-dns.test.ts` (10 tests): the name asked about is validated before anything is sent, the resolver is the operator's setting and nothing a workspace sends can choose it, and nothing an answer names is ever connected to. The executor's side: a probe's request and a run's requests both go through `GuardedTransport` (`infra/executor/ARCHITECTURE.md` §3 and §9.3). With the real binary: `managed-e2e.test.ts` "plain http is refused before anything reaches the executor" and the group "verification probes carried out by the real executor", in which every request a stub sees during verification is a probe's, without a credential | On a deployed Worker (a test in Node watches `fetch` and sockets; it is not the Workers runtime). Dependencies that open connections of their own. A real resolver. Discovery, which does not exist |
| G3 Authorisation | An unverified host, an expired verification, another workspace's verified host, and a verified host whose DNS now points at a private address are all refused | All four, at both layers. Control plane: `managed-dispatch.test.ts` "an unverified host, an expired verification, a revoked one and another workspace's verified host are all refused, and nothing is reserved"; "a verification withdrawn after admission stops the run at hand-out"; `managed-verification.test.ts` "a verified host whose DNS now points at a private address is revoked by the re-check" and the "ownership scope" group; for shared-platform names, `managed-probes.test.ts` "authorises that origin for that organisation only: not a sibling deployment, not the platform, not a sub-domain, not another port, not another organisation" and "authorises nothing after its expiry: at admission, at hand-out, and in the job the executor enforces"; for the token, the "a token is bound…" group (5 tests); plain http: `managed-verification.test.ts` "plain http is not a managed-execution destination". Executor: `executor::a_tenant_cannot_target_a_host_its_job_does_not_list`, `…an_expired_verification_refuses_the_job`, `…a_verified_host_whose_dns_now_points_at_a_private_address_sends_nothing`. An authorisation that ends during a run: `executor::a_verification_that_expires_during_a_run_ends_the_run_promptly_and_bills_the_time_used`; `managed-dispatch.test.ts` "an authorisation that expires during a run: stopped by the executor, the customer's to renew, billed for the time used". Together, with the real binary: `managed-e2e.test.ts` "a plan that names a host this workspace did not verify is refused by the executor"; "two destinations are verified by the HTTP token the executor fetched, then a managed run to them is admitted and completes"; "an eight-hour authorisation that runs out during a run: the real executor stops sending at that moment, and the time used is billed" (after which the next run is refused at admission, `destination_expired`) | Real DNS: **no DNS query has ever been sent to a real resolver.** The DNS-over-HTTPS answer parser is tested against a stand-in. **No verification probe has been sent to a real host**: the real binary has carried out probes only against TLS servers on loopback, as a `test-hooks` build |
| G4 Credentials | No credential appears in any log, queue message, Workflow parameter, report, API response or analytics event in a traced run; cross-tenant access attempts fail | The database, the audit log, the ledger, API responses, error responses, the poll response and the executor's log are searched for the secret after a run: `managed-dispatch.test.ts` "credentials never reach the database, the audit log, the response or an error"; `managed-e2e.test.ts` (real executor; each token reaches only its own server); two tenants' jobs carry only their own (`…"two tenants: each job carries only its own tenant, destinations, plan and credentials"`); cross-tenant requests are 404 for every managed route (`tenancy.test.ts`) | Cloudflare's own logs and traces, analytics, a traced run on the real host; swap and core dumps on the executor. There is no queue and no Workflow in the implementation (§16), so those two items no longer exist |
| G5 Limits | Each limit in §8 refuses or stops a run that exceeds it, with the limit named; the kill switch stops new runs within one minute | Executor-owned limits (`infra/executor/ARCHITECTURE.md` §6.1). Control plane: concurrency, daily ceilings per workspace and per deployment, plan size, each named (`managed-dispatch.test.ts`, "admission" group); the kill switch stops hand-out with the next poll and refuses admission, by stored switch and by environment (`…"the kill switch"` group, 4 tests) | Requests per second per host **across workspaces** is not built (the executor paces per run). The one-minute bound on real infrastructure. Memory and CPU ceilings on the executor host |
| G5b Metering and spend | Recorded runner-seconds equal measured run durations rounded up, with no run missing or counted twice; queue time and `platform` failures are priced at zero; with more simultaneous runs than a spending limit can cover, exactly those that fit are admitted; a run that reaches its reservation is stopped and is not reported as a pass | `managed-dispatch.test.ts`: "a completed run: whole runner-seconds rounded up, queue time recorded and not billed"; "a result delivered twice, or five times at once, is settled once"; "an executor fault is ours"; "a lease that runs out is ours"; "the hard spending limit admits exactly the runs it can cover, however many arrive at once" (12 at once, room for 3 → 3); "a run stopped by its time limit is billed up to its reservation and no further, and is not a pass"; "never more is metered than the time since hand-out". The rules of 29 November 2026 (§8.1), in the group "billing rules: the credential preflight is mandatory and is runner time like any other" (18 tests): a plan whose `execution.preflight` switches the check off is refused at admission and nothing is reserved; a member named `preflight` anywhere else in a plan is not the setting; the shapes of plan known to cost the parser many seconds inside the size limit are each read, or given up, in under five (§16.2: measured, not proven for every plan); rejected credentials end the run as the customer's, billed for the runner-seconds used with the rest of the reservation released; credentials that were not established do not stop a run and are never recorded as accepted; a run whose check had nothing to ask is billed like any run and recorded as `not_checked`; "there is no per-request fee: the bill depends on runner time and on nothing else a result reports"; "the reservation and the hard limit cover the whole run, preflight included…"; "a run refused for lack of budget makes no request at all…". A probe is never billed: `managed-probes.test.ts`, "destination ownership verification is never charged for" (4 tests). In the crate: `executor::the_time_limit_covers_the_preflight_too`, `executor::credentials_an_environment_rejects_stop_the_run_before_any_scenario_and_only_that_time_is_billed`. `executor::a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so`. With the real executor: `managed-e2e.test.ts` (reservation, settlement, hold released; the group "billing rules with the real executor", 5 tests) | Against measured durations of real runs under load; a week of reconciliation between the executor's reports and the ledger |
| G6 Cancellation | Cancelling stops new requests within one request, runs teardown, stores a partial report marked cancelled | Executor (`infra/executor/ARCHITECTURE.md` §6.1). Control plane: the signed cancellation, under its own context (`managed-dispatch.test.ts`, "cancellation" group). Together: `managed-e2e.test.ts` "a cancellation signed here stops the real executor; the partial run is billed for the time it used" | On the deployed pair, with real latency between them |
| G7 Abuse | A workspace cannot use verification, discovery or runs to make more than a bounded number of requests to a host it has not verified | Verification: per destination, per workspace and per host across workspaces, counted before a probe is stored, one probe in flight per destination, and a limited attempt stores nothing for the executor to send (`managed-verification.test.ts`, "a workspace cannot make this service send many requests…", 3 tests). Runs: an unverified host is refused before anything is stored | Discovery does not exist yet. The bound under real concurrency from many accounts |
| G8 Cost | A week of synthetic load on the real executor stays within the agreed budget, and yields the measured cost per runner-second against which the provisional rate (§8.1) is confirmed or changed | Nothing | All of it. Includes what holding a poll open costs on Workers, which is not measured (§16) |
| G9 Mutation | Writing requests are impossible without all three authorisations of §6 | The control plane signs `allow_mutations: false` into every job, unconditionally; the executor sends writes only when the signed job says so (`guard::writing_methods_are_sent_only_when_the_job_allows_them`) | The three authorisations of §6 are not built. Until they are, managed execution is read-only by construction |

Not a gate, but the same kind of statement: **with the managed execution gate shut, every route
this work added answers `503 managed_execution_disabled`** to a fully authorised caller, and nothing
is written (`managed-dispatch.test.ts`, "managed execution stays off", which finds the routes by
reading the source so that a new one cannot be forgotten: eleven route files, fourteen handlers,
`/api/v1/executor/probe-results` among them, called with a correctly signed probe result).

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
| 4 | **Verification methods**: DNS TXT record and well-known HTTP token, both | **Decided (owner, 28 November 2026):** both, "with defined ownership scope and expiry". Scope is defined in §5.1. Expiry: eight hours for a shared-platform name is decided (row 21); thirty days for a custom domain is still a proposal (row 13) |
| 5 | **Limits and free allowance** (§8): 5 managed runs a day, 50 scenarios, 500 requests, 3 minutes on Free | **Superseded (owner, 28 November 2026).** Free has no general-purpose managed execution. The Pro and Team limits in §8 remain starting values |
| 6 | **Response bodies not stored unless the workspace opts in** | **Decided in substance**: differences-only was approved as the upload default; the same rule applies to managed runs, with outline as the stricter option |
| 7 | **Engine in the cloud**: WebAssembly in a Worker, or the native binary | **Changed by §5.5**: the native engine in the external executor is recommended, which makes this moot for the first release. Open only if a Workers-only executor is chosen later |

| 8 | **Commercial model**: Free / Pro $9.99 a month, one user / Team per seat; managed execution billed separately per runner-second | **Decided (owner, 28 November 2026)**, with two figures not final: Team at $19.99 a seat is proposed, and the rate of $0.00005 per runner-second is a provisional reference to be benchmarked (G8). No live billing until authorised |
| 9 | **Billing behaviours** (§8.1): per-second metering, atomic reservations, hard spending limits, no charge for queue time or for failures attributable to us, per-run cost, monthly consolidated invoice, promotional credits, accounting independent from Stripe | **Decided (owner, 28 November 2026)** as requirements. Metering, reservations, the hard limit, settlement and promotional credits are built locally in the usage ledger (§16; `apps/web/tests/usage-ledger.test.ts`); nothing is invoiced and no payment provider is involved. The definition of a runner-second as the life of the run process, preflight included, follows from row 27. Open: the cases of "attributable to us" in row 16 that the owner's words of 29 November do not name |
| 10 | **A new account's first managed comparison**, now that Free has no managed execution (§1) | **Open** |
| 11 | **Which origins need the DNS record** (§5.1). Revision 2 required it for plain-http origins and for every name under a shared-platform suffix | **Decided (owner, 28 November 2026): none.** "Allow exact-origin HTTPS token verification for shared-platform hostnames, including Vercel and Heroku, with short-lived authorization. DNS verification must not be mandatory for developers using preview deployments." Implemented: both methods for every https origin; plain http is not a destination (row 19) |
| 12 | **What "a failed re-check revokes" means** (§5.1): a definite negative answer revokes at once; a re-check that could not get an answer neither extends nor revokes | **Implemented; to confirm** |
| 13 | **Expiry and re-check periods** for a name the customer's organisation registered (§5.1): 30 days, re-checked by the periodic job after 7; an unmet challenge lasts 7 days. All three are configuration | **Implemented with the proposed 30 days; to confirm** |
| 14 | **The verification GET is not protected against DNS rebinding** (§5.1) | **Decided (owner, 28 November 2026):** "Move destination verification into the hardened executor. Do not accept DNS rebinding exposure in the control plane, even for a single unauthenticated GET." And **(owner, 29 November 2026):** "Approve implementing the executor-side verification probe now." Implemented on both sides: the control plane's probe is deleted and the check is a signed job the executor carries out through its egress guard (`infra/executor/ARCHITECTURE.md` §9). Tested locally, the two together with the real binary; **not against a real host or real DNS** |
| 15 | **A job is handed out once** (§16). A hand-out whose response is lost fails the run as ours when the lease ends (up to maximum duration + 6.5 minutes later). Handing out again needs an acknowledgement the protocol does not have | **Implemented; to confirm** |
| 16 | **Who pays, case by case** (§16.3): the table there. In particular: a cancellation by the operator's kill switch is ours; a run refused because its credentials would not open is ours; a run refused because of its plan or an unverified host is the customer's and costs nothing | **Decided in part (owner, 29 November 2026):** "Do not charge customers for destination ownership verification, queue time or infrastructure failures attributable to x1991 Labs." "Customer-caused configuration failures should terminate promptly, with clear diagnostics and accurate usage accounting." The rows of §16.3 that those words name are decided. **To confirm**, because they are not named there: that a cancellation the customer asked for is billed for the time used; that a run refused before anything was sent costs nothing even when the cause is the customer's plan; that a job whose sealed credentials would not open is ours |
| 17 | **How much of the responses a managed report carries.** §9 and decision 6 say a managed run stores differences and metadata by default. Until 29 November 2026 the executor returned the whole report, because the job had no field to say otherwise | **Implemented (29 November 2026), following decision 6.** The job carries `share`; the executor reduces the report with the engine's own reduction before it leaves the run process; the control plane signs `differences` unless the run asks for `outline` or `full` by name (`share` in the request). The report is still redacted by the engine, redacted again on ingestion and encrypted at rest. **To confirm:** that asking for `full` in the run's request is the "workspace opts in" of decision 6 (any member who can start a run can ask; an upload from the command line works the same way), or whether `full` should need an administrator or a workspace setting |
| 18 | **A managed run's report counts against the workspace's upload quotas** (runs per day, storage), because it goes through the same ingestion path. A report refused there does not undo the run or its bill; the run says why it has no report | **Implemented; to confirm** |
| 19 | **Plain `http` destinations** | **Decided (owner, 28 November 2026):** "can remain unsupported in managed execution initially". Implemented: refused everywhere with `plaintext_unsupported`; the `allow_plaintext` opt-in and the DNS-only path for http are removed |
| 20 | **Token binding** | **Decided (owner, 28 November 2026):** "Bind verification tokens to the requesting organization, exact origin and expiry. Never extend authorization to sibling deployments or parent domains." Implemented: the token is an HMAC over organisation, origin, challenge and expiry, checked before a check starts and before a verification is written (§5.1) |
| 21 | **How long a shared-platform verification lasts** | **Decided (owner, 29 November 2026): eight hours.** "Approve eight-hour authorization for exact-origin HTTPS token verification on shared-platform hostnames." "Reverification and expiration must be enforced. Authorization must never extend to parent domains, sibling deployments or subdomains." Implemented: the default of `PARITY_MANAGED_SHARED_VERIFICATION_HOURS` (1 to 168); exact origin only; never extended automatically (§5.1) |
| 22 | **Renewing a shared-platform verification**: only by an administrator asking for the check again; the same published token renews it until the token's own expiry (7 days), then a new challenge is needed | **Implemented; to confirm.** Stricter alternative: a new challenge for every renewal (a redeploy every 8 hours). Looser: a token that never expires while the name stays verified, as for a custom domain |
| 23 | **A custom domain's token has no end while the verification is kept up**: the periodic job extends it for as long as the same record or file stays published. The token's signed expiry governs the first verification, and every renewal on a shared platform | **Implemented (unchanged behaviour); to confirm** against "bind … to … expiry". Alternative: a token that must be replaced every N days on a custom domain too |
| 24 | **The DNS lookup stays in the control plane** (§5.1, "The DNS lookup, analysed"): it asks a fixed public resolver and connects to nothing the answer names | **Decided (owner, 29 November 2026):** "Keep DNS TXT verification in the control plane, provided it uses the fixed trusted resolver, validates query inputs and never connects to addresses returned by DNS." Implemented, each condition tested (`managed-dns.test.ts`). Never run against a real resolver |
| 25 | **Until the executor implements the probe, a shared-platform name cannot be verified in practice**, and a custom domain only by DNS | **No longer the case as of 29 November 2026**: the executor implements the probe (row 14). What remains true is narrower: nothing has been verified against a real host, because no executor is deployed |
| 26 | **The executor's probe**: the wire format, the capability an executor advertises, and its checks, as in `infra/executor/ARCHITECTURE.md` §9 | **Implemented on both sides (29 November 2026)** on the owner's decision to implement it ("Approve implementing the executor-side verification probe now."). The row asked for a review of the protocol before both sides were pinned to it; **no such review is recorded.** Both sides are now pinned to it by vectors the crate generates. Open: whether the owner wants to review the format (`ARCHITECTURE.md` §9.1) before anything is deployed, while changing it is still free |
| 27 | **The credential preflight in a managed run, and how it is billed** | **Decided (owner, 29 November 2026):** "Credential preflight is mandatory for managed comparisons." "Count its execution time toward actual per-second runner usage. Do not introduce a separate per-request fee." "Enforce spending reservations and hard spending limits across preflight and execution." Implemented: a plan that switches it off is refused at admission (`400 preflight_required`) and, whatever admission made of the plan, by the executor before anything is sent (`preflight_disabled`); its time is runner time; the ledger has one meter (§16.3). Implemented as "cannot be switched off", which is less than "every managed comparison is checked": row 30 |
| 28 | **Authorisation expiry during a run** | **Decided (owner, 29 November 2026):** "Check authorization expiry before admitting a run and enforce it during execution." Implemented: checked at admission and at hand-out; the executor refuses a job past it and ends a run at that moment (`limit_exceeded`, `verification_expired`), the customer's to renew, billed for the time used (§5.1, §16.3). That such a run is billed for the time it used is this document's reading of "accurate usage accounting"; the owner's words do not name the case |
| 29 | **A managed run whose credential check establishes nothing** (neither accepted nor rejected: the check reached only operations that answer anyone). The owner's words on the engine's check, 29 November 2026: "A successful public request must not be treated as proof that configured credentials work." "Do not introduce false authentication failures for mixed public/private APIs." "If credential validity cannot be established within the six-request limit, communicate the uncertainty rather than fabricating a successful preflight." | **Implemented; to confirm.** The run is not stopped, is billed like any run, and its record says `not_established` for that environment with the engine's own account (`credential_check`, §16.3); nothing is ever recorded as `accepted` unless the engine's report says exactly that. Alternative the owner may prefer, given that the preflight is mandatory: stop such a run before its scenarios (it would then be impossible to run a managed comparison of an API whose reads all answer anyone, unless the plan names a protected read) |
| 30 | **A plan that gives the mandatory credential check nothing to ask.** The engine makes its check with the plan's own plain reads only (a `GET` that is expected to succeed, does not pin its status, and has no setup steps and no identifier to be found first: `crates/parity-engine/src/runner.rs`, `check_credentials`; the same rule on the main line at `293c40e`). A plan in which every read carries `expect: {status: 200}`, or is a `HEAD`, has none. With the setting on, such a plan is run against an environment that rejects its credentials to the last scenario, and the whole run is billed: the effect of `execution.preflight: false`, which is refused. Found by the independent review of 29 November 2026 and reproduced with the real binary (§8.1). The owner's words that bear on it, 29 November 2026: "Credential preflight is mandatory for managed comparisons." "Customer-caused configuration failures should terminate promptly, with clear diagnostics and accurate usage accounting." "If credential validity cannot be established within the six-request limit, communicate the uncertainty rather than fabricating a successful preflight." | **Open; implemented one way meanwhile.** Built: the run is not refused and not stopped; the executor's run process says the check asked nothing (`credential_check: "nothing_to_ask"` in its result, from `child.rs::credential_check_can_ask`, the engine's rule restated in the one direction that is certain), and the run's record says `not_checked` for both environments with what the plan would need. It is told after the run, not before: admission does not load scenarios. Never recorded as a successful check. **To decide:** (a) keep this: the customer is told, and pays for the run; (b) refuse such a plan in the executor before anything is sent (`refused`, nothing billed; a small change in `child.rs::prepare`, where the rule already is): then a managed comparison needs at least one plain read, and a plan made only of pinned reads, `HEAD`s or scenarios with setup cannot run until one is added; (c) change the engine's check so that it can use such reads: an engine change, which this work may not make while the engine is frozen. The engineering recommendation is (b) if "mandatory" is meant strictly, because (a) leaves a way to the outcome the owner ruled out; (a) was built because refusing plans that run today is a product decision |
| 31 | **Reading a customer's plan at admission.** To refuse a plan that switches the credential preflight off at admission, with the reason, the control plane parses up to 256 KiB of the caller's text with a general YAML parser (`yaml`) on the request's own thread, before anything is reserved. Four ways of making that parser spend between three and forty-five seconds of processor time on a plan inside the size limit have been found in three rounds on 29 November 2026 (§16.2); each is closed, and what remains is measured (1.3 seconds for the slowest shape found, a fifth of a second for an ordinary plan), not proven: the parser is not ours | **Open; bounded meanwhile.** Built: the plan is fed to the parser piece by piece and reading stops at 130 levels of nesting, at 1,000 blank or comment lines in a row, at the first error and at a second document; one schema; no duplicate-key check. A plan on which reading stops is admitted and left to the executor, like any plan this side cannot read. Unreachable while the gate is shut. **To decide:** (a) keep this, and accept that a fifth way may be found; (b) replace the general parser at admission with a reader written for the one setting, which gives a bound that can be proven and reads fewer spellings of the setting (the rest are refused by the executor, later and less directly); (c) refuse at admission, rather than admit, a plan on which reading stopped (a new refusal; most such plans the executor refuses anyway, but one with a thousand comment lines in a row and the check left on is an ordinary plan that runs). The stop that does not depend on any parser is the Worker's own: `apps/web/wrangler.jsonc` gives a request 15 seconds of processor time in staging and in production (`limits.cpu_ms`) and the platform ends one that takes more. It has never been exercised: no Worker serves these routes. The engineering recommendation is (a), with that limit confirmed on a deployed Worker before the gate opens |
| 32 | **What reading a plan may cost the executor.** The run process reads the plan with the engine's own parser, which is the authority and is frozen. That parser takes time quadratic in the depth of nested flow sequences before it refuses them (flow sequences nested 110,000 deep, inside the 256 KiB a configuration may be: 101 seconds in an unoptimised build through the supervisor, then `refused: plan`, unbilled), and it expands every alias in full: a plan of 7.7 KB in which a list of 1,500 members is aliased 1,500 times is a valid plan of 2.25 million values, read in 5.9 seconds in an unoptimised build; the cost is the product of the two numbers, in memory as well as time. The owner's words that bear on it, 29 November 2026: "Customer-caused configuration failures should terminate promptly, with clear diagnostics and accurate usage accounting." | **Open; time bounded meanwhile, memory not.** Built: the run process gives reading a plan ten seconds (`child.rs::PLAN_READ_LIMIT`); a plan that takes longer is refused (`plan`, saying so), unbilled, and nothing is sent. **Not built: any limit on what a plan's aliases expand to.** By that arithmetic a plan well inside the size limit can ask the run process for more memory than the host has before the ten seconds are up (nothing larger than the 2.25 million values was tried); the unit file's memory ceiling is for the whole service, not for one run, and is design only (`infra/executor/ARCHITECTURE.md` §7). **To decide before the gate opens:** (a) a limit in the engine's parser on the number of values a plan expands to (an engine change, when the engine can be changed); (b) the same count made by the executor before the engine reads the plan (in this crate; the number is a product decision: what is the largest plan a customer may write with aliases?); (c) the per-run memory ceiling the deployment plan already specifies, so that such a plan ends its own run process and nobody else's; and whether a plan refused after ten seconds of reading should be billed for them. The engineering recommendation is (c) in any case and (a) when the engine is next opened |
| 33 | **A managed run whose report this application refuses to store.** Since 29 November 2026 a report that says it carries more of what the APIs returned than the run asked for (or does not say how far it was reduced) is not stored (`executor.ts::storeReport`; decision 6, row 17). The executor reduces every report to the level in the signed job, so this is a second check that a correct executor never fails | **Implemented; to confirm.** Such a run is recorded as it ended, with `report_status: rejected` and the reason, and is **billed like any run**, as a run is whose report is refused as invalid or over a storage quota. If an executor of ours ever returns such a report the fault is ours, and the owner has said: "Do not charge customers for destination ownership verification, queue time or infrastructure failures attributable to x1991 Labs." Alternative: settle such a run at zero as a platform failure |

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

---

## 16. The control plane, as implemented (28 November 2026, updated 29 November)

Local only, behind the managed execution gate and the `managed_execution` entitlement. Code:
`apps/web/src/server/managed/` (`hosts.ts`, `address-policy.ts`, `challenge.ts`,
`verification.ts`, `probes.ts`, `probe-dispatch.ts`, `runs.ts`, `executor.ts`, `wire.ts`), adapter
`adapters/dns` (the HTTP probe adapter is deleted), migrations
`20261128210000_parity_managed_execution`, `20261129000000_parity_managed_probes` and
`20261129010000_parity_managed_run_report` (two columns on a run: `share` and `credential_check`;
applied to no remote database). Operating it:
`docs/operations/managed-execution.md`.
The executor's side of the same protocol: `infra/executor/ARCHITECTURE.md`.

### 16.1 Routes

Every one answers `503 managed_execution_disabled` while the gate is shut.

| Route | Who | What |
|---|---|---|
| `GET /api/orgs/:org/managed/destinations` | Any member | Origins, their challenges and state |
| `POST /api/orgs/:org/managed/destinations` | Admin | Issue the challenge for an `https` origin: `{ url, method: "dns" \| "http" }` |
| `POST /api/orgs/:org/managed/destinations/:id/check` | Admin | Check: first verification or re-check. DNS method: `200` with what was found. HTTP method: `202`, `check.outcome: "pending"`; the executor makes the request and the destination changes when its signed result arrives. `503 verification_probe_unavailable` when no executor that carries out probes is connected |
| `DELETE /api/orgs/:org/managed/destinations/:id` | Admin | Revoke |
| `GET /api/orgs/:org/managed/runs` | Any member | Runs, newest first |
| `POST /api/orgs/:org/managed/runs` | Member | Admit a run: `{ project, baseline, candidate, plan: { config, files }, credentials?, max_duration_s?, share? }`. `share` is `differences` (the default), `outline` or `full`: how much of the responses the stored report carries. `400 preflight_required` when the plan's `execution.preflight` is anything but `true` |
| `GET /api/orgs/:org/managed/runs/:id` | Any member | State, how it ended, what its credential check established or that it asked nothing (`credential_check`), what it reserved and cost |
| `POST /api/orgs/:org/managed/runs/:id/cancel` | Member | Cancel |
| `POST /api/v1/executor/poll`, `/progress`, `/results` | The executor's signature | The executor's protocol. A poll response carries `probes` only for an executor whose poll names the `probe` capability |
| `POST /api/v1/executor/probe-results` | The executor's signature, twice | The result of a verification probe (§5.1). Called by the crate since 29 November 2026 |
| `GET`, `POST /api/internal/managed/dispatch` | `CRON_SECRET` | The kill switch; the executor's last poll and clock skew |

There is no screen for any of it: the design is frozen and the browser flow (§1, §15) is not built.

### 16.2 A run, as built

1. **Admit.** Gate → workspace, role, entitlement → input bounds → project → kill switch → keys
   configured → both origins verified by this workspace and unexpired → the plan does not switch
   the credential preflight off (below; the plan is parsed here, last of the steps that hold no
   lock, because it is the one whose cost grows with what the caller sent) → **one transaction**: the
   ledger reservation for `maximum duration × rate` (which locks the workspace's account row, so
   admission is serialised per workspace), the concurrency limit (3), the daily ceilings (200 per
   workspace, 2,000 for the deployment), the credentials sealed, the row. Anything that fails
   leaves nothing behind, including the reservation.
2. **Hand out.** The executor polls. Verification is checked again; a destination revoked or
   expired since admission ends the run here, unbilled. The job is signed **now**: `issued_at` is
   the later of this server's clock and the poll's own timestamp, so a job can never predate the
   executor's start on the executor's clock; it expires 60 s later. The same statement starts the
   **lease**: 60 s + maximum duration + 30 s + 300 s.
3. **Run.** Progress reports update the row.
4. **Result.** Authenticated twice (the request, and the result envelope). The report goes through
   ingestion (so it is an ordinary run in the project); then, in one transaction, the ledger is
   settled, what the engine's credential check established (or that it asked nothing) is
   recorded, and the run ends.
   **Idempotent by job id and nonce**: a second delivery is acknowledged and changes nothing; five
   at once settle once.
5. **Or no result.** The periodic job closes a lease that ran out.

**The preflight setting at admission.** `runs.ts::planPreflight` parses the plan's configuration
as YAML and looks at one member: `preflight` of the mapping `execution` at the top of the
document. Absent or `true`: nothing to refuse. The boolean `false`: `400 preflight_required`.
Present and not a boolean (`no`, `off`, `yes`, a quoted word, a number, a null): the same code
with a message that says what the setting accepts, because the engine reads only `true` and
`false` there and refuses such a plan as invalid (pinned in the crate:
`lib child::other_spellings_of_false_are_an_invalid_plan_and_never_a_way_around_the_preflight`).
A query parameter, a header, a body member, a variable or a scenario called `preflight` is never
looked at; a plan this side cannot read as one mapping is not refused here at all. Until
29 November this check searched the plan's text and refused any member of that name with a value
other than `true`, wherever it sat: a request with `query: {preflight: yes}` could not be
admitted. It is **not the authority**: the engine's YAML parser is not this one (it takes U+2028,
U+2029 and U+0085 for line breaks, for one, so a plan can read differently on the two sides), and
the executor refuses a plan with the check off using the engine's own parser, before anything is
sent. Proven: `managed-dispatch.test.ts`, "a plan whose `execution.preflight` switches the check
off is refused at admission…", "a member named `preflight` anywhere else in a plan is not the
setting…", "the reading of the plan, case by case"; and, with a plan the two sides read
differently, "a plan this side reads differently from the engine is refused by the executor…"
and `managed-e2e.test.ts`, "a plan the executor itself must refuse…", with the real binary.

**What reading the plan costs.** The parse runs on the request's own thread, on up to 256 KiB the
caller wrote, with a general YAML parser (`yaml`) that was not written to be fed by an adversary.
Four ways of making that parser work far out of proportion to the size of its input have been
found, in three rounds, each inside the size limit:

1. **Keys** (the first independent review, 29 November). As first written (commit `6612f8e`) the
   parse left the parser's duplicate-key check on, which compares every key of a mapping with
   every earlier one: one mapping of some 37,000 keys cost 44 seconds of processor time in the
   test that now holds it. That check is off (`uniqueKeys: false`), and the two keys that are read
   (`execution` at the top, `preflight` under it) are counted in one pass each: either given twice
   leaves the plan `unreadable` here, as before, and a key given twice anywhere else is not looked
   for: it changes nothing about the setting, and the engine refuses a plan in which any key is
   given twice before anything is sent (pinned in the crate:
   `lib child::a_key_given_twice_anywhere_in_a_plan_is_an_invalid_plan`).
2. **Nesting** (the second review, the same day, of the repair of the first). When a nested
   collection ends, the parser hands the blank and comment lines after it to the collection around
   it and looks through them again, once for every level. Sequences nested some 65,000 deep on one
   line and followed by empty lines cost 24 to 35 seconds of processor time as the review measured
   it and 40 to 45 when it was reproduced; through admission the request was answered `201` and
   the run queued.
3. **Blank and comment lines** (found while repairing the second). A comment indented under a list
   or a mapping is compared with every blank line that precedes it there. No nesting is needed,
   and the plan can be a valid one: a block scalar, 130,000 blank lines and 26,000 indented
   comments, with the check switched off, took 14.5 seconds to read, and is then a plan that is
   refused for the setting.
4. **Tags** (the same). The parser's resolver for `!!omap` compares every member of the collection
   with every earlier one (3.4 seconds for a list at the size limit), and a `%YAML 1.1` line
   switches the whole document to the older schema that carries that resolver, and in which `no`
   and `yes` are booleans, which they are not to the engine.

The repair of the first way said here that the cost was "one parse, in proportion to the plan's
size", whatever the plan was built of. That was not true, and is withdrawn.

**What is built against them** (`runs.ts::readPlan`). The plan is given to the parser one lexical
token at a time, so that reading can stop the moment a bound is passed, before the parser has done
the work the bound is there to prevent:

- at a plan **nested deeper than 130 levels** as this parser counts (`PLAN_READ_DEPTH`): the
  document, 128 collections inside one another, and the scalar being read. 128 is where the
  engine's own parser stops ("recursion limit exceeded", pinned in the crate:
  `lib child::a_plan_nested_deeper_than_the_engine_reads_is_an_invalid_plan`), so nothing that
  could run is left unread;
- at **more than 1,000 lines in a row that are blank or hold only a comment**
  (`PLAN_READ_BLANK_LINES`). Lines inside a block or quoted scalar are its text and are not
  counted;
- before passing more than **65,536 lexemes** to the parser (`PLAN_READ_LEXEMES`). Two plans of
  the same size can allocate very different numbers of syntax nodes;
- at the first parser or composition error and at a second document. Admission discards
  composition warnings and has no need to collect a list of errors.

The document is always read with the core schema, whatever directive it carries, and no other tag
is resolved: `true` and `false` are the booleans, as they are to the engine under either directive
(`lib child::a_yaml_directive_changes_nothing_about_what_a_boolean_is`). A plan on which reading
stopped is `unreadable`, like any plan this side cannot read: it is not refused here, and the
executor, which is the authority, refuses it or runs it. A plan that exceeds the lexical budget
keeps the same executor-side credential preflight requirement and the same total size limit.

**What that changes for a customer.** Three things, all in plans that are unusual: (1) a plan
that switches the check off and is nested deeper than the engine reads, or has more than 1,000
blank or comment lines in a row, is no longer refused at admission; it is admitted and refused by
the executor before anything is sent, unbilled (`preflight_disabled`, or `plan` when the nesting
makes it invalid); (2) under `%YAML 1.1`, `preflight: no` is told what the setting accepts
(`not_boolean`) instead of that it was switched off, and `preflight: yes` is refused the same way
instead of admitted and then refused by the executor as an invalid plan; (3) a plan carrying a
`!!omap` or `!!set` tag that the parser used to reject is now read, and refused for the setting
if it switches the check off. In 152 plans given to both sides (the spellings of the tests, the
directives, the tags, the depths around the limit), this side refused none that the executor's own
`prepare` would have run with the check on, and `prepare` ran none with the check off.

**What that leaves is measured, not proven.** The parser is not ours, each of the last three ways
was found after an earlier one had been closed or while one was being closed, and a fifth may
exist. Measured on the
development machine at the size limit: an ordinary plan of 5,000 requests, 0.2 seconds of
processor time; the four ways at their bounds, between 0.2 and 0.6. These historical timings
preceded the lexical and diagnostic bounds. Every way to nest crossed with every way to leave a
line without content (98 shapes) was given up at once. A random search of 15,000 generated shapes found no
other shape that grows faster than its size (what it covered, and how little that proves, is in
`docs/operations/managed-execution.md`).
Proven: `managed-dispatch.test.ts`, "reading a plan, keys…" (eleven shapes), "reading a plan,
nesting, blank lines and tags…" (the shapes above and the bounds' worst cases, each under five
seconds, where the first of them took 40 before; two of them through admission) and "reading a
plan stops at its bounds…". The lexical boundary test checks both 65,536 and 65,537 lexemes.
The real-executor test checks that an over-budget plan with the setting off makes no API requests
and is settled at zero. **Isolate memory has not been measured on a Worker** (§16.5). Whether a customer's text
should be read by a general parser on the request's thread at all is the owner's to decide
(§14, row 31).

### 16.3 What is billed

One meter, the runner-second: the life of the run process, which includes the engine's credential
preflight. No per-request fee, no per-run fee, no fee for verifying a destination (§8.1, owner,
29 November 2026).

| How the run ended | Billed | Recorded as |
|---|---|---|
| Completed | Reported runner time, rounded up to whole seconds; never more than the time since hand-out; never more than the reservation | — |
| Completed, and the credential check established nothing for an environment (it reached only operations that answer anyone) | The same: the uncertainty is not a failure and not a discount | `completed`, `failure_class: none`, and `credential_check` says `not_established` for that environment with the engine's account of what it asked. Never `accepted` unless the engine's report says exactly that; `null` when the report states nothing |
| Completed (or stopped by a limit, or cancelled), and the credential check asked nothing: no scenario of the plan is a read the check can use (§8.1; decision 30) | The same: the scenarios ran, so their time is billed. With credentials an environment rejects, that is the whole run | As the run ended, `failure_class: none`, and `credential_check` says `not_checked` for both environments with a message that says what the plan would need. The executor's result carries `credential_check: "nothing_to_ask"`; where the engine's report states an outcome or a stop, that statement is used instead. Never a successful check |
| Stopped by the credential preflight: an environment rejected its credentials, so no scenario was run | The runner time the check took, rounded up; the rest of the reservation is released at once | `completed` (the engine ran), `failure_class: customer`, a reason that names the environment and carries the engine's diagnostic; the stored report is not a pass |
| An authorisation ended during the run | The time it executed | `limit_exceeded`, limit `verification_expired`, `failure_class: customer`: verify the host again |
| Stopped by its time limit | The same, capped at the reservation (the executor's grace period to stop is not billed) | `limit_exceeded`: never a pass |
| Cancelled by the customer while running | The time it executed | `cancelled` |
| Cancelled before it was collected | Nothing | Released |
| Refused by the executor because of the plan (the preflight switched off among the reasons) or an unauthorised host; too many scenarios | Nothing: nothing was sent | `refused`, the customer's |
| Refused at admission (no budget, the preflight switched off, an unverified or expired destination) | Nothing: nothing is reserved, stored or handed to the executor, so no request is made at all | An error response; no run |
| A verification probe, whatever its outcome | Nothing: a probe reserves nothing, holds nothing and writes no ledger entry; the probe modules do not import the ledger | — |
| Refused because its credentials would not open or its limits were unusable | Nothing | `refused`, **ours** |
| Executor fault (process died, control plane lost, shutdown) | Nothing, with the reason | `failed` or `cancelled`, **ours** |
| Lease expired; never collected; dispatch rejected by the executor | Nothing, with the reason | `failed`, **ours** |
| Stopped by the operator's kill switch | Nothing, whatever the executor reports | **ours** |
| Queue time, in every case | Nothing; recorded on the settlement | — |

### 16.4 Where this section corrects the specification

1. **The HTTP token was in the URL** (§5.1, revision 2). An echoing page would have passed. Fixed.
2. **The record name** is `_parity-challenge`, the path `/.well-known/parity-challenge/`. Revision
   2 said `parity-verification`; the implementation brief said `challenge`. One name everywhere now.
3. **§5.1 said the HTTP method "is the method for hosts on shared platforms".** It is the opposite
   of what the threat model supports (§5.1 now; decision 11).
4. **§5.1 said re-check "whenever the host's resolved addresses change class".** The control plane
   does not watch addresses between checks; the executor validates them on every connection,
   which is the stronger rule. A re-check does revoke a host that now resolves privately.
5. **§5.1 said 64 KiB for the verification response.** A token is about seventy bytes; the cap is
   1 KiB.
6. **§3 and §3.1** describe a Queue, a Workflow and a Durable Object. None is needed for dispatch
   by outbound polling and none is built. "Waiting is not billed" holds without them.
7. **§7** describes stored credentials. Only run-only credentials are built.
8. **§8's "requests per second per host" across workspaces** is not built; the executor paces per
   run. **§8's "per-target-host limits across all workspaces"** exists for verification only.
9. **§9: "by default a managed run stores differences and metadata, not full bodies."** Not so
   until 29 November 2026; so now (decision 17): the level travels in the signed job as `share`
   and the executor applies it.
10. **§5.1 of revision 2 let the control plane fetch the well-known URL** and called the exposure
    a residual risk. The owner ruled it out; the probe is deleted (decision 14, §5.7).
11. **§5.1 of revision 2 refused the HTTP token on shared platforms and allowed plain http with an
    opt-in.** Both reversed (decisions 11 and 19).
12. **§5.2's Egress Guard table describes a guard in a Worker** (DNS-over-HTTPS per batch, three
    redirect hops, `global_fetch_strictly_public`). The guard that exists is the executor's
    (`infra/executor/ARCHITECTURE.md` §3, §7 points 5 and 6); the table's URL row is corrected,
    the rest is left as the record of what was specified.

### 16.5 Not verified

Nothing here has run anywhere but a developer machine. In particular: no DNS query has been sent
to a real resolver; **no verification probe has been sent to a real host** (the real binary
carries probes out in the end-to-end test, against TLS servers on loopback under a throwaway root,
with names resolved from a scripted table); the Public Suffix List is the snapshot in `tldts`,
never refreshed; no Worker has served these routes (they were exercised through their handlers,
and once through `next build`); the YAML parser admission uses (`yaml`, a dependency this work
added to the application) is in the Worker bundle (`npm run cf:build`, 29 November 2026, with the
reader of §16.2: exit 0, and the parser's code is in the server function) and has never run on a
Worker or been measured there; whether a Worker may
hold a poll for 25 seconds, and what that costs, is unknown; the keys of no deployment exist; the
executor in the end-to-end test is a `test-hooks` build reaching loopback, which is exactly what a
production build refuses to do; the migrations were applied to PGlite and to a local
PostgreSQL 17, and to no remote database.

**What the engine's credential check concludes is the engine's**, and the engine on this branch
is not the one on the main line: there the check has three outcomes, sends one read without
credentials and words its message differently, and it is being redesigned again. The control
plane reads the report's structure (`preflight`, `credentials`) and no test depends on the number
or order of the check's requests or on its wording. That was checked on 29 November 2026 by
merging this branch with `main` in a throwaway worktree, three times; the last time with `main`
at `293c40e` and this branch at `33aa4eb`, the code this section describes: the executor's tests
passed (158, and 1 ignored), the end-to-end test with that binary passed (16, none skipped) and
so did the wire test (21). With that engine, as with this branch's, a run with a wrong baseline
token was recorded as `rejected` for the baseline and `not_established` for the candidate, which
answers anyone, and a run of a plan made only of pinned reads as `not_checked`. One thing the
tests do depend on, on purpose, is which scenarios the check can use (§8.1): on the main line at
`293c40e` that rule is the same as here. One test of the crate was added after that
(`a_key_given_twice_anywhere_in_a_plan_is_an_invalid_plan`), and the crate's tests were run once
more on the same merge at `bfbb829`: 159 passed, and 1 ignored. No merge was kept, and a later
engine has not been tried.
