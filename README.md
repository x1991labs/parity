# Parity

**Behavioural testing for modern software teams**

Parity compares how two versions of an API actually behave and reports the differences before
they reach production. Think of a Git diff, for behaviour instead of source.

It is the first product from [x1991 Labs](https://x1991labs.com). Pre-release, version 0.1.0.

```text
  baseline   http://localhost:8080
  candidate  http://localhost:8081
  scenarios  89 from 3 sources · seed 42 · concurrency 8

  ✗ Order lifecycle with discount  workflow · 4 steps · 24ms
      step 4 · Retrieve the order · GET /orders/ord_1014
      ~ `$.discount` changed from {"code":"WELCOME10","percent":10} to null.
      ~ `$.total` changed from 57.59 to 63.99 (Δ +6.4).

  ? GET /health · valid request
      Every difference also appears between two runs of the baseline, so it cannot be
      attributed to the candidate. Add ignore rules for: $.uptime_ms.

  89 scenarios  ·  73 unchanged  ·  14 changed  ·  2 inconclusive
  ✗ Behaviour changed in 14 of 89 scenarios
```

- **Compare** — point Parity at two running versions of an API and see what differs.
- **CI** — the same comparison on every pull request, as a required status check.
- **Watch** — detecting changes in external APIs you depend on. Planned; the engine is built for it.

The engine and CLI run entirely on your machine or CI runner. No account is needed.

## Try it in five minutes

You need a Rust toolchain (to build the CLI) and Node.js 22.13 or newer (for the example API).

```bash
git clone https://github.com/x1991labs/parity && cd parity
cargo install --path crates/parity-cli          # installs `parity`

# Two versions of the example API: the second one has seeded regressions.
node examples/shop-api/server.mjs --variant baseline  --port 8080 &
node examples/shop-api/server.mjs --variant candidate --port 8081 &

cd examples/shop-api
parity compare            # exits 1 — behaviour changed
parity report --open      # the same result as a local HTML report
```

[`examples/shop-api`](./examples/shop-api) lists every seeded difference and the scenario that
finds it. For your own API, start with `parity init`.

For a PocketBase API with a collection export and a two-state business transition, the experimental CLI can learn a workflow on a disposable baseline and replay it in CI. [Learn and replay a recipe](./docs/proven-recipes.md)

## In CI

```yaml
- name: Check API behaviour
  uses: x1991labs/parity-action@v1
  with:
    baseline: http://localhost:8080
    candidate: http://localhost:8081
    config: parity.yaml
```

The action lives in [`action/`](./action) and is not published to the Marketplace yet. Your
pipeline starts the two instances; the action runs the comparison, writes a job summary,
uploads the reports and fails the check when a policy is violated. Exit codes separate
behavioural changes (1) from environment failures (2), configuration errors (3) and
inconclusive runs (4).

## The workspace

```bash
npm install
npm run dev               # http://localhost:3000
```

- `/` — landing page, `/docs` — documentation, `/pricing`
- `/demo` — the workspace on demonstration data, no account needed
- `/app` — the hosted workspace (sign-in through Clerk, or local identities with `PARITY_AUTH=local`)

With no credentials configured the app uses local substitutes for every external service
(in-process Postgres, local identities, local billing and email), so it runs from a fresh clone.
See [`apps/web/.env.example`](./apps/web/.env.example) for every variable.

## Repository

| Path | |
|---|---|
| [`crates/parity-engine`](./crates/parity-engine) | Comparison engine (Rust library) |
| [`crates/parity-cli`](./crates/parity-cli) | The `parity` command |
| [`action/`](./action) | GitHub Action |
| [`examples/shop-api`](./examples/shop-api) | Example API with seeded regressions |
| [`apps/web`](./apps/web) | Workspace, landing page and docs (Next.js) |
| [`packages/ui`](./packages/ui) | x1991 Labs design tokens and primitives |
| [`packages/email`](./packages/email) | Shared transactional email |
| [`packages/report`](./packages/report) | TypeScript types for `parity.report/v1` |
| [`docs/`](./docs) | Documentation source · [architecture and decisions](./docs/architecture.md) |

## Tests

```bash
cargo test                                 # engine and CLI
cargo build && npm run test:e2e            # the real binary against the example APIs
npm test -w @x1991/parity-web              # hosted backend and UI logic
npm test -w @x1991/email                   # email templates and provider
```

## What Parity does not claim

Parity compares the scenarios it is given. Generated scenarios are a bounded, reproducible
sample of an API's input space, not coverage of it, and an unchanged result is not a proof that
two versions are equivalent. Matching responses do not prove matching state — which is why
workflows read state back.

## Licence

Parity is proprietary software. © x1991 Labs. All rights reserved. No licence to use, copy,
modify or distribute this code is granted except by written agreement with x1991 Labs.
