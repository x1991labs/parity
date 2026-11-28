---
internal: true
title: Environments
description: Staging and production separation for the hosted workspace, and the check that enforces it.
section: Reference
order: 96
---

# Environments

Three environments. Two are deployed; **neither exists yet.**

| | development | staging | production |
|---|---|---|---|
| Purpose | A laptop, tests, the loopback Workers preview | Rehearse every migration and release; invited testers only | Customers |
| `PARITY_ENVIRONMENT` | `development` (or unset) | `staging` | `production` |
| Worker | — (`wrangler dev`) | `parity-web-staging` | `parity-web` |
| Public origin (`PARITY_APP_URL`) | `http://localhost:3000` | `https://staging.parity.x1991labs.com` *(proposed)* | `https://parity.x1991labs.com` |
| Identity | Development identities, or a Clerk development instance | A Clerk **development** instance of its own (`pk_test_` / `sk_test_`) | The Clerk **production** instance (`pk_live_` / `sk_live_`) |
| Database | Embedded PGlite, or a local PostgreSQL | Its own Supabase project, through its own Hyperdrive configuration | Its own Supabase project, through its own Hyperdrive configuration |
| Artifacts (R2) | `parity-artifacts-dev` (simulated locally) | `parity-artifacts-staging` | `parity-artifacts` |
| Queue / dead letters | `parity-jobs-dev` / `-dlq` | `parity-jobs-staging` / `-dlq` | `parity-jobs` / `-dlq` |
| Rate-limit namespaces | 1991001, 1991002 | 1991011, 1991012 | 1991001, 1991002 (see "Found on the way") |
| Email | Local outbox | Local outbox: staging never emails real people | Resend |
| Billing | Local substitute | `none`, or Stripe **test** keys; never live | `none` today; Stripe test keys; live only behind its gate |
| Encryption key (`PARITY_DATA_KEY`) | Development key | Its own key | Its own key. A staging key must never decrypt production data, so the two are generated separately and never copied |

The names of the staging resources and the staging hostname are proposals made here; the owner
has not approved them. The production names are the ones already in `wrangler.jsonc`.

## Where each value lives

- **`apps/web/wrangler.jsonc`**, `env.staging` and `env.production`: Worker name, plain vars
  (including `PARITY_ENVIRONMENT`), the Hyperdrive id, the bucket, the queues. Nothing secret.
- **Worker secrets** (`wrangler secret put NAME --env <environment>`), set once per environment
  and never shared: `PARITY_DATA_KEY`, `CLERK_SECRET_KEY`, `CLERK_WEBHOOK_SIGNING_SECRET`,
  `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
  `CRON_SECRET`, `POSTHOG_KEY`. `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` is compiled into the build:
  the staging and the production build are therefore two builds.
- **The registry**, `apps/web/src/server/ops/environment.ts` (`ENVIRONMENTS`): which names and
  identifiers belong to which environment. The Supabase project ref, the Hyperdrive id and the
  Clerk frontend API host are `null` until the resources exist. Filling them in is part of
  provisioning; they are identifiers, not credentials.

## The check

`npm run env:check -- <staging|production>` (`scripts/check-env.ts`, logic in
`src/server/ops/environment.ts`). It exits 1, and `cf:deploy:staging` / `cf:deploy:production`
stop, when the configuration for the named environment:

- declares a different environment, or none;
- has the other environment's database (Supabase project ref), bucket, queue, Hyperdrive
  configuration, public origin or Clerk instance;
- has a database, bucket or origin that is neither environment's (including a local one);
- shares a bucket, queue or Hyperdrive configuration with any other section of `wrangler.jsonc`;
- sets a development switch (`PARITY_AUTH=local`, `PARITY_LOCAL_PREVIEW`, `PARITY_DB_SSL=disable`);
- staging: has a Stripe key that is not a test key, or `PARITY_ALLOW_LIVE_BILLING`;
- production: has a live Stripe key without `PARITY_ALLOW_LIVE_BILLING=1`;
- **cannot be checked**, because the registry does not yet record that environment's
  identifiers. An environment that cannot be shown to be separate is refused, not assumed.

A development configuration that holds a deployed environment's database or bucket is refused too.

The same function runs inside the deployed Worker: `GET /api/health/ready` reports
`environment: failed` (HTTP 503) for a mis-pointed configuration, without saying how
([Monitoring](./monitoring.md)). `scripts/migrate-env.ts` uses it to refuse a `DATABASE_URL` that
is not the named environment's database ([Migrations](./migrations.md)).

Messages name the variable and what is wrong with it. They never contain a credential, a
connection string or a hostname from one (pinned by `tests/operations.test.ts`).

Today both checks answer:

```
env:check staging: REFUSED (1 problem)
  not created  wrangler.jsonc env.staging.hyperdrive: The Hyperdrive id is still the placeholder: the staging database connection has not been provisioned.
The staging environment has not been provisioned yet. Nothing is mis-pointed; there is nothing to deploy to.
```

## The four release gates

Independent switches, one variable each, in `src/server/gates.ts`. Only the exact value `1`
opens a gate; any other value that is set closes it.

| Gate | Variable | Unset, in a deployed build | Unset, in development | What "shut" does |
|---|---|---|---|---|
| Public registration | `PARITY_PUBLIC_REGISTRATION` | shut | open | `/sign-up` redirects to `/sign-in`; a person the workspace has never seen gets 403 `registration_closed` and nothing is stored about them, unless `PARITY_REGISTRATION_ALLOWLIST` names their address or domain; the Clerk webhook creates nobody. People who registered earlier keep their access |
| Uploads | `PARITY_UPLOADS` | shut | open | `POST /api/v1/ingest` answers 503 `ingest_disabled`. `PARITY_INGEST_DISABLED=1` is the kill switch and wins |
| Managed execution | `PARITY_MANAGED_EXECUTION` | shut | shut | The usage ledger refuses every reservation (`managed_execution_disabled`). Managed execution itself does not exist |
| Live billing | `PARITY_ALLOW_LIVE_BILLING` | shut | shut | Live Stripe keys and live-mode webhook events are refused |

`tests/gates.test.ts` proves the independence: every one of the 16 combinations of the four
variables yields exactly that combination of gates, opening one in production opens nothing
else, closing one with the rest open closes nothing else, and each gate is checked through the
thing it guards (the ingest route, a reservation, the Stripe key guard, a Clerk session).

Two things to know:

- **Registration and uploads default to open in development.** A development machine is not a
  public deployment, and the documented local flow uploads reports. In a deployed build both are
  shut until opened. This is a deliberate reading of "default to the safe value"; if the owner
  wants them shut everywhere, it is a two-line change in `gates.ts` plus the test helpers.
- **The registration gate is the server's half.** Clerk decides who can create a Clerk account.
  Set the Clerk instance to restricted or allowlist sign-up as well; that setting can only be
  verified in the Clerk dashboard.

## Found on the way

- Production and development use the same rate-limit namespace ids (1991001, 1991002). In one
  Cloudflare account that is one shared set of counters. Staging was given its own; production
  should get its own before the first deploy. Not changed here: it is the owner's deploy checklist.
- `GET /api/health` returns `auth_mode`. That is the same value `/api/auth/me` gives every
  visitor, so it is not a new disclosure, but a liveness probe has no reason to carry it. Left
  as is because the Workers smoke test reads it.
- The `site` environment (the public pages on `parity.x1991labs.com`) is outside this check: it
  has no backend to mis-point.

## Verified locally / only on the providers

| Claim | Status |
|---|---|
| The check refuses each cross-pointing listed above, in both directions | Run locally: `tests/operations.test.ts` (environment separation, 20 tests; wrangler.jsonc, 3 tests) |
| The repository's `wrangler.jsonc` keeps staging, production and development apart | Run locally against the real file |
| The check never prints a credential | Run locally |
| The four gates are independent and default shut in a deployed build | Run locally: `tests/gates.test.ts` (24 tests) |
| A deployed Worker actually receives the vars and secrets of its own environment | Providers only |
| Clerk development and production instances are distinct and sign-up is restricted | Providers only (Clerk dashboard) |
| The staging hostname, Worker and resources exist | Not provisioned |
| `/sign-up` redirects while registration is closed, on Workers | Logic tested (`signUpRedirect`); the proxy itself was not exercised in a browser or on Workers |
