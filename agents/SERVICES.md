# External services

No secret values belong in this file or anywhere in the repository. Secrets live in
`apps/web/.env.local` (gitignored; never read or print it) and in each provider's dashboard.
`apps/web/.env.example` lists every variable.

All accounts below are **development** resources. Nothing is deployed publicly and nothing is paid.

| Service | Role | State | How to reach it |
|---|---|---|---|
| **GitHub** | Source, CI | Private repository `x1991labs/parity`; CI runs on push and pull request. | `gh` CLI is authenticated on the owner's machine. |
| **Clerk** | Identity and organisations for every x1991 product | Application "x1991 Labs" (`app_3Mk1htPGSmX4pCzHvouLQxCyJSd`), development instance only. Organizations enabled. Dev keys are in `.env.local`. No production instance. | `npx -y clerk@latest …` (CLI is signed in). The Clerk MCP server may ask for re-authentication. |
| **Supabase** | PostgreSQL | Project exists and is **empty**: the migrations in `supabase/migrations/` have not been applied. The app has no `DATABASE_URL` yet, so it runs on in-process Postgres (PGlite). | Supabase MCP server (SQL, migrations, advisors). The app itself needs a connection string from the owner. |
| **Cloudflare** | Workers hosting, R2, Hyperdrive, Queues, DNS | Zone `x1991labs.com`: the corporate site Worker `x1991labs-site` on the apex and `www`, and five DNS records under `mail.x1991labs.com` (see Resend). Nothing provisioned for Parity itself: no Worker, bucket or queue. | `cf` CLI is signed in to the owner's personal account. `wrangler` is not. |
| **Resend** | Transactional email, shared by all products | Domain `mail.x1991labs.com` verified (moved from the temporary `mail.zharnikov.dev` on 2026-11-28; the old domain, key and DNS records are deleted). A sending-only key scoped to that domain is in `.env.local`. `EMAIL_PROVIDER=local` in development, so nothing is actually sent. | `npx -y resend-cli@latest …` (signed in). |
| **Stripe** | Billing | Not connected. The app uses the local billing adapter. Test-mode keys only, ever. | Stripe MCP server needs authorisation. |
| **PostHog** | Analytics | Not connected. The analytics adapter is `none`/`console` locally. | — |

## Identity and email boundaries

- Clerk sends every authentication email and every organisation invitation. Parity must not
  duplicate those flows.
- Parity sends run notifications only, from `Parity <notifications@…>` (`PARITY_EMAIL_FROM`),
  through an outbox with idempotency keys, retries and delivery tracking.
- A Parity workspace is a Clerk organisation. Parity roles (`admin`, `member`, `viewer`) default
  from the Clerk role and can be overridden per person in Parity only.

## Before you change anything here

- DNS changes and anything that could cost money need the owner's explicit approval first.
- Prefer a dry run where the tool offers one (`clerk … --dry-run`, `cf … --dry-run`).
- `x1991labs.com` is the active domain, on Cloudflare in the owner's personal account. Nothing
  uses `zharnikov.dev` any more; do not add records there.
