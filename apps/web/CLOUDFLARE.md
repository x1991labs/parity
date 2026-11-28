# Parity on Cloudflare Workers

How the web app runs on Workers, how to try that locally, and what a first deployment needs.
Nothing is deployed yet. Performance budgets are in `PERFORMANCE.md`.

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
   - Responses are compressed: `curl -sI -H 'Accept-Encoding: br' https://…/pricing`. OpenNext
     marks responses `Content-Encoding: identity`; if the edge does not compress them, large
     run lists are ten times heavier than measured (see `PERFORMANCE.md`).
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
