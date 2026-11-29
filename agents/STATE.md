# State

Last updated: 2026-11-29. Update this file whenever you finish, start or abandon work.
A line here is a claim; the "check" column is how to verify it. Do not trust it blindly.

## Managed admission · 29 November 2026

The admission reader on `work/managed-admission-memory` stops before parsing more than 65,536
YAML lexemes and stops composition at its first error. If admission defers a plan, the executor
still reads it and refuses a disabled preflight before sending any requests. The boundary is
covered in `managed-dispatch.test.ts`. The real-executor tests cover refusal and zero billing
after deferral. Locally, 72 dispatch tests, 17 real-executor tests and 21 wire tests passed, as did
the web TypeScript check. The executor test certificates were generated with OpenSSL 3.
A native Node smoke test with a 64 MiB old-space limit passed five rounds of ordinary, near-limit
and deferred configuration. A separate baseline/candidate/candidate/baseline run used four fresh
Node 26.13.0 arm64 processes with the same 64 MiB limit, dependency tree, warm-up, and 219,049-byte
synthetic plan. `8a1f167` parsed the plan at 155,952 and 158,480 KiB peak process RSS. The patch
deferred it at 138,544 and 138,864 KiB. Host one-minute load ranged from 5.75 to 5.90.
The branch awaits independent verification. Isolate memory on a Worker and executor memory during
alias expansion remain open.

## Now: the remediation programme (owner, 2026-11-28)

**`REMEDIATION.md` is the source of truth** for what is done, with the test that proves each
row. `PRODUCT_READINESS.md` is the audit it answers. Read both before starting anything.

- Phases 1 and 2: accepted by the owner.
- Phase 3 (distribution): prepared and rehearsed on real Linux, macOS (arm64 and Intel) and
  Windows runners. `x1991labs/parity-action` and `x1991labs/homebrew-tap` exist, **private**,
  placeholder only. Nothing is published. Waiting on incorporation, the founder's signing key
  (`distribution/KEYS.md`), legal review (`distribution/LEGAL-QUESTIONS.md`) and approval.
- Phase 4 (production workspace): preparation started (suite passes on PostgreSQL 17; restore
  drill). Nothing provisioned.
- Phase 5 (managed execution): specification revision 2; **the executor and the control-plane
  side are both implemented and tested locally, gated off** (see below). The owner ruled that
  read-only execution is not enough and nothing customer-controlled is reachable until the
  outbound path is verified on the real host. Not provisioned; the release gates are all still
  open. **Half done, on purpose: verification by the well-known HTTP token.** The control plane
  no longer makes that request (owner, 2026-11-28); it is a probe job for the executor, built
  on the control-plane side only. The executor's side is specified and **not built** because
  `crates/` is frozen for acceptance round 1. Next, once the round concludes: implement
  `infra/executor/ARCHITECTURE.md`, "Deferred until acceptance round 1 concludes".
  placeholder only. Nothing is published. Waiting on the founder for the signing key
  (`distribution/KEYS.md`), the binary licence (`distribution/LEGAL-QUESTIONS.md`) and approval.
- Phase 4 (production workspace): procedures written and rehearsed locally; **nothing
  provisioned, no migration applied to any remote database.** Read `docs/operations/README.md`.
  Environment separation check (`npm run env:check -- staging|production`, refuses today because
  neither exists), migrations with a staging gate (`npm run db:migrate:env`), readiness endpoint
  (`GET /api/health/ready`), rollback and forward-fix procedure, monitoring specification (no alert
  is configured anywhere), restore drill at 100,000 runs. Check: `scripts/rehearse-migrations.sh`
  and `scripts/restore-drill.sh --synthetic 100000` in `apps/web`, against a local PostgreSQL.
- Assisted proposals (`parity propose`): built, with an offline rule-based provider and a model
  provider tested against a local stand-in. Never measured with a real model (no credentials).
- Third-party benchmark: `scripts/bench-external.sh` (Gitea, go-httpbin, json-server in local
  containers). It found defects the internal fixtures could not; see `REMEDIATION.md`.
- **Managed-execution executor: implemented locally** in `crates/parity-executor` (guarded
  transport, Ed25519-signed jobs, sealed credentials, one process per run, limits, cancellation,
  outbound-only polling). 107 tests, all on loopback: `cargo test -p parity-executor`. Read
  `infra/executor/ARCHITECTURE.md` first: §6 says what is proven and what is not, §7 lists the
  open decisions. **Nothing is provisioned or deployed.** The control-plane side now exists (next
  item); the stand-in under `tests/support/` is for the crate's own tests. Not run anywhere: `infra/executor/nftables.conf` and `parity-executor.service`,
  the separate run user, anything on Linux. Tests reach loopback through the `test-hooks`
  feature; a build with it fails `parity-executor self-check` and must never be deployed.
- **Managed-execution control plane: implemented locally, gated off** (2026-11-28), in
  `apps/web/src/server/managed/` with migrations `20261128210000_parity_managed_execution` and
  `20261129000000_parity_managed_probes` (**applied nowhere**): destination verification,
  admission with an atomic ledger reservation, the executor's polling protocol (signed jobs,
  cancellations and verification probes, sealed credentials, leases, idempotent results),
  settlement, a kill switch. No UI. Read `MANAGED_EXECUTION.md` §5.1, §5.7, §12 (gate table:
  proven locally versus not) and §16, then `docs/operations/managed-execution.md`. Check: in
  `apps/web`, the hosted suite on Postgres (513 tests: 512 pass and one, which needs the crate's vectors program, is skipped); for the end-to-end test build the
  binary first with `cargo build -p parity-executor --features test-hooks`, otherwise
  `managed-e2e.test.ts` is **skipped** (it says so) and proves nothing. It also needs the
  `openssl` command: the two stub APIs speak TLS with certificates made for the run.
  - **Verification, as decided by the owner on 2026-11-28 (second round; quoted in
    `MANAGED_EXECUTION.md` §5.1):**
    - **The web application sends no request to a customer's host.** `adapters/probe` and
      `PARITY_MANAGED_HTTP_PROBE` are deleted. `tests/managed-boundary.test.ts` lists every
      outbound call site in `apps/web/src`, `apps/web/cloudflare` and `packages/email/src` and
      fails on a new one: **if you add a `fetch`, a socket or a client library, add it to that
      list with where it connects, and never with a destination a customer supplies.** Discovery
      or "import from URL", when built, must be an executor job.
    - **The well-known HTTP check is a probe job for the executor** (`probes.ts`,
      `probe-dispatch.ts`, wire types in `wire.ts`): `POST …/check` answers 202 and the
      destination changes only when a signed result arrives. **The crate does not implement it**,
      so with the real executor the check answers `503 verification_probe_unavailable` and
      nothing verifies by HTTP. The tests use a stand-in executor (`tests/managed-helpers.ts`,
      `runProbe`), which is the reference for the crate's implementation.
    - **Shared-platform host names** (`*.vercel.app`, `*.herokuapp.com`, …: the Public Suffix
      List's private section) are verified for their exact origin, for 8 hours
      (`PARITY_MANAGED_SHARED_VERIFICATION_HOURS`; **the number is a proposal awaiting the
      owner**), never renewed by the periodic job.
    - **Tokens are bound** (HMAC) to organisation, origin, challenge and expiry (`challenge.ts`);
      the binding is checked before a check starts and before a verification is written. The
      key is derived from `PARITY_DATA_KEY`; previous data keys keep old tokens valid.
    - **Plain http is not a destination**: refused at challenge, admission and hand-out.
    - The DNS-TXT lookup stays in the web application (it asks a public resolver and connects
      to nothing the answer names): analysed in §5.1, flagged for the owner (§14 row 24).
  - With `PARITY_MANAGED_EXECUTION` shut every managed route answers 503. Keep it shut. A test
    finds the managed routes by reading route sources for `@/server/managed/`: a new route that
    imports from there is covered automatically, one that does not is not.
  - Wire compatibility with the crate is pinned by `tests/fixtures/executor/vectors.json`,
    generated from the crate (README beside it). If the crate's wire format changes, regenerate
    and expect `managed-wire.test.ts` to fail first.
  - Never verified: real DNS, a verification probe carried out by a real executor, anything on
    Workers, whether a Worker may hold a poll for 25 s. Nine protocol observations for the
    executor's owner are in `infra/executor/ARCHITECTURE.md` §8; the crate was not changed.
    Decisions waiting for the owner: `MANAGED_EXECUTION.md` §14, rows 12, 13, 15–18 and 21–26.
  - **Found on 2026-11-28, not fixed here (outside this work):**
    - `managed-e2e.test.ts` as merged **failed** against an executor built from the merged
      `crates/` (12 requests where it expected 6): the engine now sends a credential preflight
      by default (`execution.preflight`, up to three reads per environment). The test's plan
      now sets `preflight: false`. Nobody has decided whether a managed run should preflight,
      or whether its requests count against the run's limits and the customer's bill.
    - `tests/quotas.test.ts` "the organisation quota holds the rest back…" fails when run in
      the last 30 minutes of a UTC day, on the unmodified tree too: held email waits
      `min(now + 30 min, next UTC day)` (`outbox.ts`, `HOLD_MS`), and the test then looks one
      second before midnight. A defect of the test, not of the quota.
    - `docs/reference/entitlements.md` (the "Methods", "Token" and "Expiry" rows of its
      verification table) still describes verification as first proposed (`parity-verification`,
      the token in the URL, "specified, not built") and knows nothing of the short period for
      shared platforms, plain http being refused, or the executor making the request.
      `legal/TERMS-OF-SERVICE.md` (managed execution, item 1) is still true as worded.
    - `cargo test -p parity-executor` was not run on the merged tree.
  - New dependencies in `apps/web`: `@noble/curves`, `@noble/ciphers`, `@noble/hashes` (pure
    JavaScript Ed25519, X25519, XSalsa20-Poly1305, BLAKE2b) and `tldts` (Public Suffix List).
- Managed execution executor: the owner approved a dedicated Rust server **on Google Cloud**,
  $10 a month to start. Plan: `infra/executor/DEPLOYMENT_PLAN.md`. **Do not provision** until the
  owner approves the configuration (five questions at the end of the plan).
- Two third-party sets, kept apart: `scripts/bench-external.sh` is the development set (the
  engine was changed because of it); `scripts/eval-heldout.mjs` is held out. **Never change the
  engine in response to the held-out set in the same piece of work.** If you fix something it
  showed, retire that application from the set and add a new one.
- Held-out results (2026-11-28) are in `REMEDIATION.md`. Their worst finding (identical Directus
  installations reported as changed on every run) is **fixed** by resource identity
  (`crates/parity-engine/src/identity.rs`, `docs/identity.md`, `tests/identity.rs`). Directus,
  PostgREST and httpbin are therefore development examples now; the held-out set was replaced.
- `scripts/eval-heldout.mjs` runs `target/release/parity` unless `PARITY_BIN` is set. A stale
  release binary silently measures the old engine: build it first, or set `PARITY_BIN`.
- Phase 6: specification only. **`docs/reference/entitlements.md` is the authoritative commercial
  model** (owner, 2026-11-28): Free (no general-purpose managed execution, time-limited CI trial),
  Pro $9.99/month for one user, Team $19.99/seat (proposed), managed execution billed per
  runner-second (provisional $0.00005, not benchmarked). It lists eleven places where the code
  disagrees (no trial, Pro not limited to one user, notifications Team-only, seats unenforced,
  no metering or spend ledger) and nine open decisions. **No code was changed for it.**
- Legal: drafts only, each marked "DRAFT — not reviewed by a lawyer — not in force":
  `distribution/public/BINARY-LICENSE.md`, `legal/TERMS-OF-SERVICE.md`, `legal/PRIVACY-POLICY.md`.
  The review packet is `distribution/LEGAL-QUESTIONS.md`. **Publication is blocked on the
  incorporation of x1991 Labs, Inc.**; never publish under the founder's personal name. Keep the
  word DRAFT in the licence until it is reviewed: `stage.mjs` uses it as the gate.
- Sigstore and provenance: job `provenance` in `.github/workflows/release.yml`, **off by default
  and never run**. Keyless signing writes the private repository's name and commit hashes to a
  public log for good, so do not tick "sigstore" or set `PARITY_SIGSTORE_KEYLESS` without the
  owner's say-so. Attestations cannot work here (private repository, GitHub Free plan). The
  installers still verify only the founder's signature. Checklist for the first rehearsal:
  `distribution/SUPPLY-CHAIN.md`. Release-workflow actions are pinned to commit hashes.
- Held-out results (2026-11-28) are in `REMEDIATION.md`. Worst finding, **not fixed**: two
  identical Directus installations are reported as changed on every run, because pre-existing
  per-instance random ids are not paired. httpbin was never completed.
- Phase 6: usage accounting for managed execution is built (`apps/web/src/server/usage-ledger.ts`,
  migration `20261128200000_x1991_usage_ledger`, 62 tests). Its only caller is the managed
  control plane (`server/managed/runs.ts`, `executor.ts`), which is gated off: the gate
  `PARITY_MANAGED_EXECUTION` is shut, and it has no Stripe dependency by design
  (a test pins that — do not import billing code into it). Rate 50 micro-dollars per runner-second,
  provisional, not benchmarked. Plans in `server/entitlements.ts` follow the owner's definitions;
  `NAMED_ENTITLEMENTS` there says which named entitlements have nothing behind them (six). No live
  billing.
- Four release gates in `apps/web/src/server/gates.ts` (registration, uploads, managed execution,
  live billing). A deployed build starts with all four shut: **a production deploy now needs
  `PARITY_UPLOADS=1` and `PARITY_PUBLIC_REGISTRATION=1` (or an allowlist) set on purpose**, and
  `PARITY_ENVIRONMENT`. Development defaults are unchanged.

- **The engine is frozen at `b664c42` (owner, 2026-11-28).** Do not change `crates/` until the
  owner approves `ENGINE_QUALITY.md` (acceptance criteria, two-round stopping condition).
  `EVALUATION.md` is the evidence and lists the frozen engine's known defects. The first is a
  regression from this phase: a `servers` URL without a scheme (Directus) is taken for a base
  path and nothing is reached. Not fixed, on instruction.
- Release blockers for the next phase, set by the owner: automatic content-only identity
  pairing, and automatic timestamp suppression (`resource_times`). Results must distinguish
  observed equivalence, verified correspondence, user-approved normalization and unresolved
  differences; likely noise gets a proposed rule, accepted with one command and persisted.
- Evaluation rules: every result carries the engine revision (the rig refuses a binary older
  than the last engine commit); first-pass results stay unmodified in `tests/heldout/`; a
  rerun on an application already seen is a regression check, never validation. Exposed so
  far: Directus, PostgREST, httpbin, Vikunja, Meilisearch (engine changed because of them) and
  Mealie, Gotify, Homebox (seen, not fixed against).
- **Acceptance round 1: the rig is prepared and the applications are untouched (2026-11-28).**
  Six applications and a reserve list of four were selected and committed before any was
  started: `tests/acceptance/round-1/SELECTION.md` (Mailpit, Grocy, Unleash, CTFd, Traccar,
  Planka; reserve Linkding, Shlink, Flipt, Pi-hole). Targets: `scripts/eval/targets-acceptance-1.mjs`;
  runner: `scripts/eval-acceptance.mjs` (defaults to 20 repeats and 30 faults). **Parity has
  never been run against any of the ten. Do not run `scripts/eval-acceptance.mjs`, or `parity`
  by hand, against them before the frozen revision of the round: the first run is the result.**
  To check that they still start and are seeded, use the script that does not touch Parity.
  Check: `PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval/verify-targets.mjs --dry-onboard`
  (106 checks, 0 failed; output kept in `tests/acceptance/round-1/`). Not done, because it
  needs Parity: the targets' `onboard()` has only been exercised on a stand-in `parity.yaml`,
  and the harness does not yet read `wrongCredentials`, `publicRoutes` or `secrets`.
- The Docker VM disk on this machine fills up (it invalidated one evaluation pass). Check
  `docker run --rm alpine df -h /` before a long run.

- **Acceptance round 1 (2026-11-29): not met** at `engine-freeze-1`. Results and the criteria
  are in `ENGINE_QUALITY.md` §8; raw evidence in `tests/acceptance/round-1/`. Failed: H1 (a
  `volatile` rule proposed for the whole answer `$` concealed faults on CTFd), H6 (preflight
  does not stop curl-imported scenario sets that include a public route), S1 to S5. **Do not
  change `crates/` until the owner approves the round 2 remediation scope.** Round 2 is the
  last formal round. Mailpit, Grocy, Unleash, CTFd, Traccar and Planka are now exposed.
- Managed execution control plane: built in `apps/web/src/server/managed/`, gated off, verified
  end to end against the real executor binary locally (5 tests). Verification over HTTP is
  designed as an executor probe job; **the executor side is not built** (deferred crate change,
  `infra/executor/ARCHITECTURE.md`), so nothing can be verified by HTTP yet.

Things learned the hard way in this programme

- One clean run proves nothing about false positives. `scripts/measure-discovery.mjs` compares
  each identical pair repeatedly; two real defects (F1, F2) showed up in 1–2% of runs only.
- `tests/e2e` runs `target/debug/parity`. Run `cargo build` before it, or you are testing an
  old binary.
- Before every commit: `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`
  (MSRV 1.80: no `Option::is_none_or`), `cargo test --workspace`, `node --test tests/e2e/`,
  `npm test -w @x1991/parity-web`, `npx tsc --noEmit -p apps/web`.
- Docker on this machine resolves names unreliably; pass `--dns 1.1.1.1`
  (`PARITY_TEST_DOCKER_DNS=1.1.1.1` for `scripts/release/test-install.sh`). `/tmp` is not shared
  with the Docker VM; mount paths under the home directory.
- Migrations `20261128190000_parity_run_coverage`, `20261128200000_x1991_usage_ledger`,
  `20261128210000_parity_managed_execution` and `20261129000000_parity_managed_probes` are in the
  repository and **applied nowhere**. Adding a migration: also add its name to
  `apps/web/src/server/ops/schema.ts` (a test fails otherwise), and keep it additive.
- The Docker VM on this machine has almost no free disk (about 220 MB on 28 November; 58 GB of
  other projects' images). A production-sized PostgreSQL does not fit in a container volume: put
  the data directory on the host (`-v ~/somewhere:/var/lib/postgresql/data -e PGDATA=…/pgdata`).
  Filling that disk affects every container on the machine.
- The pricing page (`components/site/pricing-data.ts`) and the project settings string "Part of
  the Team plan." still describe notifications as Team; in code they are Pro and Team since the
  owner's plan definitions. The design is frozen, so they were left: ask before changing.
- amd64-only container images do not run on this machine (no emulation). Use multi-arch images.
- A hosted test that fails half-way can leave a row in the test database's `schema_migrations`
  (the readiness test deletes and re-inserts one); the next run then fails in `platform.test.ts`
  with a count that is off by one. Use a throwaway database, or delete the stray row.
- The hosted suite runs on real Postgres with `PARITY_TEST_DATABASE_URL=… npx vitest run
  --no-file-parallelism`. Without that flag it fails wholesale and means nothing. Port 55439 on
  this machine is another project's Postgres; use a different port.
- Pushing to `main` cancels the Performance run in progress (same concurrency group).
- The design is frozen. Text added to the workspace in this programme (run facts rows, the
  "bodies were not uploaded" message) uses existing components and styles only.

## Deployed

- **x1991labs.com (corporate site)** — source in `sites/labs/` (Astro 7 + TypeScript, static,
  no client JS; standalone package, not an npm workspace; see its README). Content and product
  availability come from `sites/labs/src/config/site.ts`.
  **Live** since 2026-11-28 with the owner's approval: Worker `x1991labs-site`, custom domains
  `x1991labs.com` + `www`, zone setting "Always Use HTTPS" on. Each further deploy needs the
  owner's say-so. `wrangler` is not logged in on this machine and `cf deploy` ignores
  `wrangler.jsonc`, so the deploy was done by copying `dist/` to a temp folder with an
  equivalent `cloudflare.config.ts` and running `cf deploy` there. After `wrangler login`,
  `npm run deploy` in `sites/labs` does the same thing.
- **parity.x1991labs.com (pre-launch site)** — live since 2026-11-28 at the owner's request:
  public pages only, Worker `parity-site` (wrangler env `site`), workspace and API switched
  off, pre-release notice shown. Details and redeploy command in `apps/web/CLOUDFLARE.md`.
  `wrangler` is now logged in on this machine. Launch scope decided: **without** managed cloud
  execution.
- **Sending domain `mail.x1991labs.com`** — verified in Resend, test email delivered
  2026-11-28. Replaces the temporary `mail.zharnikov.dev`, which is fully removed.

## Paused (owner, 2026-11-28)

- Managed cloud execution: not part of the first launch. Since this note was written the
  executor and the control plane were implemented locally and gated off (see the top of this
  file); nothing is provisioned and the gate stays shut.
- (The Cloudflare Workers layer was reviewed on 2026-11-28; findings fixed or listed in
  `apps/web/CLOUDFLARE.md`, which is also the first-deployment checklist.)

## Design frozen (owner, 2026-11-28)

The redesign below is approved, committed and **deployed** to `parity.x1991labs.com`
(Worker `parity-site`, version `047ba239`, commit `dcaefa5`). The design is frozen: no visual
changes unless the owner names a concrete usability problem.

Next, in this order: (1) the product readiness and usability audit the owner will send — an
accurate account of what exists, what a real customer can do with it, and what separates it from
a commercially usable release — **before any new functionality**; then (2) managed cloud
execution, CLI binary distribution, production security and commercial readiness.

Verified in production on 2026-11-28: all public routes, `/downloads/` archive and checksum,
HSTS / nosniff / frame / referrer / permissions headers, Brotli on pages, JSON and JS, immutable
caching of hashed assets, no horizontal overflow at 320–1440px, Lighthouse 100×4 on five pages.
Not present: a Content-Security-Policy on the Parity site (the corporate site has one).

- Diff tints name the side (`--x-side-baseline` ink, `--x-side-candidate` violet), never
  red/green: a candidate value is not correct because it is new.
- `node scripts/package-shop-api-example.mjs` builds the standalone Shop API example
  into `apps/web/public/downloads/` (served at `/downloads/`, archive and `.sha256` committed).
  The owner approved MIT **for this example only**; all Parity product code stays proprietary.
  The script copies an allowlist and refuses to package anything that points into the product
  tree. Re-run it whenever `examples/shop-api` changes.
- The owner accepted the limits documented in `apps/web/PERFORMANCE.md` for now.
- **Design is frozen after this deployment.** Next is a product readiness and usability audit
  (owner's prompt), before any new functionality.


- **Homepage redesign and workspace copy pass.** Uncommitted in the working tree; the live
  `parity.x1991labs.com` still serves the previous page. The owner must approve before any deploy.
  - Homepage (`apps/web/src/app/(site)/page.tsx`, `landing.css`,
    `components/site/product-visuals.tsx`): left-aligned editorial layout after the owner's
    brief — definition, one large product visual, philosophy, four feature sections each shown
    through a static rendering of the real interface, changelog (`src/lib/changelog.ts`), closing
    action. Headline and supporting copy are the owner's wording (`SITE.tagline`,
    `SITE.description`); do not reword them. No eyebrows, pills, gradients, bento grids, centred
    hero or two-tone headline. Every value in the visuals is copied from
    `fixtures/reports/07-pr-128-release.json` and the demo index; keep it that way.
  - The embedded interactive viewer was removed from the homepage (it lives at `/demo`).
  - Public-site chrome (`components/site/site.css`, header, footer) uses px sizes and its own
    `.p-*` classes: unlayered CSS outranks Tailwind utilities, so do not mix `md:hidden` with them.
  - Workspace: explanatory paragraphs, redundant subtitles, badges and keyboard hints removed
    (owner's "every visible element must earn its place" brief). Security and data-loss warnings
    stayed. Policy text moved into run Details; sidebar "Projects" is now the group link.
  - Changelog entries must describe things that are in the repository on the stated date; work
    that lands together is one entry.
  - Pricing and documentation use the same type scale and grid as the homepage (`.p-*`, `.pr-*`,
    `.d-*` in `components/site/site.css`); the mark's candidate bar is `--x-accent` everywhere,
    including the workspace and the demo.
  - Before launch the header has no button: the hero's "Explore the demo" link is the one path to
    the demo. Homepage copy must not describe Parity as local-only — managed cloud execution is
    named as planned and must stay labelled that way until it exists.

  - **Craft pass (third round).** Run view: one-line run header, workflow collapsed to the
    selected step, diff first-class (red/green sides, unchanged lines folded to one line of
    context), review actions appear inside the difference being reviewed, review rail beside the
    diff when the pane is ≥1040px, scenario details behind a disclosure. Sidebar is 200px and
    collapsible (`S`, remembered in `localStorage`). Selection and focus use `--x-accent` /
    `--x-selected`; `.x-side` puts the mark's two bars beside every Baseline/Candidate label.
  - Homepage visual is one regression (four matching statuses, then the two differing values),
    not a dashboard. Pricing is one comparison (`PLAN_ROWS` in `pricing-data.ts`, which must
    mirror `server/entitlements.ts`).
  - **Commercial consistency.** Parity is proprietary freemium. Public docs no longer tell anyone
    to clone or build the private repository; installation says the CLI is not distributed yet.
    `docs/architecture.md` and `docs/reference/hosted-api.md` carry `internal: true` and are not
    published. Links that leave `docs/` render as plain text. No public page links to GitHub.
    Managed cloud execution is described as planned everywhere (homepage, pricing, security).
    Vulnerability reports go to `security@x1991labs.com` (catch-all mail routing).
  - Clerk's bot protection sets third-party cookies and costs Lighthouse best-practices points on
    `/app`. The owner said not to disable it; see `apps/web/PERFORMANCE.md`.

## Working and verified

- **Performance budgets** — see `apps/web/PERFORMANCE.md`. Public pages at Lighthouse
  100/100/100/100 on the production build; workspace at 100 (desktop) with a 10,000-scenario
  run in the local Workers preview. Enforced by `npm run perf:public` (Lighthouse CI) and
  `npm run perf:workspace`, both in `.github/workflows/performance.yml`. Clerk loads only under
  `/app`, `/sign-in`, `/sign-up` (`ClerkBoundary`); never mount it in the root layout.
- **Mail routing** — Cloudflare Email Routing forwards `*@x1991labs.com` and
  `*@mail.x1991labs.com` to the owner (catch-all rule).

| Area | Status | Check |
|---|---|---|
| Engine + CLI | `init`, `import`, `compare`, `validate`, `report`, `upload`. See `REMEDIATION.md` for what is verified and how. | `cargo test --workspace` (98 tests), `node --test tests/e2e/` (38 tests), `node scripts/measure-discovery.mjs` |
| GitHub Action | Written; simulated locally with a fake runner environment, including an argument-injection attempt. First real run on GitHub started with the initial push. | `gh run list --repo x1991labs/parity` |
| Example API | Two behaviours, nine switchable differences, OpenAPI spec, five workflows, CI workflow to copy. | `examples/shop-api/README.md` |
| Diff viewer and demo | `/demo` on seven real engine reports; light and dark; phone width; 5,000 scenarios keep ~50 rows in the DOM. | `npm run dev`, open `/demo`; `npx vitest run tests/ui` in `apps/web` |
| Design primitives | `packages/ui`: tokens, button, inputs, dialog, command palette, hotkeys, theme, toast. | used by every screen |
| Email package | `parity/run-failed` template, Resend + local providers, webhook verification. | `npm test -w @x1991/email` (88 tests) |
| Repository | `x1991labs/parity`, private, `main`. | `git remote -v` |

## In progress (may be owned by a running agent — check before touching)

| Area | Status |
|---|---|
| Hosted backend (`apps/web/src/server`, `src/app/api`, `supabase/migrations`, backend tests) | Being reworked onto Clerk organisations, Postgres, blob-store artifacts, adapters for billing/analytics/email, outbox, cron, OpenNext config. Routes, adapters, migrations and tests exist on disk; not yet confirmed passing. |
| Landing page, pricing, docs site (`apps/web/src/app/(site)`, `docs/*.md`) | Being written. Several doc pages exist; site routes are partial. |

## Written but not yet exercised end to end

- Workspace screens under `/app` (projects, runs, run view with review, project settings,
  workspace settings). They typecheck against `lib/api-types.ts`; they have not been run against
  the finished backend.
- `.github/workflows/ci.yml` references `tests/self/run.mjs` (Parity against two instances of its
  own backend), which does not exist yet. That job fails until it is written.

## Not started

- Cloudflare specifics requested by the owner: Hyperdrive for the database connection, a Queue
  for asynchronous email delivery, per-plan quotas and spending safeguards, a locally reproducible
  Workers preview, and a written vinext evaluation (decision: stay on OpenNext).
- Applying the migrations to the Supabase project (it is empty) and obtaining a `DATABASE_URL`.
- R2 bucket, Queue and Worker: nothing is provisioned.
- A real test email through Resend from the application flow.
- Stripe test-mode and PostHog connections (adapters only; no credentials yet).
- Publishing CLI binaries. The release workflow builds, signs and install-tests five targets
  and has been rehearsed by hand; no tag has been pushed and nothing is published.
- Watch workflow.
- Licence file; the licence for `apps/web` is undecided.

## Decisions waiting on the owner

- Supabase connection string (or Hyperdrive setup) for the hosted app.
- Approval before anything is deployed to Cloudflare or made public.

## Known limitations to keep visible

- Rate limiting is in-memory, so per isolate on Workers.
- Generated scenarios are a bounded sample; stateless requests cannot reach state-dependent
  behaviour. Workflows cover that.
- Dark-mode email rendering in Gmail and Outlook is designed from known behaviour, not observed.
- The Action installs a pinned, signature-verified release that does not exist publicly yet;
  this repository's CI builds from source and passes `parity-path`.
