# Map

## Top level

| Path | Contents |
|---|---|
| `crates/parity-engine/src/` | The engine (library). See below. |
| `crates/parity-cli/src/` | `main.rs` (commands, flags, exit codes), `ui.rs` (terminal output), `init.rs`. |
| `crates/parity-executor/` | Managed-execution executor (library + `parity-executor` binary): egress guard, signed jobs, one process per run, outbound polling. Local only, not deployed. Design and evidence: `infra/executor/ARCHITECTURE.md`. |
| `action/` | `action.yml` (composite), `install.sh` (verified download or `parity-path`), `run.sh`. |
| `examples/shop-api/` | `server.mjs` (two behaviours, `CHANGES` lists the seeded differences), `parity.yaml`, `openapi.yaml`, `tests/parity/*.yaml`, `tests/requests.yaml`. |
| `tests/e2e/parity.test.mjs` | End-to-end tests driving the real binary. |
| `apps/web/` | The Next.js 16 app: site, docs, demo, workspace, API. |
| `sites/labs/` | x1991labs.com corporate site: Astro, static, Cloudflare Workers assets. Standalone package. |
| `packages/ui/` | Design tokens (`tokens.css`) and primitives. |
| `packages/report/` | TypeScript mirror of `parity.report/v1` (the Rust side is the source of truth). |
| `packages/email/` | React Email templates, Resend/local provider, webhook verification. |
| `supabase/migrations/` | SQL migrations, self-recording, for schemas `x1991` and `parity`. |
| `docs/` | Documentation source (Markdown with front matter), rendered at `/docs`. |
| `scripts/make-fixtures.mjs` | Regenerates the demo reports from the real engine. |
| `.github/workflows/` | `ci.yml`, `release.yml` (binaries on tag), `deploy.yml` (manual, gated). |

## Engine modules (`crates/parity-engine/src/`)

| Module | Responsibility |
|---|---|
| `config.rs` | `parity.yaml`: every key, defaults, `${ENV}` interpolation, secret tracking, mutation-guard locality. |
| `scenario.rs` | Scenario/step model; YAML formats for workflows and request files. |
| `sources/openapi.rs` | OpenAPI 3.x → scenarios: valid request plus one-aspect variations, bounded and seeded. |
| `sources/postman.rs` | Postman v2.x import. |
| `sources/mod.rs` | Loads all sources, rejects duplicate ids and undefined variables. |
| `template.rs` | `{{variable}}` rendering and built-ins (`$run`, `$seed`, `$now`, `$uuid`, `$unique`, `$env.X`). |
| `jsonpath.rs` | The supported JSONPath subset (match + select). |
| `diff.rs` | Semantic comparison, array alignment, tolerances, identifier correlation, message wording. |
| `runner.rs` | Execution, concurrency, cancellation, outcome classification, nondeterminism check, fingerprints. |
| `transport.rs` | `Transport` trait and the HTTP implementation (no redirects, bounded bodies, connect-only retries). |
| `redact.rs` | Header, field, path and literal-secret redaction. |
| `report.rs` | Report structs, policy evaluation, exit codes. |
| `render.rs` + `report.html` | Markdown, JUnit and self-contained HTML renderers. |
| `upload.rs` | Optional upload of a finished report to the hosted workspace. |
| `rng.rs` | Pinned SplitMix64. Do not change its output. |

Exit codes: 0 pass · 1 behavioural changes · 2 environment errors · 3 configuration/usage ·
4 inconclusive or nothing compared · 130 cancelled.

## Web app (`apps/web/src/`)

| Path | Contents |
|---|---|
| `app/(site)/` | Landing page, pricing, docs (public, statically rendered). |
| `app/demo/` | Public demo on fixture reports; `demo/data/[name]/route.ts` serves them statically. |
| `app/app/` | The workspace (auth required): projects, runs, run view, project settings, workspace settings. `workspace-shell.tsx` handles signed-out / no-organisation states. |
| `app/api/` | Thin route handlers. Contract types in `lib/api-types.ts`, typed client in `lib/api-client.ts`. |
| `app/sign-in`, `app/sign-up` | Clerk pages. |
| `proxy.ts` | Clerk middleware (Next 16 name for middleware). |
| `components/workspace/` | The diff viewer: `run-view.tsx`, `scenario-list.tsx` (virtualised), `scenario-detail.tsx`, `json-diff.ts` (alignment logic, unit-tested), `json-diff-view.tsx`, `runs-table.tsx`, `audit-table.tsx`, `model.ts` (view-model + `RunSource` interface). |
| `components/shell/app-shell.tsx` | Sidebar, breadcrumbs, command palette, shortcuts. |
| `lib/demo/data.ts` | `RunSource` over fixtures. `lib/workspace/api-source.ts` is the same interface over the API. |
| `server/` | Domain code, framework-independent: access (tenancy), ingest, artifacts, runs, reviews, audit, entitlements, billing, outbox, retention, platform (org/user mirror), migrate. |
| `server/adapters/` | identity, database, blob, billing, analytics, email, ratelimit — each with a local substitute. |
| `fixtures/reports/` | Seven real engine reports used by the demo and the seed. |
| `tests/` | vitest; `tests/ui/` is UI logic, the rest is backend. |

The screens depend on the `RunSource` interface, not on the API, which is why the demo and the
workspace share every component.

## Data flow

```
parity compare ──► report.json (redacted) ──► POST /api/v1/ingest (project token)
                                               ├─ rows in parity.runs / parity.scenarios
                                               ├─ encrypted chunks in the blob store (R2 or Postgres)
                                               └─ failed run → x1991.email_outbox → Resend
workspace UI ──► /api/orgs/:org/... (Clerk session, active organisation) ──► same tables
```
