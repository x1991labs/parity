# Parity — product readiness and usability audit

Date: 28 November 2026. Repository at `39dd981`. No features were implemented for this audit.

**How to read the evidence labels**

- **[Run]** — I executed it during this audit and am reporting the output.
- **[Read]** — established by reading the code or configuration, not by running it.
- **[Live]** — observed on the deployed services.
- **[Estimate]** — my judgement; not measured.
- **[Assumption]** — not checked in this audit (mostly competitor facts).

Two sub-audits (engine and CLI; hosted backend) were carried out by separate reviewers reading the
code and running the test suites; their reproductions are marked [Run] where they executed them.

---

## 1. Executive product summary

### What Parity is today

Parity today is **a command-line program, written in Rust, that sends the same HTTP requests to two
running copies of a JSON API and reports where the responses differ**. That program works. Around
it there is a hosted web application for keeping and reviewing its reports, which is fully written
and tested in-process but **has never run in production**, and a marketing and documentation site,
which is live.

Nobody outside this repository can use any of the working parts. The CLI has no public download,
the GitHub Action cannot be referenced, and sign-up is switched off. The only things a stranger can
do today are read the site, click through a demo on fixed example data, and download a small
example API.

### The problem it solves

"I changed my API's code. Did any response change that I did not intend?" Conventional tests answer
"does the new code do what I asserted?" Parity answers a different question — "does the new version
answer the same as the old one?" — without the developer writing expected values. That is real
value for refactors, dependency upgrades, framework migrations and rewrites.

### Who would realistically use it

Backend developers who can run two versions of a JSON-over-HTTP service side by side and who have
an OpenAPI document or are willing to write YAML scenarios. In practice: small teams doing a
migration or a risky refactor, and teams that want a behavioural gate on pull requests. It is not
for non-technical users, not for teams without a way to start two environments, and not for
GraphQL, gRPC, XML-heavy or browser-driven systems.

### What someone can accomplish with it today

If they had the binary (they do not): point it at two local or CI-started versions of an API,
generate scenarios from OpenAPI, write multi-step workflows, get a terminal summary and JSON, HTML,
JUnit and Markdown reports, and fail a pipeline by exit code. In my run against the example it
found all seven seeded regressions and the one intentional change in 23 ms [Run].

### What is different from conventional API testing

- No expected values to write: the baseline is the oracle.
- Three outcomes, kept apart: changed, environment error, inconclusive [Run].
- Stateful workflows with separate variables per environment, so generated IDs do not show up as
  differences [Run].
- Deterministic: no model, same seed gives the same scenarios [Run].

### What would make it worth paying for

Honestly, today: little. The paid product is hosted run history and a review workflow. The free
CLI already produces a self-contained HTML report and gates CI. See section 7.

### What is missing

Distribution (any way to obtain the CLI), a working hosted service, live billing, managed cloud
execution, scheduled comparisons, a way to guarantee both environments start from the same state,
resource-aware scenario generation, and legal documents. Several correctness and data-leak defects
in the engine also need fixing before strangers rely on it (section 6).

### Implemented product versus intended vision

| | Vision | Today |
|---|---|---|
| Local and CI comparison | Core | Works; not distributed |
| Hosted workspace | Paid product | Written and tested with fakes; not deployed |
| Managed cloud execution | Planned differentiator | No code |
| Scheduled comparisons ("Watch") | Planned | No code |
| Freemium SaaS | Business model | Billing refuses live mode by design; nothing can be bought |

---

## 2. Capability inventory

Classes: **PV** production-ready and verified · **INV** implemented, not production-verified ·
**PART** partially implemented · **DEMO** demonstration only · **PLAN** planned, not implemented ·
**BLOCK** blocked by an external dependency.

Nothing in the product is **PV** except the public site, because nothing else has run in
production.

| Capability | Class | Evidence | Tests | Known limitations |
|---|---|---|---|---|
| Comparison engine and CLI (`init`, `validate`, `compare`, `report`, `upload`) | INV | Ran end to end on the example [Run] | 64 Rust tests, 27 end-to-end tests pass [Run] | No public binary. JSON over HTTP only |
| OpenAPI scenario generation | PART | `sources/openapi.rs`; 82 scenarios from the example [Run] | Generation and reproducibility tests | OpenAPI 3 only. Local `$ref` only (external refs silently become the string `"string"`) [Run]. `oneOf`/`anyOf` use the first branch. No `pattern`, `additionalProperties`, security schemes or `servers`. No resource chaining: `/orders/{id}` gets a made-up id. In the example, 64 of 72 unchanged generated scenarios compared 4xx responses [Run] |
| Manual single requests | INV | `tests/requests.yaml` in the example [Run] | Parsing tests | — |
| Stateful workflows | INV | Five workflows in the example found four regressions the generated scenarios could not [Run] | Variable isolation tests | No loops, conditionals, polling, retries, cookie jar or file upload |
| Postman import | PART | `sources/postman.rs` | 2 tests | Raw bodies only; scripts, auth and most dynamic variables are dropped |
| Authentication to target APIs | PART | Bearer, Basic, one custom header, per environment [Read] | — | No OAuth2 client credentials, mTLS, custom CA or session cookies. A header parameter declared in OpenAPI overrides the configured auth header and causes 401 on both sides [Run] |
| Semantic JSON comparison | INV | `diff.rs` | 14 tests | XML and HTML compared as plain text; binary by hash |
| Normalisation and exclusion rules | INV | Ignore paths, tolerances, array modes, scoped global → source → workflow → step [Read]; ignore rule removed the intentional change [Run] | Yes | The configuration fingerprint does not cover sources or scoped rules, so two different comparisons can share a fingerprint [Run] |
| Nondeterminism detection | PART | Baseline replayed up to three times [Read]; `/health` and `/recommendations` came out inconclusive [Run] | One end-to-end assertion; no unit test of the replay | Never runs for scenarios that mutate. Can hide a real change behind a noisy array [Run]. Misses noise slower than ~10 ms |
| Response and state assertions | PART | `expect.status`, `assert` with equals / exists / length [Read] | Yes | No regex or numeric comparisons. "State verified" is a syntactic check, not proof |
| Local reports (JSON, HTML, JUnit, Markdown) | INV | All four produced [Run] | End-to-end tests | Report is not signed or hashed. `max_body_bytes` does not bound difference values [Run] |
| Redaction | PART | Header names, field names, literal secrets [Read] | Yes | **A removed sensitive field's value is printed in the difference message, in the report and the terminal** [Run]. Secrets in URL paths are not redacted |
| Mutation guard | PART | Blocks non-safe methods against non-local hosts [Read] | Yes | "Local" includes all private ranges and `.internal` hosts, so internal production services are writable by default [Read] |
| GitHub Action | BLOCK | `action/` exists; installs a release binary and checks its SHA-256 [Read] | Simulated locally only | No release exists and the repository is private, so no outside workflow can use it |
| Other CI systems | INV | One binary, exit codes 0/1/2/3/4/130 [Run for 0, 1, 2] | Exit-code tests | Same distribution blocker |
| Binary distribution | PLAN | `release.yml` builds four targets on a tag [Read] | None | No tag, no release, never run. No Windows or musl build |
| Hosted workspace UI | DEMO | `/demo` runs the real UI on seven fixture reports [Live] | UI logic tests | Demo only; classifications live in the browser tab |
| Hosted workspace backend | INV | Route handlers, Postgres schema, adapters [Read] | 220 integration tests against in-process Postgres with fake Clerk, Stripe, R2 and email [Run] | Never deployed. Real Clerk sessions, Hyperdrive, R2, Queues and Cron unexercised |
| Run history | INV | Ingestion, lists, retention [Read] | Yes | Not deployed |
| Review and classification | INV | Per-difference classification keyed to revisions and configuration [Read] | Yes | Not deployed. Exists in the demo only for the session |
| Organisation management | INV | Delegated to Clerk organisations [Read] | Fake Clerk | Clerk has a development instance only [Live] |
| Permissions and tenant isolation | INV | Every org route checks the active organisation; cross-tenant requests get 404 [Read] | `tenancy.test.ts` covers every org route | Application-level only. Database row-level security is a backstop against the data API, not against a missed filter |
| Billing and entitlements | PART | Checkout, portal, webhook; live keys and live events refused unless a flag is set [Read] | Mock Stripe | Stripe has never been called. Production config sets billing to `none`. **Seats are not enforced.** No tax, no dunning |
| Plan limits and quotas | INV | Enforced server-side for projects, review, roles, audit, retention, notifications, run and storage quotas [Read] | Yes | `full_workspace` has no server check |
| Notifications | INV | Outbox, Resend adapter, unsubscribe [Read]; sending domain verified [Live] | 88 email tests, outbox tests | No real send through the application. Deployment cap (90/day) is below one Team organisation's allowance (200/day) |
| Artifact storage | INV | gzip + AES-256-GCM into R2 [Read] | Fake R2 | No bucket exists [Live]. One data key, no KMS, no backup plan for it |
| Managed cloud execution | PLAN | No code [Read] | — | Paused by owner; design only |
| Scheduled comparisons | PLAN | No code [Read] | — | — |
| Documentation | PART | 13 public pages [Live] | Checked for private-repository instructions [Live] | Six statements contradicted by the code (section 6). Describes a CLI nobody can obtain |
| Public website | PV | `parity.x1991labs.com` [Live] | Lighthouse 100 on five pages, link and overflow checks [Run] | No Content-Security-Policy |

---

## 3. Customer journeys

### A. Individual backend developer

**Today: blocked at step one.** There is no way to install Parity. The installation page says so.

**If the binary were available** (what I did, using a local build):

1. Prerequisites: both versions of the API runnable at once on different ports; ideally an
   OpenAPI 3 document.
2. `parity init` — writes `parity.yaml` and an example workflow; finds `openapi.yaml`
   automatically [Run].
3. `parity validate`, then `parity compare`.
4. `parity report --open` for the HTML report; `parity compare --filter <id>` to re-run one.

Result of exactly that on the example, with no hand-written configuration [Run]: 84 scenarios,
16 reported as changed. Of those, **about eight are noise** (generated IDs, timestamps, an API key)
and **four of the seven real regressions are missed** because they only appear in multi-step
flows. The developer then has to add ignore rules and write workflows.

- Setup effort: minutes for a first run; **half a day to a day** to get a quiet, meaningful
  configuration for a real API [Estimate].
- Limitation that will bite: both versions must start from the same data. Running the example
  with a baseline that had already been used and a fresh candidate reported **two false
  regressions between identical code** (409 versus 201) [Run].

### B. Small engineering team with GitHub and CI

**Today: not possible for an outside team.** The action cannot be referenced and there is no
binary to download.

**Designed flow** [Read]: the workflow checks out base and head, starts both (two ports), waits
for health, runs the action, which writes a job summary, uploads reports as an artifact and fails
the job by exit code. Branch protection then makes that job a required check.

What the team must build themselves, and Parity does not help with:

- **Provisioning two environments in one job** — two builds, two processes or containers, two
  databases.
- **Fixtures** — each side needs its own database seeded identically before every run. Parity has
  no reset or seeding step beyond `setup` requests the team writes.
- **Isolation** — scenarios run concurrently and share state within an environment.

Setup effort: **two to five days** for a service with a database, most of it environment and
fixture work rather than Parity configuration [Estimate].

### C. Consumer of an external API (Stripe, HubSpot)

**Mostly no.** Parity compares two environments at the same moment. An external provider has one
production, so there is no baseline to compare with. What would be needed is comparing today's
responses with responses recorded earlier — snapshot or scheduled comparison — which is the
planned "Watch" capability and has no code.

What works today in a narrow sense: comparing a provider's sandbox with its production, or two
API versions the provider exposes side by side, for read-only calls. The mutation guard blocks
writes to non-local hosts unless explicitly allowed.

### D. .NET to Kotlin migration

This is the best fit for what exists, with real caveats.

- **Hundreds of endpoints**: generation is capped at 40 scenarios per operation and 500 in total
  [Read]. Without resource chaining, most generated calls to `/things/{id}` hit 404 on both sides
  and are reported "unchanged" — in the example, 24 of 72 [Run]. Meaningful coverage of stateful
  endpoints needs hand-written workflows: budget one per business flow.
- **Stateful operations**: workflows handle create → use → read back well [Run].
- **Generated identifiers**: correlated when extracted; un-extracted IDs need ignore rules [Run].
- **Nondeterministic responses**: detected for read-only scenarios only. For anything that
  mutates, the team must write ignore rules by hand.
- **Intentional differences**: ignore rules or tolerances in configuration [Run], or
  classification in the hosted workspace (not deployed).
- **Hard limit**: both implementations need equivalent starting data, typically two databases
  restored from the same snapshot before each run. Parity offers nothing for this.

Effort: **one to three weeks** to a trustworthy suite for a few hundred endpoints [Estimate].
A passing run would show that the scenarios written behave the same — not that the two systems
are equivalent.

### E. Browser-only customer

**No. None of it exists.** Specifically missing:

1. Sign-up (the production identity instance does not exist; the deployed site redirects
   `/sign-in` to the homepage) [Live].
2. A deployed backend (no database connection, storage bucket or queue is provisioned) [Live].
3. Any server-side code that sends requests to customer URLs — managed execution has no code.
4. A scenario editor or OpenAPI upload in the web application.
5. Credential storage for target APIs, and the security model around it.

### F. Developer without OpenAPI

Yes, but it is manual. Options: write YAML workflows and single requests by hand, or import a
Postman collection (raw bodies only). There is no traffic recording and no way to derive scenarios
from logs or existing tests. Effort is roughly **15–30 minutes per workflow** once the format is
familiar [Estimate], so a useful suite for a small API is a day or two.

---

## 4. First-time user experience

| Step | Assessment |
|---|---|
| Homepage | Clear about the category. The headline ("Behavioural testing for modern software teams") is generic; the regression visual does the explaining. A visitor understands *what* within a few seconds [Estimate] |
| What to do next | One link, "Explore the demo". Honest, but it is the end of the road |
| Demo | Real interface on real engine output. It accurately represents the review UI. It does **not** represent how hard it is to get to a run, and it shows a hosted workspace that does not exist as a service |
| Installation | Not available; the page says so |
| Documentation | Thorough and mostly accurate, but describes commands the reader cannot run. Six statements are wrong (section 6) |
| Sign-up and onboarding | Not available |
| Configuration | Light for a first run; substantial for a quiet, useful one |
| Error messages | Good. Example: "was rejected by both environments (401 / 401)… declare it with `expect: { status: 401 }`" [Run] |
| Recovery from a failed comparison | Reasonable: re-run one scenario with `--filter`; an unreachable candidate is reported as an environment error with exit 2, not as a regression [Run] |
| Simple enough for a small team? | The tool is. Standing up two identical environments in CI is not, and Parity leaves that entirely to the team |

**Where a new customer gets confused, blocked or leaves**

1. **Blocked:** wants to try it — cannot install.
2. **Blocked:** wants to sign up — cannot.
3. **Confused:** pricing shows $9.99 with nothing to buy.
4. **Confused:** quickstart commands that cannot be run.
5. **Abandons:** first real run is half noise (IDs, timestamps) with no guided way to quieten it.
6. **Abandons:** false regressions from unequal starting state, with no explanation in the output.
7. **Misled:** "73 unchanged" reads as coverage when most of those compared error responses.

**Time to first value**

| Mode | Time | Basis |
|---|---|---|
| Demo in the browser | Under 1 minute | Measured: page loads in about 1 s; a run opens with the diff on screen [Run] |
| Local CLI on the example | About 2 minutes, of which the comparison is 23 ms | Measured, given a binary. Building it took 31 s incrementally; a clean build was not measured |
| Local CLI on your own API, first noisy result | 10–30 minutes | Estimate |
| Local CLI on your own API, trustworthy result | Half a day to a day | Estimate |
| CI gate | 2–5 days | Estimate |
| Hosted or managed | Not available | — |

For a member of the public, every row except the first is currently infinite.

---

## 5. Practical demonstration

Everything below was executed during this audit with a locally built binary and the example
downloaded from the public site.

**The API.** A small shop service: `/products`, `/products/{sku}`, `/customers`, `/orders`,
`/orders/{id}/discount`, `/orders/{id}/invoice`, `/payments`, `/health`, `/recommendations`. The
"candidate" variant has nine seeded differences.

**Setup**

```bash
curl -LO https://parity.x1991labs.com/downloads/parity-shop-api-example-0.1.0.tar.gz
tar -xzf parity-shop-api-example-0.1.0.tar.gz && cd parity-shop-api-example-0.1.0
node server.mjs --variant baseline  --port 8080 &
node server.mjs --variant candidate --port 8081 &
```

**Configuration** (`parity.yaml`, shipped with the example): two environments with a bearer
token; three sources — the OpenAPI document, a folder of five workflows, a file of single
requests; exact status, semantic body comparison, a few ignored paths.

**Validate**

```
✓ openapi   openapi.yaml  82 scenarios
✓ workflow  tests/parity  5 scenarios
✓ request   tests/requests.yaml  2 scenarios
89 scenarios selected (60 mutating) · seed 42
```

**Compare** — `parity compare`, exit code 1:

```
✗ GET /products/{sku} · valid request
    ~ `$.price` changed type from number to string (39.99 → "39.99").
    + `$.currency` was added ("EUR").
✗ POST /orders · `items[0].quantity` below its minimum (0)
    ~ Status changed from 422 Unprocessable Content to 201 Created.
✗ Invoice totals · step 2 · GET /orders/ord_1012/invoice
    ~ `$.tax` changed from 27.7 to 27.70008403361345
? GET /health · valid request
    Every difference also appears between two runs of the baseline…
89 scenarios · 73 unchanged · 14 changed · 2 inconclusive
41 differences · 216 requests · seed 42
✗ Behaviour changed in 14 of 89 scenarios → exit 1
```

**A detected regression, and investigating it**

```
$ parity compare --filter 'workflow:order-lifecycle'
✗ Order lifecycle with discount · step 4 · GET /orders/ord_1018
    ~ `$.discount` changed from {"code":"WELCOME10","percent":10} to null.
    ~ `$.total` changed from 57.59 to 63.99 (Δ +6.4).
    ~ Assertion `$.discount.code equals "WELCOME10"` holds in the baseline but fails in the candidate.
```

Steps 1–3 answered identically in both versions. Only reading the order back shows the candidate
accepted the discount and did not save it. `parity report --open` shows the same step with both
bodies side by side.

**Classifying an intentional change.** The new `currency` field is intended. Adding
`- $..currency` to `comparison.ignore` and re-running: 14 changed becomes 7, still exit 1. (In the
hosted workspace this would be a per-difference "Intentional" classification instead; that path
exists only in the demo.)

**Effect on CI.** Exit 1 fails the job. Verified exit codes: 1 with changes; 0 with two identical
fresh versions ("No behavioural changes; 2 inconclusive"); 2 with the candidate stopped ("89
scenarios could not be executed").

**What the demonstration also showed**

- Of 72 unchanged generated scenarios, 36 compared a 422, 24 a 404 and 4 a 409. Only 8 compared a
  successful response.
- Two identical versions with different accumulated state produced two false regressions.

---

## 6. Technical quality

### What Parity can reliably conclude

- Given two JSON responses and the rules, the list of differences is deterministic and correctly
  typed.
- A connection failure or a 502/503/504 is reported as an environment error, never as a change.
- An identifier extracted from one environment is never sent to the other.
- The same OpenAPI document and seed produce the same scenarios.

### What it cannot conclude

- **That "unchanged" means the endpoint's real behaviour was exercised.** Two identical error
  responses pass.
- **That both environments started from, or ended in, the same state.** Nothing resets, seeds or
  snapshots state. Scenarios run concurrently and share state.
- **That a "changed" result in a mutating workflow is not noise.** Nondeterminism detection is
  skipped for anything that mutates.
- **That an "inconclusive" result hides no real change.** Reproduced: a noisy array masked a real
  price change.
- **That a report is free of secrets, or untampered.**
- **That two runs with the same fingerprint compared the same things.**
- Anything about equivalence. A pass covers the scenarios run, nothing more.

### Findings by topic

| Topic | State |
|---|---|
| Generated scenario correctness | Valid-request scenarios are sound when the schema is simple. External `$ref`s degrade silently to a string [Run]. "Random valid" samples replace examples, so they are rarely valid [Read] |
| Coverage | Negative and boundary cases dominate. Path parameters are not chained to created resources |
| Stateful execution | Per-environment variables work [Run]. No isolation between scenarios |
| Equivalent initial state | Not addressed. Demonstrated false positives [Run] |
| False positives | Unequal state; uncorrelated IDs and timestamps without rules; a one-sided 401 reads as a behaviour change |
| False negatives | Both sides erroring; `oneOf` alternatives never generated; noisy paths masking real changes; mutating GETs |
| Nondeterminism | Read-only scenarios only; costs up to 3× extra baseline requests per changed scenario |
| Reproducibility | Seed and nonce are stable; `$now`, server state and completion order are not |
| Error classification | Sound for transport errors. 500 is treated as behaviour. With default policy, a run where almost everything is inconclusive or blocked can still exit 0 [Read] |
| Concurrency | Bounded, stable report order [Tested]. No rate limiting or back-off toward targets; a 429 just marks the scenario inconclusive |
| Timeouts and cancellation | Ctrl-C handled; SIGTERM is not, which matters in CI. Teardown has a fixed 5 s timeout |
| Large workloads | Everything is held in memory and the report is serialised more than once. Responses capped at 10 MiB. Hosted uploads capped at 8 MiB, roughly 7,000 small scenarios, with no chunking |
| Authentication | Bearer, Basic, one header. The header-parameter override bug breaks API-key APIs generated from OpenAPI [Run] |
| Sensitive data | **Password in a removed field leaked into the report and terminal** [Run] |
| Report integrity | Unsigned, unhashed |

### Documentation statements the code contradicts

1. Configuration: the fingerprint "decides which scenarios exist and what counts as a difference" — it does not cover sources or scoped rules [Run].
2. Configuration: bodies over the limit "are left out of the report" — not for difference values [Run].
3. Security: a sensitive member "is redacted, wherever it appears" — not in difference messages [Run].
4. Comparison rules: the baseline is replayed "once more" — up to three times [Read].
5. Workflows: a nonce reproduces a run "exactly" — `$now` still changes [Read].
6. OpenAPI: random samples are described as valid — they usually are not [Read].

---

## 7. Commercial readiness

### What each plan delivers

| | Free | Pro ($9.99/mo) | Team ($19.99/seat, proposed) |
|---|---|---|---|
| Promised | CLI; one hosted project, 7 days, read-only | Unlimited projects, 90–365 days, admins classify | Every member classifies, roles, default policies, audit log, failure emails |
| Receivable today | Nothing (no binary) | Nothing (not deployed, cannot pay) | Nothing |
| Enforced in code | Project limit, retention, read-only review, run and storage quotas [Read, tested] | Review, retention range, quotas [Read, tested] | Member review, roles, default policy, audit, emails [Read, tested]. **Seats are not** |
| Incomplete | — | "Full workspace" has no server gate | Seat enforcement; price not decided |

### Is the paid tier worth $9.99 a month?

**Not as it stands.** The CLI does all the detection and already writes a shareable HTML report,
JUnit for CI and a Markdown job summary. A competent developer can keep reports as CI artifacts
and use the free tier indefinitely. Pro adds a nicer review screen, history and a record of
decisions. That is convenience for one person, and $9.99 is not a team price. The value sits in
Team — shared review and an audit trail of what was accepted as intentional — and that plan's
price is undecided and its seat count unenforced.

- **Strongest reason to buy:** a durable, shared record of which behaviour changes were reviewed
  and accepted, per pull request, so the same intentional difference is not re-argued and a
  regression is not waved through.
- **Biggest reason not to:** the free CLI plus CI artifacts covers the core need, and adopting
  Parity at all requires the customer to build two-environment CI first.

### Is managed cloud execution necessary?

For a compelling paid offer, **very probably yes** [Estimate]. It is the only planned capability
that (a) cannot be replicated by the free CLI, (b) removes the hardest adoption step for hosted
environments, and (c) enables scheduled comparison, which is what makes the external-API and
drift-detection use cases possible. Without it, Parity is a good free tool with a thin paid layer.
It is also the most security-sensitive thing on the roadmap.

### Billing

Stripe is integrated in code and deliberately refuses live keys and live events. It has never been
called against Stripe, production configuration sets billing to `none`, and there is no tax
handling, dunning policy, terms of service or refund policy. **This is not working billing.**

---

## 8. Production readiness and security

**Critical launch blockers**

| Finding | Evidence |
|---|---|
| No way to obtain the product: no release, no tag, private repository | [Live] `gh release list` empty |
| Hosted backend not deployed; production configuration has placeholder database ids, no route, no storage bucket, no queues | [Read], [Live] resource lists |
| Clerk has a development instance only; no production sign-in | [Live] |
| Sensitive values leak into reports through difference messages | [Run] |
| No privacy policy or terms of service | [Live] none on the site |
| Billing cannot charge and has never touched Stripe | [Read] |
| No backups or recovery plan; losing the single data key loses every stored payload | [Read] |

**Important before accepting paying customers**

- Seats sold but not enforced.
- No error reporting, metrics or alerting; the dead-letter queue has no consumer.
- No Content-Security-Policy on the Parity site.
- Tenant isolation is application-level only; add a restricted database role or equivalent second line.
- Project tokens never expire; a leaked one can exhaust an organisation's quota.
- Session APIs and checkout have no rate limit.
- Database TLS verification is off by default on the direct-connection path; `PARITY_APP_URL` is not mandatory, and without it the CSRF check trusts the `Host` header.
- Mutation guard treats private networks and `.internal` hosts as local.
- Email cap inconsistency (90 a day deployment-wide, 200 for one Team organisation).
- No staging environment; no migration rollback.
- The Cloudflare account is a personal account, not one owned by x1991 Labs [Live].
- The legal entity is unconfirmed, which blocks terms, invoices and Stripe activation.

**Acceptable limitation for a public beta**

- Per-location rate limits; client-supplied summary counts; unswept orphan blobs.
- A single data key with manual rotation.
- Clerk's bot-protection cookies costing Lighthouse points on one page.
- Run-page layout shift of 0.034.
- No Windows build.

**Post-launch improvement**

- Per-tenant keys or a key management service; re-encryption after rotation.
- Signed reports.
- Retention job efficiency at scale.

**Managed execution security** has no implementation to audit. It will need, at minimum: egress
control against internal addresses, credential storage with strict tenant separation, per-tenant
execution limits, and a decision on where it runs, since the original instruction was not to
expose unrestricted execution from Workers.

**Vulnerability reporting**: `security@x1991labs.com`, delivered through catch-all forwarding
[Live]. No published policy or `security.txt`.

**Licensing**: root licence is proprietary; the example is MIT. Third-party licence notices for
the binary have not been assembled.

---

## 9. Deployment and operational state

### Running in production

| What | Where | State |
|---|---|---|
| `x1991labs.com`, `www` | Cloudflare Worker `x1991labs-site`, static | Live |
| `parity.x1991labs.com` | Cloudflare Worker `parity-site`, public pages only | Live. `/api/*` answers 503; `/app`, `/sign-in` redirect to `/` |
| `parity.x1991labs.com/downloads/` | Same Worker, static files | Live; checksum verified |
| Inbound mail `*@x1991labs.com`, `*@mail.x1991labs.com` | Cloudflare Email Routing | Forwarding to the owner |
| Outbound mail domain `mail.x1991labs.com` | Resend | Verified; no application mail has been sent |

### Not running

- The hosted application and API.
- Any production database, storage bucket, queue, cron or connection pool. No Parity R2 bucket,
  queue or Hyperdrive configuration exists on the account [Live].
- Billing, analytics, error monitoring.
- `staging.parity.x1991labs.com` does not resolve [Live].

### Development and test only

| What | State |
|---|---|
| Supabase project | Schema applied (3 migrations recorded), every table empty [Live]. Used for development |
| Clerk application "x1991 Labs" | One instance, type development [Live] |
| Stripe | Test mode in code; no account activity verified |
| Local Workers preview with local Postgres | Used for benchmarks and tests |

### CI/CD

- GitHub repository `x1991labs/parity`, private. Workflows: CI, Performance, release, deploy, corporate site.
- CI is green on `39dd981` [Live].
- The Performance workflow **failed on `df902e0`** ("filtering: 240 ms > 200 ms") and passed on the next commit [Live]: the interaction budget is flaky on shared runners.
- No repository secrets or variables are set [Live], so nothing deploys from CI. Both sites were deployed by hand from this machine.
- Rollback is manual (`wrangler rollback`); never rehearsed.

### Costs and limits

| Item | Monthly cost |
|---|---|
| Cloudflare Workers Paid | $5 (already in place) |
| Domain | about $1 amortised [Estimate] |
| Supabase, Clerk, Resend, GitHub | $0 on current free tiers [Assumption about tier] |
| **Total today** | **about $6** |
| Early production with database, storage and queues | $5–30, as budgeted [Estimate] |

Usage limits that apply: Resend free-tier sending limits; the application's own deployment cap of
90 emails a day; Supabase free-tier size and pausing behaviour [Assumption].

### Configured locally, not deployed or verified

- Resend API key and Clerk development keys in local environment files.
- Hyperdrive, R2, queue and rate-limit bindings in `wrangler.jsonc` (placeholders).
- The 5-minute cron and the queue consumer.
- `agents/STATE.md` is partly stale: it still lists queue and Hyperdrive work as not started.

---

## 10. Competitive position

Competitor descriptions are from general knowledge and were **not verified in this audit**
[Assumption]. Parity's side is from the evidence above.

| Tool | What it is (assumed) | Parity ahead | Comparable | Parity behind |
|---|---|---|---|---|
| Postman | API client, collections, scripted assertions, monitors, mock servers | No expected values to write; two-version comparison as the primitive | Collection import (partial) | Ecosystem, GUI, cloud runs, scheduling, auth support, distribution — all exist there and not here |
| Keploy | Records real traffic and replays it as tests with mocks | Deterministic generation from a spec; explicit inconclusive outcome | Regression focus | No traffic capture; no dependency mocking; Keploy is installable today |
| Speedscale | Production traffic replay for Kubernetes workloads | Lightweight, no cluster agent | — | Realistic traffic, load, service mocking, enterprise deployment |
| Pact | Consumer-driven contract testing with a broker | Tests actual behaviour of a provider across versions without consumer participation | Both gate CI | Pact verifies agreed contracts across teams and has a mature broker; different problem |
| Schemathesis | Property-based testing of an API against its OpenAPI schema | Compares two versions rather than one against a schema; workflows | Both generate from OpenAPI | Schemathesis generation is far more complete (schema features, stateful links); open and installable |
| Conventional integration tests | Hand-written assertions | No assertions to maintain; catches what nobody thought to assert | — | They need one environment; they express intent; teams already have them |
| Custom diff scripts | `curl` twice and `diff` | ID correlation, noise detection, outcome classification, reports | — | A script is free, already understood, and for a one-off migration often enough |

**Honest position.** The differential idea is sound and reasonably well executed for JSON APIs.
The meaningful advantages are the three-outcome model, ID correlation in workflows, and the review
record. Generation is weaker than Schemathesis, there is no recording like Keploy or Speedscale,
and none of the hosted advantages can be demonstrated on a live service. The largest gap is not a
feature: every alternative above can be installed today.

---

## 11. Remaining work

Effort is engineering days for one experienced engineer [Estimate].

### P0 — required for a usable public release

| Item | Why | Exists | To do | Depends on | Effort | Accepted when |
|---|---|---|---|---|---|---|
| Binary distribution | Nobody can use Parity | `release.yml`, untested | Decide where binaries live given the private repository (site downloads or a public releases repository); run the workflow; install script; licence notices | Owner decision on hosting | 3–4 | A stranger installs with one command on macOS and Linux, and the checksum verifies |
| Fix redaction leak in difference messages | Reports are meant to be shareable | Redaction layers | Redact values before building messages; add tests | — | 1–2 | The reproduced password case shows `[REDACTED]` in JSON, HTML and terminal |
| Fix auth override and external `$ref` handling | First run fails on common APIs | — | Environment auth wins over generated header values; external refs resolve or fail loudly | — | 2 | An API-key API generated from OpenAPI authenticates; an external ref never becomes `"string"` silently |
| Make "unchanged" honest | Summary overstates coverage | Counts by outcome | Report how many unchanged scenarios compared successful responses; warn when most are errors | — | 1–2 | The example run prints the 8 / 64 split |
| State guidance and detection | False regressions on first real use | Nothing | Document the equal-state requirement prominently; detect likely state drift (conflicts on one side) and say so | — | 2–3 | The reproduced 409 / 201 case is reported as a state mismatch, not a regression |
| Correct the six documentation errors | Trust | — | Edit | — | 0.5 | Each statement matches the code |
| Public GitHub Action | The team use case | `action/` | Publish to a public repository; depends on binaries | Binaries; owner authorisation | 1–2 | An outside repository's pull request is gated by it |
| Privacy policy and terms | Legally required to collect accounts | None | Draft, review, publish | Legal entity | Owner + counsel | Linked in the footer |

### P1 — required for accepting paying customers

| Item | Why | Exists | To do | Depends on | Effort | Accepted when |
|---|---|---|---|---|---|---|
| Deploy the hosted application to staging, then production | Paid product does not run | All code, checklist | Provision database connection, bucket, queues; secrets; deploy; run the smoke suite against it | Account ownership | 3–5 | Sign-in, upload from the CLI, review and deletion work on a real URL |
| Clerk production instance | Real sign-up | Dev instance | Create, configure domains and webhooks | Owner authorisation | 1 | A new user signs up and creates an organisation |
| Live billing | Revenue | Test-mode code | Activate Stripe, create prices, run real checkout, cancellation and failure paths; tax; dunning | Legal entity; pricing decision | 4–6 | A real card is charged and refunded; plan changes follow webhooks |
| Seat enforcement | Team is sold per seat | Seat count stored | Enforce or sync with membership | Pricing decision | 2 | A sixth member on five seats is blocked or billed |
| Backups, key custody, restore drill | Customer data | None | Enable database backups; store the data key separately; rehearse restore | Deployment | 2 | A restore to a scratch environment is demonstrated |
| Error reporting and alerting | Operating blind | Logs only | Error tracking, uptime check, dead-letter alert | Deployment | 2 | A forced error pages someone |
| Security hardening | Section 8 list | — | CSP; token expiry; rate limits on session APIs; mandatory app URL; database TLS; narrower "local" definition | — | 4–5 | Each item has a test |
| Move infrastructure to company accounts | Ownership and continuity | Personal account | Transfer | Legal entity | 1–2 | No production resource on a personal account |

### P2 — product improvements

| Item | Why | Effort |
|---|---|---|
| Resource-aware generation (create, then use the returned id) | Turns 404-versus-404 into real coverage | 5–8 |
| Nondeterminism detection for mutating scenarios, and no masking of real changes | Fewer false results | 4–6 |
| Guided noise reduction (`parity init` suggests ignore rules from a first run) | First-run experience | 2–3 |
| Setup and reset hooks per environment | Equal starting state | 3–4 |
| OAuth2 client credentials, custom CA | Reach more APIs | 2–3 |
| Chunked upload | Large runs to the workspace | 3 |
| SIGTERM handling; back-off on 429 | CI robustness | 1–2 |
| Stabilise the performance budget in CI | Stop false failures | 0.5 |

### P3 — future roadmap

| Item | Note |
|---|---|
| Managed cloud execution | Needs a security design decision first; several weeks |
| Scheduled comparisons and snapshot baselines | Enables the external-API use case; depends on managed execution |
| Traffic recording or import | Closes the gap with replay tools |
| Windows build; GraphQL; non-JSON comparison rules | Reach |
| Self-hosted workspace | Only if customers ask |

---

## 12. Final verdict

1. **Could I give Parity to a stranger today and expect success without help?** No. They cannot
   obtain it.
2. **Could a small team integrate it into a real CI pipeline today?** No from outside. With a
   privately supplied binary, yes, in a few days, if they can run two identical environments.
3. **Could someone run a comparison entirely through the website today?** No. No part of that
   exists.
4. **Could we responsibly accept a paying customer today?** No. Nothing to pay for is deployed,
   billing cannot charge, and there are no terms, backups or monitoring.
5. **Is the paid offering compelling at its price?** Not yet. The free CLI covers the core need.
6. **Shortest realistic path to a commercially usable public beta?** About five to seven weeks of
   focused work [Estimate]: P0 (roughly two weeks), then deploy the hosted application, production
   sign-in, hardening and monitoring (roughly three weeks), with live billing last. A free public
   beta of the CLI alone could ship in about two weeks.
7. **Three biggest obstacles.**
   1. Distribution: there is no way to get the software.
   2. Adoption cost and trust: two equal-state environments are the customer's problem, and
      first-run results are noisy or misleadingly reassuring.
   3. The paid tier is thin without managed execution, and the company-side prerequisites (legal
      entity, account ownership, terms, billing) are all open.
8. **What I would work on next, as founder.** Ship the CLI publicly and free: binaries, the three
   engine fixes, honest summaries, corrected documentation. Then put it in front of five real
   teams doing a migration and watch where they stall. I would not build managed execution until
   that shows whether people get value from the CLI and whether the missing step is "run it for
   me" or "help me make two environments comparable".

### Readiness by area

| Area | Assessment | Evidence |
|---|---|---|
| Core engine | **Works, with known defects.** Suitable for a labelled beta after three fixes | Found all seeded regressions [Run]; 64 + 27 tests pass [Run]; leak, auth override and silent `$ref` reproduced [Run] |
| Developer experience | **Good once installed; impossible to start.** | Clear output and errors [Run]; no install path [Live]; noisy first run [Run] |
| Hosted application | **Built, never run for real.** | 220 tests on fakes [Run]; no production resources [Live] |
| Managed execution | **Does not exist.** | No code [Read] |
| Security | **Sound design, unproven in production, several gaps.** | No cross-tenant hole found [Read]; redaction leak [Run]; no CSP, backups or monitoring |
| Production operations | **Two static sites.** | Everything else is undeployed [Live] |
| Monetisation | **Not possible.** | Billing refuses live mode; no legal documents; seats unenforced |
| Overall launch readiness | **Not ready to sell. Roughly two weeks from a credible free CLI beta.** | Above |

The engine is the asset. It is genuinely useful and it is not yet in anyone's hands.
