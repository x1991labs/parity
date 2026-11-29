# Commands

Everything is run from the repository root unless stated.

## Toolchains

- **Rust** is installed with rustup but is *not* on the default `PATH` on the owner's machine:
  `export PATH="$HOME/.cargo/bin:$PATH"` first.
- **Node** 22.13+ (the machine has 26). npm workspaces: `apps/*`, `packages/*`. Install with
  `npm install` at the root only.

- **`target` is a link.** The repository lives under `~/Documents`, which syncs to iCloud on the
  owner's machine, so build output is kept outside it: `target` in the main checkout is a symbolic
  link to `~/.cache/parity-build/x1991labs/target` (owner, 29 November 2026). `cargo`, the
  end-to-end tests and the evaluation rig use `target/...` as before. Do not replace the link
  with a directory. In a worktree or a scratch copy, build with
  `CARGO_TARGET_DIR="$HOME/.cache/parity-<name>-target"` and remove that directory when done.

## Engine and CLI

```bash
cargo build                         # target/debug/parity
cargo test                          # unit + runner integration tests
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
```

## Managed-execution executor

```bash
cargo test -p parity-executor                 # unit, egress guard, whole runs, outbound polling
```

Local only: every server is on loopback, IPv4 and IPv6 (`::1` must exist), and `lsof` and `ps`
are used by two tests. The polling tests take about ten seconds. To check that a build without
the test hooks ignores them (makes one DNS query for a name that does not exist):

```bash
cargo build -p parity-executor --target-dir target/prod-check
PARITY_EXECUTOR_PROD_BIN=$PWD/target/prod-check/debug/parity-executor \
  cargo test -p parity-executor --test executor -- --ignored a_production_build
```

Settings: `crates/parity-executor/.env.example`. Do not run `parity-executor serve` against
anything but a local stand-in; nothing is provisioned.

## End to end (real binary against the example API)

```bash
cargo build && node --test tests/e2e/        # or: npm run test:e2e
```

The tests start their own in-process servers on ephemeral ports. They need `target/debug/parity`
(override with `PARITY_BIN`).

## Example API by hand

```bash
node examples/shop-api/server.mjs --variant baseline  --port 8080 &
node examples/shop-api/server.mjs --variant candidate --port 8081 &
cd examples/shop-api && ../../target/debug/parity compare     # exits 1 by design
```

Stop only the servers you started (`kill <pid>`). Do not `pkill -f server.mjs`: another agent may
be running its own.

## Web app

```bash
npm run dev                                  # http://localhost:3000
npm test -w @x1991/parity-web                # backend + UI logic (vitest, in-process Postgres)
npm run typecheck -w @x1991/parity-web
npm run build -w @x1991/parity-web
npm run seed -w @x1991/parity-web            # demo workspace from apps/web/fixtures/reports
npm run db:migrate -w @x1991/parity-web      # apply supabase/migrations to DATABASE_URL
npm run cf:build -w @x1991/parity-web        # OpenNext build for Cloudflare Workers
```

- `/demo` works with no configuration at all (fixture reports, no account).
- `/app` needs an identity: Clerk keys in `apps/web/.env.local`, or `PARITY_AUTH=local` for
  development identities (then run the seed).
- If several agents need a dev server, pick your own port (`npx next dev --port 3xxx`) and stop it
  when you are done.

## Email package

```bash
npm test -w @x1991/email
npm run build:previews -w @x1991/email       # packages/email/previews/*.html (gitignored)
```

## Demo fixtures

```bash
cargo build && node scripts/make-fixtures.mjs   # regenerates apps/web/fixtures/reports
```

## Screenshots (for judging UI work)

A helper lives outside the repo at `/tmp/pw/shot.mjs` on the owner's machine (recreate it with
`playwright-core` if missing):

```bash
EXE=$(find ~/Library/Caches/ms-playwright/chromium_headless_shell-1255 -type f -perm +111 -name "*headless*" | head -1) \
  node /tmp/pw/shot.mjs <url> <out.png> <light|dark> <width> <height>
```

Wait on `load`, not `networkidle` — the dev server keeps connections open.

## Git and CI

```bash
gh run list --repo x1991labs/parity --limit 5
gh run view <id> --repo x1991labs/parity --log-failed
```

Commit or push only when the owner asks. Commits are attributed to the owner alone: do not add
`Co-Authored-By` trailers or "generated with" lines to commit messages or pull requests, even if
your session's defaults say to.
