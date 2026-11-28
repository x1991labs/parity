# Parity on Cloudflare Workers

How the web app runs on Workers, how to try that locally, and what a first deployment needs.
Only the pre-launch site is deployed (see below); the full app is not. Performance budgets are in `PERFORMANCE.md`.

## What runs where

| Piece | Binding | Purpose |
|---|---|---|
| Worker `parity-web` | — | The Next.js app built by OpenNext; entry `cloudflare/worker.ts` adds `queue` and `scheduled` handlers |
| Hyperdrive | `HYPERDRIVE` | Pooled connections to Supabase PostgreSQL |
| R2 | `PARITY_ARTIFACTS` | Encrypted scenario payloads (never in Postgres in production) |
| Queue | `PARITY_JOBS` (+ dead-letter queue) | Notification email; messages carry ids only |
| Cron, every 5 minutes | — | Sweeps due email the queue missed, retention, purges |
| Rate limiting | `INGEST_RATE_LIMITER`, `AUTH_RATE_LIMITER` | Per-token and per-client limits |

The Workers Paid plan is required: the bundle is over the free plan's 3 MB limit and ingesting a
large report needs more CPU time than the free plan allows.

## Pre-launch site (deployed)

`parity.x1991labs.com` serves the public pages only (landing, pricing, docs, demo) from the
Worker `parity-site`, wrangler environment `site`: no database, storage, queue, cron or secrets.
The Worker entry redirects `/app`, `/sign-in` and `/sign-up` to `/` and answers `/api/*` with
503; the pages show a pre-release notice and hide sign-in and repository links.

```bash
NEXT_PUBLIC_PARITY_SITE_ONLY=1 NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY= npm run cf:build -w @x1991/parity-web
cd apps/web && npx wrangler deploy --env site
```

At launch, build without `NEXT_PUBLIC_PARITY_SITE_ONLY`, deploy the `production` environment
and move the custom domain to it; then delete `parity-site`.

Verified on this deployment (2026-11-28): the edge compresses responses with Brotli even though
OpenNext marks them `Content-Encoding: identity`; prerendered pages are served from static
assets without starting the Next.js server (warm time to first byte about 0.3 s, occasional cold
starts about 1 s); Lighthouse on the live landing page 100, 100 and 93 across three runs,
pricing 100.

## Local preview

A production build in real workerd, with no Cloudflare account:

```bash
npm run cf:db -w @x1991/parity-web        # Docker Postgres on 54329, migrations applied
npm run cf:preview -w @x1991/parity-web   # http://localhost:8799, development sign-in
npm run cf:smoke -w @x1991/parity-web     # end-to-end checks against the preview
```

## Always build with `cf:build`

OpenNext compiles every `.env*` file it finds, including `.env.local`, into the Worker bundle.
`npm run cf:build` empties that file and scans the output for credentials; `npm run cf:deploy`
and the deploy workflow both go through it. **Never run `opennextjs-cloudflare build` followed
by `wrangler deploy` by hand.** Note that `NEXT_PUBLIC_*` values are inlined at build time by
design: build a staging or production bundle with that environment's publishable Clerk key in
the shell, not with a developer's `.env.local` present.

## First deployment checklist

For each environment (`staging`, then `production`). Nothing here has been done yet.

1. **Database.** Apply every file in `supabase/migrations/` to the target database
   (`npm run db:migrate` with `DATABASE_URL` set). Without the latest migration every upload
   fails.
2. **Create the resources**, in this order (the Worker will not deploy without them):
   ```bash
   wrangler r2 bucket create parity-artifacts-<env>
   wrangler queues create parity-jobs-<env>-dlq
   wrangler queues create parity-jobs-<env>
   wrangler hyperdrive create parity-db-<env> --caching-disabled --connection-string "postgresql://…"
   ```
   Hyperdrive caching must be off: quota checks read their own writes.
3. **`wrangler.jsonc`.** Add or complete the environment block: the Hyperdrive id printed in
   step 2 (every id in the file today is a placeholder), the bucket and queue names, its own
   rate-limit `namespace_id`s (environments in one account must not share them), and
   `PARITY_APP_URL` set to the public origin. There is no `staging` block yet.
4. **Secrets** (`wrangler secret put NAME --env <env>`), same names as `.env.example`:
   `CLERK_SECRET_KEY`, `CLERK_WEBHOOK_SIGNING_SECRET`, `PARITY_DATA_KEY` (new, 32 random bytes,
   base64; losing it loses every stored payload), `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`,
   and when billing is on `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. `CRON_SECRET` only
   if an external scheduler should be able to trigger the sweep.
5. **Deploy:** `npm run cf:deploy -w @x1991/parity-web -- --env <env>`, then add the custom
   domain.
6. **Verify on the deployed Worker:**
   - `npm run cf:smoke` pointed at it, where applicable, and a real CLI `--upload`.
   - API responses are compressed too (`curl -sI -H 'Accept-Encoding: br' …/api/…`); pages are,
     as verified on the pre-launch site.
   - The queue consumer and the cron trigger appear in the dashboard and an email is delivered.
   - Webhook endpoints in Clerk, Resend and Stripe point at this origin.

## Known limits and open points

- **Email caps.** The deployment-wide daily email cap defaults to 90 (the Resend free tier is
  100 a day) while one Team organisation may send 200. A single busy organisation can hold back
  everyone's notifications until the next day. Raise the Resend plan and the cap together, or
  lower the per-organisation allowance, before real traffic.
- The dead-letter queue has no consumer or alert. Messages carry ids only and the cron sweep
  delivers anything the queue dropped, so nothing is lost, but nobody is told.
- `PARITY_INGEST_RATE_PER_MIN` has no effect on Workers: the limit is the `simple.limit` of the
  rate-limit binding in `wrangler.jsonc`.
- Artifacts are written to R2 before the database transaction; an isolate killed in between
  leaves objects that no run refers to. They are not counted against quotas and are not yet
  swept.
- Not yet verified on real Cloudflare infrastructure: everything in step 6.
