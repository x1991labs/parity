# x1991labs.com

The x1991 Labs corporate website. One static page, built with Astro and TypeScript, served as
static assets from Cloudflare Workers. It ships no client JavaScript, and has no backend,
database or authentication. Proprietary; see the repository `LICENSE`.

This is a standalone package, deliberately outside the repository's npm workspaces, so it
shares nothing with the product applications.

## Commands

Run from `sites/labs`. Node.js 22.13 or newer.

| Command | What it does |
|---|---|
| `npm install` | Install dependencies. |
| `npm run dev` | Astro dev server with reload, http://localhost:4321. |
| `npm run build` | Type-check (`astro check`) and build the production site into `dist/`. |
| `npm run preview` | Build, then serve `dist/` in the local Workers runtime (http://localhost:8787), with the real headers and 404 handling. |
| `npm run assets` | Re-render `public/og.png` and the icons. Needs `CHROME_PATH`. Only after a brand change. |
| `npm run deploy` | Build and publish to Cloudflare. **Public.** Needs authorization. |

## Changing content

Everything the site states as fact lives in [`src/config/site.ts`](./src/config/site.ts).

- **Launch a product:** set its `status` to `'available'`. Its name becomes a link to its
  domain with a diagonal arrow. Until then it shows "In development" and links nowhere. Only
  do this once the product's site actually answers at that domain.
- **Legal name:** set `company.legalName` once incorporation is confirmed. It then appears in
  the copyright line and the structured data. It is `null` today, so the site makes no claim.
- **Privacy and Terms:** add the pages under `src/pages/`, then set `policies.privacy` and
  `policies.terms` to their paths. The footer links and sitemap entries appear automatically.

Colours, type and spacing are in `src/styles/tokens.css` (the `--x-*` token names shared with
`packages/ui`) and `src/styles/global.css`.

## Deployment

`wrangler.jsonc` describes an assets-only Worker named `x1991labs-site` on the custom domains
`x1991labs.com` and `www.x1991labs.com`. Custom domains make Cloudflare create the DNS records
and certificates itself; the zone must be in the same account. Static asset requests are free
on every Workers plan.

**From a machine:** `npx wrangler login` once (or export `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`), then `npm run deploy`.

**From GitHub Actions:** `.github/workflows/labs-site.yml` builds on every change to this
directory. It deploys only from `main`, and only when the repository variable
`LABS_SITE_DEPLOY` is `true`, so merging does not publish by accident. To enable it:

1. Create a Cloudflare API token with *Workers Scripts: Edit* on the account and
   *Workers Routes: Edit* plus *DNS: Edit* on the `x1991labs.com` zone.
2. Add repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
3. Add repository variable `LABS_SITE_DEPLOY` = `true`.

**Zone settings** worth having on (dashboard → SSL/TLS → Edge Certificates): *Always Use
HTTPS*. Security headers, including the content security policy, are in `public/_headers`.

**Contact address.** The site links to `hello@x1991labs.com`. The zone needs mail routing
(for example Cloudflare Email Routing, which is free) before that address receives anything.
