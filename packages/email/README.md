# @x1991/email

Shared transactional email for x1991 Labs products. One Resend account and one sending domain
(`mail.x1991labs.com`) serve every product; each product has its own sender identity and templates.

This package provides:

- **Rendering** — React Email templates → `{ subject, html, text }`, light and dark mode.
- **Providers** — `resend` (REST via `fetch`, no SDK) and `local` (in-memory / on-disk, no network),
  selected by environment, with retryable vs permanent error classification and idempotency keys.
- **Webhook verification** — Resend (Svix) signatures, implemented with `node:crypto`.

It does **not** provide the delivery queue, retries, scheduling or tracking storage (the web backend
owns those), and it does **not** contain sign-in or organisation-invitation emails (Clerk sends those).

## Usage

```ts
import {
  renderEmail, senderFor, createEmailProvider, listUnsubscribeHeaders,
  RetryableEmailError, PermanentEmailError,
} from '@x1991/email';

const provider = createEmailProvider();            // once per process; reads process.env

const { subject, html, text } = await renderEmail('parity/run-failed', {
  projectName: 'shop-api',
  orgName: 'Northwind',
  runUrl: 'https://parity.example/northwind/shop-api/runs/run_123',
  repository: 'northwind/shop-api',
  pullRequest: 482,
  baselineRevision: '9f2c1e7ab04d5c6e8f1a2b3c4d5e6f708192a3b4',
  candidateRevision: 'c41d0a93e5b7f6a8d9c0b1a2f3e4d5c6b7a89012',
  summary: { total: 142, unchanged: 136, changed: 3, errors: 2, inconclusive: 1 },
  topChanges: [{ scenario: 'GET /orders/{id}', message: 'Status changed from 200 to 404' }],
  unsubscribeUrl,
});

try {
  const { id } = await provider.send({
    from: senderFor('parity'),
    to: 'dev@example.com',
    subject, html, text,
    idempotencyKey: `run-failed/${runId}/${recipientId}`,   // stable across retries
    tags: { product: 'parity', template: 'run-failed' },
    headers: listUnsubscribeHeaders(unsubscribeUrl),
  });
  // store `id`: webhook events refer to it as data.email_id
} catch (error) {
  if (error instanceof RetryableEmailError) { /* retry later, same key; honour error.retryAfterSeconds */ }
  else if (error instanceof PermanentEmailError) { /* mark failed, do not retry; error.status if from Resend */ }
  else throw error;
}
```

Consumers import TypeScript source (like the sibling packages). A Next.js app must list the package in
`transpilePackages` (`'@x1991/email'`). Templates are `.tsx`, so plain `node --experimental-strip-types`
cannot import the package; use a bundler, `tsx`, or vitest.

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `EMAIL_PROVIDER` | `createEmailProvider` | `resend` or `local`. Unset: `resend` if `RESEND_API_KEY` is set, otherwise `local`. **Set `resend` explicitly in production** so a missing key throws at start-up instead of silently using the local outbox. |
| `RESEND_API_KEY` | resend provider | Domain-scoped, sending-only API key. Read from the environment only; never logged, and redacted from every error message. |
| `RESEND_API_BASE_URL` | resend provider | Overrides `https://api.resend.com` (tests, proxies). |
| `RESEND_WEBHOOK_SECRET` | caller → `verifyResendWebhook` | The `whsec_…` signing secret of the webhook endpoint. The package does not read it; pass it in. |
| `PARITY_EMAIL_FROM` | `senderFor('parity')` | Overrides `Parity <notifications@mail.x1991labs.com>`. |
| `EMAIL_ALLOWED_FROM_DOMAINS` | both providers | Comma-separated exact domains (`mail.x1991labs.com`). If set, any other `from` domain is a `PermanentEmailError`. Subdomains and parent domains are not implied. |
| `EMAIL_LOCAL_DIR` | local provider | If set, each message is also written as `<id>.html` and `<id>.json` (everything except the HTML) in this directory. |

Both `createEmailProvider(env?, deps?)` and `senderFor(product, env?)` accept an explicit env object
(Cloudflare Workers bindings, tests); they default to `process.env`.

## Delivery contract: idempotency, retries, errors

`provider.send(message)` resolves to `{ id }` or throws one of two classes:

| Outcome | Class | Queue action |
| --- | --- | --- |
| Network failure, timeout (10 s, `AbortController`) | `RetryableEmailError` | Retry with backoff, **same `idempotencyKey`** |
| HTTP 5xx, 408 | `RetryableEmailError` | Retry |
| HTTP 429 | `RetryableEmailError`, `retryAfterSeconds` from `Retry-After` when present | Wait at least that long |
| HTTP 409 `concurrent_idempotent_requests` (or any other 409) | `RetryableEmailError` | Retry: the duplicate in flight will settle |
| HTTP 409 `invalid_idempotent_request` (key reused with a different payload) | `PermanentEmailError` | Do not retry |
| 2xx without an id in the body | `RetryableEmailError` | Retry: the key returns the original result |
| Other 4xx (400, 401, 403, 404, 422…) | `PermanentEmailError` with `status` and Resend's message | Do not retry; alert on 401/403 |
| Invalid message (see below) | `PermanentEmailError`, no request made | Do not retry |
| Invalid template props (`renderEmail`) | `PermanentEmailError` | Do not retry |

- **Idempotency.** `idempotencyKey` is required (1–256 characters) and is sent as Resend's
  `Idempotency-Key` header. Derive it from the logical notification (`<template>/<entity>/<recipient>`),
  never from the attempt, and never regenerate it on retry: a retry after a timeout that actually
  succeeded then returns the original email instead of sending a second one. Resend remembers keys for
  24 hours, so the queue must stop retrying a message well inside that window. Re-rendering between
  attempts must produce identical content, or Resend answers 409 `invalid_idempotent_request` —
  render once and persist the result with the queued job.
- **Validation before sending** (identical in both providers): `to` must be one plain address (no display
  name, no lists); `from` must be `address` or `Name <address>`; CR, LF and other control characters in
  `from`, `to`, `subject`, header names/values or the key are rejected; header names are limited to
  `[A-Za-z0-9-]`; routing/structure headers (`Bcc`, `Cc`, `To`, `From`, `Reply-To`, `Subject`,
  `Content-Type`, …) cannot be set through `headers`.
- **Tags** are sent as `[{ name, value }]`. Characters outside `[A-Za-z0-9_-]` become `_`, values are cut
  at 256 characters, empty names/values are dropped.
- **Tracking.** Store the returned `id`. Webhook events carry it as `data.email_id`.

### Local provider

`EMAIL_PROVIDER=local` (or no API key) never touches the network. Messages go to an in-process outbox:

```ts
import { localOutbox, clearLocalOutbox } from '@x1991/email';
localOutbox();        // readonly { id, sentAt, message }[]
clearLocalOutbox();   // also forgets idempotency keys
```

It applies the same validation and honours idempotency (same key → same id, stored once; the first
payload wins). The outbox is per process and unbounded — it is a development and test tool.

## Webhooks

```ts
import { verifyResendWebhook, WebhookVerificationError } from '@x1991/email';

export async function POST(request: Request) {
  const rawBody = await request.text();                  // exact bytes — do not JSON.parse first
  try {
    const event = verifyResendWebhook(rawBody, request.headers, process.env.RESEND_WEBHOOK_SECRET!);
    // event.id            svix delivery id — same on redelivery, use it to deduplicate
    // event.type          'email.sent' | 'email.delivered' | 'email.bounced' | 'email.complained' | …
    // event.data.email_id the id returned by provider.send()
  } catch (error) {
    if (error instanceof WebhookVerificationError && error.reason === 'unsupported_event') {
      return new Response(null, { status: 204 });        // authentic, but not an email event
    }
    return new Response('invalid signature', { status: 400 });
  }
  return new Response(null, { status: 204 });
}
```

Verification is HMAC-SHA256 over `${svix-id}.${svix-timestamp}.${rawBody}` with the base64 secret after
`whsec_`, compared in constant time against every `v1,<signature>` entry in `svix-signature` (several
appear during secret rotation), with a five-minute timestamp tolerance in both directions. Replays inside
that window are possible by design: deduplicate on `event.id`. `WebhookVerificationError.reason` is one of
`invalid_secret`, `missing_headers`, `stale_timestamp`, `invalid_signature`, `invalid_payload`,
`unsupported_event`. Subscribe the endpoint to `email.*` events only.

## Templates

| Id | Sent when | Props |
| --- | --- | --- |
| `parity/run-failed` | A Parity run found behaviour changes, or could not verify the run (errors / inconclusive) | `RunFailedProps` |

`parity/run-failed` notes for the caller:

- Subject follows the summary: `Behaviour changed in shop-api — 3 of 142 scenarios`; with no changes,
  `shop-api — 2 scenarios could not be executed`; then `shop-api — 1 scenario was inconclusive`.
- At most five `topChanges` are shown. "+N more in the run" is `summary.changed` (or, when nothing
  changed, `errors + inconclusive`) minus the number shown — or the length of `topChanges` if that is
  larger. Pass the list already ordered by importance.
- Revisions that look like SHAs (8–64 hex characters) are shortened to 7; anything else is shown as is.
- **Unsubscribe.** `unsubscribeUrl` is linked in the footer. Also send it as headers, which is what
  Gmail and Yahoo require for their native unsubscribe button:
  `headers: listUnsubscribeHeaders(unsubscribeUrl)` →
  `List-Unsubscribe: <url>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058). The URL must
  be https, must unsubscribe on a `POST` with no login and no confirmation page, and should carry a signed
  token rather than a guessable id. Do not send these emails with Resend's marketing/broadcast features.

### Untrusted input

Scenario names and messages come from customers' APIs; project and organisation names from users.
Templates therefore:

- render every dynamic value as React text (HTML-escaped), never as markup, never as an `href`;
- strip control characters, line breaks and bidi override marks, collapse whitespace, and cap length
  (200 characters for scenario/message, 80 for project/organisation names, 140 for repository);
- insert zero-width spaces after `.`, `@`, `:` and `/` in the HTML part so mail clients do not auto-link
  `evil.example/login` (the plain-text part is left untouched — plain-text clients may still auto-link);
- accept only absolute `http:`/`https:` URLs without credentials for `runUrl` and `unsubscribeUrl`
  — anything else (`javascript:`, `data:`, relative paths) makes `renderEmail` throw `PermanentEmailError`;
- reject non-integer or negative summary counts the same way.

## Design and dark mode

Tokens live in `src/theme.ts` and mirror the product UI: warm off-white `#FBFAF7` / near-black `#0A0A0B`
backgrounds, one bordered surface card, 1 px borders, 6–8 px radii, system font stack, mono for revisions
and scenario names, one solid primary button, colour only where it carries meaning (red = changed,
amber = errors; zeros are dimmed). No images, shadows, gradients or web fonts.

How dark mode is delivered, and what each class of client does with it:

| Client behaviour | Examples | Result |
| --- | --- | --- |
| Honours `prefers-color-scheme` | Apple Mail (macOS/iOS), Outlook for Mac, Samsung Mail, Thunderbird, Hey, Fastmail | Designed dark palette via `em-*` class hooks (`!important`) |
| Rewrites colours, exposes `[data-ogsc]` / `[data-ogsb]` | Outlook.com, Outlook iOS/Android | Same palette through a second rule set (best effort; these clients may still adjust colours) |
| Ignores `<style>` dark rules, no dark rendering | Gmail web, Outlook for Windows (light) | Complete light email — the light theme is fully inline |
| Force-inverts | Gmail iOS (full), Gmail Android and Outlook for Windows dark (partial) | Client-derived dark colours from the light theme. The palette avoids pure black, and white is only ever the card surface under `#1A1917` text, so inversion yields soft-white on dark grey; semantic colours are mid-luminance and stay legible. Exact shades are the client's choice and cannot be controlled. |

Known limitations:

- Outlook for Windows (Word engine) ignores `border-radius` and `max-width` media queries: square corners,
  otherwise intact.
- The stats row is four across from 360 px and wraps to 2×2 below that through a media query. A client
  that drops media queries on a 320 px screen shows four tight columns instead (they fit; labels are
  11 px).
- The dark, Outlook and base rules are three separate `<style>` blocks so that a client discarding one
  (for example on an attribute selector) keeps the others.
- Rendering has been checked in headless Chromium (light, dark, 320 px) only. It has **not** been run
  through real-client testing (Litmus / Email on Acid) or sent to real inboxes yet.

## Previews

```sh
npm run build:previews -w @x1991/email   # every template × fixture → packages/email/previews/*.html (+ .txt)
```

Open the HTML files and switch the OS appearance to see dark mode. `previews/` is gitignored.

`npm run preview -w @x1991/email` starts the React Email dev server on `src/preview/` (port 3030). It is
optional and **not verified here**: `react-email@6` asks to install `@react-email/ui` into the package on
first run, and that dependency is deliberately not part of this package.

## Adding things

**A template** for an existing product:

1. Add its props to `TemplateProps` in `src/types.ts` under the key `<product>/<name>`.
2. Create `src/templates/<product>/<name>.tsx` exporting a `TemplateDefinition`: `build(props)` validates
   and sanitises (use `src/sanitize.ts`), then returns `{ subject, element, text }`; `fixtures` needs at
   least `default`. Compose from `src/components` (`Layout`, `Heading`, `Text`, `Label`, `Button`, `Stat`,
   `StatRow`, `KeyValue`, `Divider`, `Spacer`, `Footer`) and write the text part by hand.
3. Register it in `src/registry.ts`. The registry type fails to compile until every id has a definition.
4. Optionally add `src/preview/<product>-<name>.tsx`; run `build:previews`; add tests.

**A product:**

1. Extend `Product` in `src/types.ts`.
2. Add its sender to `src/senders.ts` (`<PRODUCT>_EMAIL_FROM`, default `Name <local@mail.x1991labs.com>`).
3. Create `src/templates/<product>/` and add templates as above, passing the product's wordmark to `Layout`.

**A provider:** implement `EmailProvider` in `src/providers/`, call `validateMessage` first, throw only
`RetryableEmailError` / `PermanentEmailError`, and add a case to `createEmailProvider`. Callers do not
change; `EmailProvider['name']` gains a member.

Every new themed element needs both the inline light colour and its `em-*` class; never inline a dark colour.

## Development

```sh
npm test -w @x1991/email        # vitest; no network, no credentials
npm run typecheck -w @x1991/email
```
