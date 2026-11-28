# Pitfalls already hit

Each of these cost time once. Check here before debugging something that looks familiar.

## Engine

- **`Option<Value>` and JSON `null`.** Serde turns `null` into `None`, which erases the
  null-versus-missing distinction the product exists to report. Fields that can legitimately be
  `null` use `deserialize_with = "crate::diff::present"`. Keep that on any new such field, and in
  TypeScript test presence with `'candidate' in difference`, not truthiness.
- **Clap exits 2 on usage errors**, which would read as "environment error". The CLI uses
  `try_parse` and exits 3 instead. Do not switch back to `Cli::parse()`.
- **Extract before you compare.** Variables must be extracted and correlated before the step's
  own comparison, or the step that creates an id reports that id as a difference.
- **Two distinct integers can collapse to the same f64.** Large integers are compared exactly.
- **Credentials in an environment URL** (`https://user:pass@host`) must be stripped from request
  URLs and sent as Basic auth, or reqwest and our own `auth` header fight and the password lands
  in logs.
- **A status-class change makes field-by-field body diffs meaningless**; the body is reported once.
- **Nondeterminism detection is by sampled replay**, matched on index-generalised paths
  (`$.items[*].score`). It can miss; it is never used to hide a difference, only to reclassify.
- **Shared state between tests.** The example API keeps state in memory; a second run against the
  same server sees different data (duplicate emails return 409). Tests start fresh servers.
- **YAML external tagging.** `serde_yaml_ng` wants YAML tags for externally tagged enums; config
  enums are parsed through an intermediate struct instead (see `Auth`).

## Web

- **Next.js 16:** middleware is `src/proxy.ts`; route `params` is a Promise; `cookies()` and
  `headers()` are async.
- **Clerk without keys.** The root layout skips `ClerkProvider` when there is no publishable key
  or `PARITY_AUTH=local`; otherwise the SDK's keyless mode may create a throwaway application.
  Never run `clerk init` signed out for the same reason.
- **`@x1991/email` is TypeScript + TSX source.** Next needs it in `transpilePackages`; plain
  `node --experimental-strip-types` scripts cannot import it.
- **The Workers free plan allows roughly 10 ms of CPU per request.** Ingesting a large report
  (parse, compress, encrypt) will not fit; early production needs the paid plan. Keep hosted
  request work light and push anything heavy to a queue.
- **PGlite must be imported dynamically** so it is never bundled into the Worker.
- **Supabase exposes the `public` schema over its Data API.** Our tables live in `x1991` and
  `parity`, with row level security enabled and no policies.
- **Dev server screenshots:** wait for `load`; `networkidle` never arrives.
- **Tailwind v4 scans `packages/ui` through `@source`** in `globals.css`. A class used only in a
  new package will not exist until that package is added there.

## Process

- **Agents share one working tree.** `pkill -f` and blanket `git` operations hit other agents'
  processes and files. Kill by PID; stage by path.
- **Concurrent `npm install` runs race on the lockfile.** Install from the root, one at a time.
- **vinext** was evaluated and not adopted: its README calls it not production-hardened and
  points risk-averse users to OpenNext. Stay on Next.js 16 + `@opennextjs/cloudflare`.
- **MCP servers need the owner to authenticate interactively.** When one is unavailable, use the
  provider's CLI if it is signed in, and say so; do not ask for tokens in chat.
