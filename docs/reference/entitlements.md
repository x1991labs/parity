---
internal: true
title: Entitlements and commercial model
description: The authoritative specification of what each Parity plan includes, how managed execution is metered and billed, and which parts exist in the code today.
section: Reference
order: 21
---

# Entitlements and commercial model

**This is the one authoritative statement of the commercial model.** It records the owner's decision of 28 November 2026. Where another document or the code disagrees, this page is the intended state and the disagreement is listed in [Where the code disagrees](#where-the-code-disagrees). This page is internal and is not published.

Nothing here is on sale. **Billing is not live and will not be until the owner authorises it.** Stripe is not connected; the code refuses live keys unless `PARITY_ALLOW_LIVE_BILLING=1`.

Status words used on this page, each checked against the repository on 28 November 2026:

- **Exists** — implemented in the code and covered by tests. Not the same as available to a customer: no binary is published and the hosted workspace is not open for sign-up.
- **Specified, not built** — written down (here or in [`MANAGED_EXECUTION.md`](../../MANAGED_EXECUTION.md)); no code.
- **Not started** — named in the model; neither specified in detail nor built.

## Plans

| | Free | Pro | Team |
|---|---|---|---|
| Price | $0 | **$9.99 per month** | **$19.99 per seat per month — proposed, not final** |
| Users | — | One | Per seat |
| Managed execution usage | Not included | Billed separately, per second | Billed separately, per second |

The distinction the plans draw is occasional manual testing (Free) against continuous automated protection (Pro and Team).

### Free

| Entitlement | Status | Evidence, and what is missing |
|---|---|---|
| Accurate manual local comparisons. Full accuracy and findings; nothing hidden or degraded | **Exists** | The engine and CLI (`crates/`); `cargo test --workspace`, `tests/e2e`. No account, no licence check. The binary is not distributed yet |
| Interactive reports | **Exists** | The CLI's HTML report (`parity report`), and the hosted comparison view. On Free the hosted view is meant to be read-only: review is refused on the server (`requireCapability(…, 'review')` in `server/reviews.ts`); the `full_workspace` capability is declared in `server/entitlements.ts` and has no server-side gate |
| Limited history | **Exists** | One hosted project; 7 days' retention, not configurable (`PLAN_DEFINITIONS.free`, enforced in `server/retention.ts` and `server/projects.ts`) |
| Time-limited CI integration trial | **Not started** | No trial exists in the code: no start date, no expiry, no state. Today Free ingests CI uploads indefinitely (25 a day, 300 a month). Length proposed: 14 days, no card (the owner's earlier figure) |
| General-purpose managed cloud execution | **Not included** | By decision. This supersedes the earlier proposal of five managed runs a day on Free |

### Pro — $9.99 per month

| Entitlement | Status | Evidence, and what is missing |
|---|---|---|
| One user | **Not started** | Nothing limits a Pro workspace to one member. A workspace is a Clerk organisation and can have any number of members on any plan |
| Continuous CI integration | **Exists** in part | Ingestion of CI uploads with project tokens, run history and the GitHub Action's job summary and annotations exist. The Action is not on the Marketplace. A status check or pull-request comment posted by the service does not exist |
| Managed execution access | **Specified, not built** | [`MANAGED_EXECUTION.md`](../../MANAGED_EXECUTION.md). No code |
| Scheduled comparisons | **Not started** | Depends on managed execution (`MANAGED_EXECUTION.md` §13) |
| Extended history | **Exists** | Unlimited projects; 90 days by default, configurable up to 365 (`configurable_retention`) |
| Automation and notifications | Notifications **exist, on the wrong plan**; automation **not started** | Email when a run fails exists (`run_notifications`, outbox, Resend adapter) but is granted to Team only. "Automation" is not defined yet: see [Open decisions](#open-decisions) |
| Review: administrators classify differences | **Exists** | `review` capability. Not named in the owner's list; kept because Pro is unusable without it |

### Team — $19.99 per seat per month (proposed)

Everything in Pro, and:

| Entitlement | Status | Evidence, and what is missing |
|---|---|---|
| Shared workspaces | **Exists**, not restricted to Team | Clerk organisations with several members work on every plan today |
| Review and approval workflows | Review by members **exists**; approval workflows **not started** | Any member may classify (`review_by_members`). There is no approval rule (required reviewers, sign-off before merge) |
| Organisation policies | **Exists** | Organisation-wide default policy for new projects (`org_default_policy`) |
| Roles and permissions | **Exists** | Per-person Parity roles `admin`, `member`, `viewer` (`team_members`, `parity.member_roles`) |
| Audit history | **Exists** | `audit_log` capability, `parity.audit_log` |
| Seats | **Not started** as enforcement | A seat count is stored and checkout requires it to cover current members. Nothing stops a member being added afterwards, and nothing adjusts the subscription |

### Rules that apply to every plan

- Entitlements are configuration, enforced on the server, never only in the interface. Limits stay configurable until they are final. **Exists** for today's capabilities and quotas (`server/entitlements.ts`, `PARITY_QUOTA_<PLAN>_<NAME>`).
- The CLI has no invasive licence enforcement and no mandatory online dependency. **Exists**: it makes no licence check.
- **An expired or missing entitlement never turns a failed or unexecuted check into a successful one.** When a paid capability is unavailable the check says so and fails or is neutral. **Exists** for uploads: an upload refused for a plan limit prints a warning and the CLI exits with the comparison's own exit code. To be upheld by everything built later (trial expiry, managed runs refused for a spending limit).

## Managed execution

Managed execution is **built locally and gated off; it is not deployed, not available to anyone, and nothing is billed**. The executor (`crates/parity-executor`) and the control plane (`apps/web/src/server/managed/`, the usage ledger) exist and are tested on a developer machine; [`MANAGED_EXECUTION.md`](../../MANAGED_EXECUTION.md) §16 says what is built and §12 what has to be shown before it can be released (no gate has passed). The statuses in the tables below were written on 28 November 2026 before that work and say "specified, not built" where the section on [destinations](#destinations) and the billing rules of 29 November have since been brought up to date; where a row still says "not built", `MANAGED_EXECUTION.md` §16 is the current statement. Third-party API monitoring is out of scope for the initial release.

### Who may use it

Pro and Team workspaces. Free has no general-purpose managed execution. Whether a new account may run a first comparison against the sample APIs we operate, or with promotional credits, is an [open decision](#open-decisions).

### Destinations

A workspace may target only a destination it has verified it controls.

Brought up to date on 29 November 2026. "Built" here means implemented and tested locally, gated off; **nothing has been verified against a real host or a real DNS resolver**. The full statement is `MANAGED_EXECUTION.md` §5.1.

| Rule | Value | Status |
|---|---|---|
| Methods | Either, for every `https` origin: a DNS TXT record at `_parity-challenge.<host>` holding `parity-challenge=<token>`; or the token served as `text/plain` at `https://<host>[:<port>]/.well-known/parity-challenge/<challenge id>` (the URL carries the challenge id, not the token) | **Decided** (owner, 28 November 2026). Built |
| Who makes the request | The DNS record is looked up by the control plane through a fixed DNS-over-HTTPS resolver; it connects to nothing the answer names. The HTTPS token is fetched by the **executor**, as a signed probe, behind the same egress guard as a run's requests. The control plane sends no request to a customer's host | **Decided** (owner, 28 November 2026: "Move destination verification into the hardened executor."; 29 November 2026: "Keep DNS TXT verification in the control plane, provided it uses the fixed trusted resolver, validates query inputs and never connects to addresses returned by DNS."). Built on both sides |
| Plain `http` | Not a destination | **Decided** (owner, 28 November 2026). Built: refused by the control plane and by the executor |
| Ownership scope | The exact scheme, host and port. No wildcards; a verified origin does not cover its subdomains, its parent, a sibling deployment or another port. One workspace: another workspace must verify the same origin separately | **Decided** (owner, 28 and 29 November 2026: "Authorization must never extend to parent domains, sibling deployments or subdomains."). Built |
| Token | Bound to the organisation, the exact origin, the challenge and the challenge's expiry (an HMAC over them); a token copied anywhere else verifies nothing | **Decided** (owner, 28 November 2026). Built |
| Shared-platform host names (`*.vercel.app`, `*.herokuapp.com`, tunnels, …) | Verified like any other origin, for the exact origin, and authorised for **8 hours** after the last successful check; never extended automatically; the same token renews it until the token's own expiry (7 days) | **Decided** (owner, 29 November 2026: "Approve eight-hour authorization for exact-origin HTTPS token verification on shared-platform hostnames."). Built; the number is configuration |
| Expiry of a custom domain's verification | 30 days after the last successful check; re-checked by the periodic job after 7. A definite negative re-check revokes at once; a re-check that could not get an answer changes nothing | Built with these values. **The 30 days and the 7 are proposals** (`MANAGED_EXECUTION.md` §14, rows 12 and 13) |
| Enforcement of expiry | When a run is admitted, when its job is handed out, and by the executor during the run: a run whose authorisation ends is stopped at that moment and billed for the time it used | **Decided** (owner, 29 November 2026: "Check authorization expiry before admitting a run and enforce it during execution."). Built |
| Record | Who asked for a challenge, a check or a revocation, when, by which method, and what the check found, in the audit log | Built |
| Cost of verifying | Nothing: a verification is never metered, reserved or billed | **Decided** (owner, 29 November 2026). Built |
| Third-party APIs | Not allowed | **Decided** (owner) |

### Price

Managed execution is billed separately from the subscription, **per runner-second**.

- **Provisional reference rate: $0.00005 per runner-second**, which is $0.18 per runner-hour. The owner's figure, to be benchmarked before it is final.
- A **runner-second** is one second during which a runner is executing one run. **[Proposed definition, needs the owner's confirmation]**: metering starts when the executor starts the run's process and stops when that process exits; state preparation and teardown that the configuration asks for are inside the interval; time is measured in milliseconds on the executor's monotonic clock and rounded up to a whole second once per run; there is no minimum charge.
- Amounts are held as integers in millionths of a dollar (the rate is 50 per second), so that no rounding happens before the monthly total.

**Decided on 29 November 2026** (owner; the words are quoted whole in `MANAGED_EXECUTION.md` §8.1):

| Rule | The owner's words | Status |
|---|---|---|
| The credential preflight cannot be switched off in a managed comparison | "Credential preflight is mandatory for managed comparisons." | Built: a plan that switches it off is refused by the executor, always, before anything is sent; and at admission wherever admission reads the plan (it gives up on a plan nested deeper than the engine reads any, or with more than 1,000 blank or comment lines in a row, and leaves that plan to the executor). **Not the same as every comparison being checked**: see below the table |
| Its time is runner time; there is no other charge | "Count its execution time toward actual per-second runner usage. Do not introduce a separate per-request fee." | Built: one meter, the runner-second, measured over the life of the run process. This settles the proposed definition above as far as the preflight is concerned |
| What is never charged | "Do not charge customers for destination ownership verification, queue time or infrastructure failures attributable to x1991 Labs." | Built |
| A failure the customer's configuration causes | "Customer-caused configuration failures should terminate promptly, with clear diagnostics and accurate usage accounting." | Built where the check has something to ask: credentials an environment rejects stop the run before any scenario, with a reason that names the environment, billed for the seconds used; a plan the executor cannot run, or cannot read within ten seconds, is refused before anything is sent and costs nothing. **Not so for a plan that gives the check nothing to ask** (below) |
| Reservations and limits | "Enforce spending reservations and hard spending limits across preflight and execution." | Built: both are sized from the run's maximum duration, which is counted from the start of the run process |

Not decided, and implemented one way pending confirmation:

- A run whose credential check establishes nothing (the check reached only operations that answer anyone) is not stopped, is billed like any run, and is recorded as "not established", never as a successful check (`MANAGED_EXECUTION.md` §14, row 29).
- **A plan can be written so that the check asks nothing.** The engine makes its check with the plan's own plain reads: a `GET` that is expected to succeed, does not say which status it expects, and has no setup steps and no identifier to be found first. A plan with no such scenario (every read pins its status, or is a `HEAD`) is run with the setting on and nothing checked: with credentials an environment rejects, every scenario is sent and the whole run is billed, which is what switching the check off would do. The run's record says "not checked", never a successful check, and says what the plan would need; it says so after the run, because admission cannot tell. Whether such a plan should instead be refused before anything is sent is for the owner to decide (`MANAGED_EXECUTION.md` §14, row 30). The comparison engine is frozen, so the check itself was not changed.
- **Reading a customer's plan has a cost that is bounded by measurement, not by proof.** Admission parses the plan with a general YAML parser to find the setting; four ways of making that parser spend many seconds on a plan inside the size limit were found and closed on 29 November 2026, and another may exist (`MANAGED_EXECUTION.md` §14, row 31).
- **Nothing limits what a plan's YAML aliases expand to in the executor.** A plan of a few kilobytes can be a valid plan of millions of values. The run process gives reading a plan ten seconds and refuses one that takes longer, unbilled; that limits time and not memory (`MANAGED_EXECUTION.md` §14, row 32).
- A managed run whose report the application refuses to store, because it carries more of what the APIs returned than the run asked for, is billed like any run. A correct executor never returns such a report (`MANAGED_EXECUTION.md` §14, row 33).

### Required behaviours

These were written as requirements on 28 November 2026, when nothing in the repository metered time or reserved spend. Since then a usage ledger has been built locally (`apps/web/src/server/usage-ledger.ts`, tested in `apps/web/tests/usage-ledger.test.ts`): reservations, the hard spending limit, settlement, promotional credits, per-run cost and a computed monthly statement, with managed runs settled through it (`MANAGED_EXECUTION.md` §16.3). No payment provider receives anything from it, no invoice is issued, and nothing is billed. The rows below are the requirements as written; this page has not been re-audited row by row against that code.

| Behaviour | Specification |
|---|---|
| Accurate per-second metering | The executor reports start and end for each run from its own clock, signed with the run. The control plane records one usage event per run, keyed by run id so a retry cannot count twice. Acceptance: for a set of runs of known length, recorded runner-seconds equal measured duration rounded up, with no run missing or doubled |
| Atomic spending reservations | Before a run is admitted, its maximum cost (its duration limit × the rate) is reserved against the workspace's available balance in a single database transaction that locks the workspace's budget row. A run that cannot be reserved in full is not admitted. On completion the reservation is replaced by the actual cost and the remainder released. Acceptance: with N runs submitted at once against a limit that fits fewer, exactly the number that fit are admitted |
| Customer-configurable hard spending limits | A monthly limit per workspace, set by an administrator. Usage above it is never charged: admission stops at the limit and a running run is stopped when it reaches its reservation. A run stopped this way is reported as stopped by the limit, never as a pass |
| No billing for queue time | Metering starts at execution, not at submission. Time waiting for capacity or for admission is recorded and not charged |
| No billing for infrastructure failures attributable to us | A run that ends because the executor crashed, lost its control connection, or the control plane failed is recorded with a failure class of `platform`; its runner-seconds are recorded and priced at zero. Failures of the customer's environment (unreachable, slow, rejecting credentials) are class `customer` and are charged. The classification rule must be written before any charge is made |
| Per-run cost visibility | Each run shows its runner-seconds, the rate and the cost; the usage page shows the period total, reservations held, credits remaining and the limit |
| Monthly consolidated invoicing | Usage is totalled per calendar month (UTC) per workspace and invoiced once, in arrears, together with the subscription |
| Configurable promotional compute credits | Credit grants per workspace with an amount, a reason and an expiry, created by an operator. Credits are consumed before billable usage, oldest expiry first |
| Usage accounting independent from Stripe | The ledger (usage events, reservations, credit grants, monthly statements) lives in our own database in the shared `x1991` schema, keyed by organisation and **product**, so that the same accounting can serve all six x1991 Labs products and Suite subscriptions. Stripe, or any other provider, receives a finished monthly total through the billing adapter and is never the record of usage |
| No live billing until authorised | Unchanged: test keys only |

What exists today that this will build on: per-organisation usage counters and quotas in PostgreSQL (`parity.usage_counters`, `parity.org_usage`; migration `20261128180000_parity_usage_quotas`), which count uploads, storage and emails and do not depend on Stripe; and the shared billing tables `x1991.billing_customers` and `x1991.subscriptions`, which already carry a `product` column. These count events, not time, and live in the `parity` schema; the usage ledger above is new work.

### Limits on a managed run

Starting values, configurable, from `MANAGED_EXECUTION.md` §8. **Specified, not built.**

| Limit | Pro and Team (proposed) |
|---|---|
| Concurrent runs per workspace | 3 |
| Scenarios per run | 1,000 |
| Requests per run, both sides, replays included | 10,000 |
| Run duration | 15 minutes |
| Response size | 1 MiB |
| Requests per second per host | 20 |

The earlier limit of 200 managed runs a day is replaced as the cost control by the spending limit; a daily run ceiling stays as an abuse control only.

### Worked example

At the provisional rate of $0.00005 per runner-second:

| Use | Runner-seconds | Cost |
|---|---|---|
| One comparison that executes for 40 seconds | 40 | $0.002 |
| The same comparison scheduled every night for 30 days | 1,200 | $0.06 |
| 20 comparisons a working day, 90 seconds each, 22 days | 39,600 | $1.98 |
| One runner-hour | 3,600 | $0.18 |
| A run that reaches the 15-minute duration limit (also the amount reserved before it starts) | 900 | $0.045 |

A Pro subscriber running the third line pays $9.99 + $1.98 = $11.97 for the month. Queue time adds nothing. If one of those runs had been lost to an executor crash, its seconds would not be charged.

### Our cost per runner-second: an estimate, mostly unconfirmed

**This is an estimate to size the question, not a benchmark. The rate must not be finalised on it.** Nothing has been provisioned or measured. Figures marked † were not read first-hand from Google's price list: they come from [`infra/executor/DEPLOYMENT_PLAN.md`](../../infra/executor/DEPLOYMENT_PLAN.md) (which marks them the same way) or, for the two hourly machine prices, from general knowledge of Google's US list prices that could not be re-read on 28 November 2026 because the pricing page did not load in the tool used. Confirm every one in Google's pricing calculator.

Fixed monthly cost of one executor, from the deployment plan:

| Configuration | Monthly cost |
|---|---|
| `e2-micro` in a US free-tier region: machine $0 (free tier), static IPv4 about $3.65† | about $4† |
| `e2-micro` in Europe: machine about $6–7†, static IPv4 about $3.65† | about $10–11† |
| `e2-small` (not in the deployment plan; listed in case 1 GB of memory is not enough): about $0.0168 an hour† ≈ $12 a month†, plus the address | about $16† |

The cost is fixed; it does not rise with use until a second machine is needed. So the cost per runner-second depends entirely on how many seconds are sold. The plan allows two runs at once on one machine, which is at most 2 × 2,592,000 = 5,184,000 runner-seconds in a 30-day month.

| Monthly fixed cost | Break-even at $0.00005 | Cost per runner-second at 1% use (51,840 s) | at 10% use (518,400 s) | at 100% use |
|---|---|---|---|---|
| $4† | 80,000 s (22 hours) | $0.000077 | $0.0000077 | $0.0000008 |
| $10.50† | 210,000 s (58 hours) | $0.00020 | $0.000020 | $0.0000020 |
| $16† | 320,000 s (89 hours) | $0.00031 | $0.000031 | $0.0000031 |

Reading it:

- At the provisional rate one fully used machine would bring in at most about $259 a month.
- Below roughly 22 billed hours a month (US free tier) or 58 (Europe), the executor costs more than usage brings in. Early on, usage revenue will not cover the machine; the subscription does.
- Not included, and each can be larger than the machine at small volumes: the Cloudflare control plane (queue, workflow, durable object, storage); outbound traffic beyond the free allowance (about $0.12 a GB†); the payment provider's fees, which include a fixed amount per charge and so weigh heavily on invoices of a few dollars; tax; and any second machine for redundancy.
- **Not measured**: how many concurrent runs an `e2-micro` actually sustains, how long real runs take, and what share of executor time is billable. These are what the benchmark the owner asked for must establish.

## Where the code disagrees

Found by reading `apps/web/src/server/entitlements.ts`, `billing.ts`, `members.ts`, `notifications.ts`, `ingest.ts`, `components/site/pricing-data.ts`, the pricing page, the public documentation and the agent rules on 28 November 2026. **No code was changed.**

| # | The model says | The code or text says | Where |
|---|---|---|---|
| 1 | Free has a time-limited CI integration trial | Free has the `ingest` capability permanently: 25 uploads a day, 300 a month, no expiry. There is no trial in the code | `server/entitlements.ts` (`PLAN_DEFINITIONS.free`, `PLAN_QUOTAS.free`), `server/ingest.ts` |
| 2 | Pro is one user | No member limit on any plan; `seats` is null for Pro | `server/billing.ts`, `server/members.ts` |
| 3 | Pro includes notifications | `run_notifications` is granted to Team only; the pricing table shows "Email when a run fails" as Team only | `server/entitlements.ts`, `server/notifications.ts`, `pricing-data.ts` (`PLAN_ROWS`), `docs/hosted-workspace.md`, `docs/reference/hosted-api.md` |
| 4 | Shared workspaces are a Team entitlement | Several members can use a Free or Pro workspace | `server/members.ts`; no gate |
| 5 | Team is per seat | The seat count is stored and checked at checkout only; adding a member later is neither blocked nor billed | `server/billing.ts` (already recorded in `PRODUCT_READINESS.md` and `REMEDIATION.md` C3) |
| 6 | Pro includes managed execution access and scheduled comparisons | Neither exists. The pricing page says managed execution's "pricing is not set"; a provisional rate now exists | `pricing-data.ts` (`PLANNED`) |
| 7 | Free is manual and local, with CI as a trial | Public copy says the Free plan is "The CLI, locally and in CI" and "The CLI is free"; the agent rules say "Free (local CLI, always)"; the binary licence grants free use on CI systems | `pricing-data.ts` (`PLANS`), the pricing page, `agents/RULES.md`, `distribution/public/BINARY-LICENSE.md` §1. Whether this is a contradiction depends on open decision 1 |
| 8 | Usage accounting independent from Stripe, shared across products | Quota counters are independent of Stripe but live in the `parity` schema and count events, not time | `supabase/migrations/20261128180000_parity_usage_quotas.sql` |
| 9 | Free has no general-purpose managed execution | The onboarding flow in `MANAGED_EXECUTION.md` §1 has a new account run a managed comparison before choosing any plan | `MANAGED_EXECUTION.md` §1; see open decision 2 |
| 10 | `full_workspace` separates Free from Pro | Declared and returned to the client; never checked on the server | `server/entitlements.ts` (already recorded in `PRODUCT_READINESS.md`) |
| 11 | The hosted service never calls customer APIs | Still an architecture rule for agents; managed execution will end it, through the executor | `agents/RULES.md` ("The hosted service never calls customer APIs"); to be reworded when managed execution is built |

## Open decisions

1. **What "CI integration" gates.** The CLI cannot be stopped from running in a CI job without a licence check, which the rules forbid, and the binary licence grants CI use. This page therefore reads "continuous CI integration" as the hosted side: accepting uploads from CI, keeping their history, and anything the service posts back to a pull request. If the owner means that unattended CI use of the binary itself is paid, the licence, the rule against licence enforcement and the public copy all change (`distribution/LEGAL-QUESTIONS.md` L10).
2. **First managed comparison for a new account.** The onboarding goal (a first result in 60–120 seconds, no plan to pick) conflicts with "no managed execution on Free" unless one of these is chosen: the first run is limited to the sample APIs we operate; a new account receives promotional compute credits; or onboarding to managed execution begins with starting Pro.
3. **Trial length and what it covers.** Proposed 14 days, no card.
4. **Definition of a runner-second**, rounding and minimum (above).
5. **What "automation" means on Pro.** Candidates: scheduled comparisons, outgoing webhooks, an API token for starting runs. None is specified.
6. **Which plan the existing review capability belongs to**, since the owner's list names review under Team only.
7. **Team price.** $19.99 per seat per month is proposed.
8. **Whether a default spending limit applies to new workspaces**, and its amount.
9. **The rate**, after a benchmark on the real executor.
