# Rules

These come from the owner's brief and later instructions. They are requirements, not preferences.

## Correctness of the product

- **No model decides an outcome.** Results are a pure function of configuration, scenarios and
  observed responses. Same seed, same scenarios, forever (`rng.rs` is pinned by a test — do not
  change the stream).
- **Keep the three outcomes distinct**: behavioural change, infrastructure failure, inconclusive.
  A run that compared nothing is never a pass.
- **Baseline and candidate keep separate variable contexts.** A value extracted from one side must
  never be used to build a request for the other.
- **Never assume matching responses prove matching state.** Workflows read state back.
- **Review decisions are scoped** to scenario + difference + baseline revision + candidate
  revision + configuration fingerprint. An approval must never silently apply to anything else;
  earlier decisions appear only as hints.
- **Mutating requests need authorisation**: local addresses by default, otherwise
  `allow_mutations: true` or `--allow-mutations`. Do not weaken the guard.
- **Redact before anything leaves the engine**, and again on ingestion. No secrets in logs,
  reports, terminal output or error messages.

## Claims and copy

- No fictional testimonials, customers, logos, usage numbers or performance claims.
- Never claim complete API coverage or behavioural equivalence. Parity compares the scenarios it
  is given.
- Demonstration data is always labelled as such.
- Say what is not built: no published binaries, the Action is not on the Marketplace, billing is
  test-mode only, Team pricing ($19.99/seat/month) is *proposed*, Watch is planned.
- Pricing: Free (local CLI, always) · Pro $9.99/month · Team $19.99/seat/month (proposed).

## Design

Monochrome, minimal, engineering-focused; near-black dark mode and warm off-white light mode;
thin borders; compact density; Geist Sans and Geist Mono; green, red and amber only where they
carry meaning. Keyboard first, with a command palette. Virtualise long lists.
Avoid: purple, gradients, glassmorphism, illustrations, emoji, oversized rounded cards, card
grids for their own sake, gratuitous icons or animation, marketing buzzwords.
Use the primitives in `packages/ui` and the tokens in `packages/ui/src/tokens.css`; do not invent
parallel styles. Treat every string from a report as untrusted: render as text, never as HTML,
and only link to URLs you have validated.

## Architecture

- Preserve the Next.js 16 app. No microservices or Kubernetes. One exception to "no dedicated
  servers", decided by the owner on 28 November 2026: the managed-execution executor
  (`crates/parity-executor`), a single hardened Rust server outside Cloudflare, with Cloudflare
  remaining the control plane. It is implemented locally and **not provisioned**; provisioning
  needs the owner's approval of the specific configuration (`infra/executor/`).
- Must run on Cloudflare Workers: no native modules, no request-time filesystem access, no
  module-global connection pools shared across requests, keep request work light.
- Every external dependency goes behind an adapter in `apps/web/src/server/adapters/` with a
  local substitute that needs no credentials and is what tests use.
- Credentials only from environment variables. Keep `apps/web/.env.example` complete. Services
  must be replaceable or movable to another account by configuration alone.
- Shared across products: identity, organisations, billing infrastructure (`x1991` schema).
  Product data, permissions and entitlements stay isolated (`parity` schema). Never `public`.
- Tenancy is enforced in code on every query path; cross-tenant access is a 404.
- The engine runs on customer machines and CI runners, and the web application never calls
  customer APIs. Managed execution, when it is released, changes that in one place only: the
  executor calls destinations a workspace has proved it controls, under every gate in
  `MANAGED_EXECUTION.md` §12. Until those gates pass, nothing hosted calls a customer API.

## Safety with real accounts

- Development environments only. No paid operations, purchases, live charges, public
  deployments, package publishing or Marketplace publishing without explicit authorisation.
- Ask before changing DNS or activating a paid service.
- Stripe: test keys only; the code refuses live keys unless `PARITY_ALLOW_LIVE_BILLING=1`.
- Never read, print or commit `apps/web/.env.local`. Append to it with a script if you must add a
  value; never echo its contents.
- Do not use proprietary ExiHub code, credentials, data or intellectual property.
- Commit, push or open pull requests only when the owner asks.
- No agent attribution on commits or pull requests (no `Co-Authored-By`, no "generated with").

## Working with others in the tree

- Do not edit outside the paths your task assigns.
- Do not kill processes or stop servers you did not start.
- Do not report passing tests you did not run.
