# Parity — agent briefing

**Parity** is behavioural regression testing for APIs: it runs the same scenarios against two
versions of an API (baseline and candidate) and reports where their behaviour differs.
Tagline: *Behavioural testing for modern software teams.* It is the first of six products from
x1991 Labs. Pre-release, v0.1.0. Repository: `x1991labs/parity` (private).

## Read in this order

| File | Read it when |
|---|---|
| [`STATE.md`](./STATE.md) | Always, first. What works, what is half done, what is next. |
| [`COMMANDS.md`](./COMMANDS.md) | Before you build, run or test anything. |
| [`RULES.md`](./RULES.md) | Before you write code, copy or touch an external service. |
| [`MAP.md`](./MAP.md) | To find where something lives and who it talks to. |
| [`SERVICES.md`](./SERVICES.md) | Before touching Clerk, Supabase, Cloudflare, Resend, Stripe, PostHog or GitHub. |
| [`PITFALLS.md`](./PITFALLS.md) | Before you repeat a mistake that has already cost time. |

Deeper background: [`docs/architecture.md`](../docs/architecture.md) (design and decisions) and
the documentation under [`docs/`](../docs).

## The product in one minute

- **Engine + CLI (Rust, `crates/`)** — proprietary, free to use. Runs on the customer's machine or CI
  runner. Never hosted by us. Sources (OpenAPI, YAML workflows, request files, Postman) become
  scenarios; the runner executes each against both environments; the diff is semantic and
  deterministic; the output is a redacted `parity.report/v1` JSON report.
- **GitHub Action (`action/`)** — wraps the CLI: job summary, artifacts, exit code.
- **Hosted workspace (`apps/web`, Next.js 16)** — receives redacted reports, shows the diff
  viewer, run history and review. Also serves the landing page, docs and a public demo.
- **Three outcomes that must never be merged:** `changed` (behaviour differs), `error`
  (infrastructure failed; says nothing about behaviour), `inconclusive` (cannot support a verdict).
- **Workflows:** Compare and CI are built. Watch (monitoring external APIs) is planned; the
  engine's `Transport` trait exists for it.

## Platform (decided by the owner — do not relitigate)

Clerk (identity + organisations, shared by all products) · Supabase PostgreSQL (data) ·
Cloudflare Workers via OpenNext (hosting) + R2 (artifacts) + Hyperdrive + Queues ·
Resend (email) · Stripe and PostHog behind adapters · GitHub Actions (CI/CD).
Every external service sits behind an adapter with a credential-free local substitute.
Development environments only; budget $0 in development, $5–30/month in early production.

## How to work here

1. Read `STATE.md`. Do not redo finished work or trust a claim there without running its check.
2. Run the relevant tests before and after your change (`COMMANDS.md`).
3. Stay inside the directories your task names. Several agents often work in this tree at once.
4. Report honestly: say what you ran and what it printed. Never report a test you did not run.
5. Update `STATE.md` before you stop.
