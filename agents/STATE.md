# State

Last updated: 2026-11-28. Update this file whenever you finish, start or abandon work.
A line here is a claim; the "check" column is how to verify it. Do not trust it blindly.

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

- Managed cloud execution: design only, no code written. Not part of the first launch.
- (The Cloudflare Workers layer was reviewed on 2026-11-28; findings fixed or listed in
  `apps/web/CLOUDFLARE.md`, which is also the first-deployment checklist.)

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
| Engine + CLI | `init`, `compare`, `validate`, `report`, `upload`. Finds all seven seeded regressions and the intentional change in the example; nondeterministic endpoints come out inconclusive. | `cargo test` (64 tests), `node --test tests/e2e/` (27 tests) |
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
- Prebuilt CLI binaries (the release workflow exists; no tag has been pushed).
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
- The Action downloads release binaries that do not exist yet; this repository's CI builds from
  source and passes `parity-path`.
