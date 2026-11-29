# Executor wire-format vectors

`vectors.json` pins the control plane's implementation of the executor's wire format
(`apps/web/src/server/managed/wire.ts`) to the executor crate, byte for byte. It is read by
`apps/web/tests/managed-wire.test.ts`, which needs no Rust toolchain.

It is written by the program in `generator/`, which links `crates/parity-executor` **as it is**
(a path dependency) and uses the crate's own `sign`, `seal_credentials`,
`request_signing_payload` and serde definitions. First written on 28 November 2026; regenerated
on 29 November 2026, when the crate gained the verification probe, when the job gained `share`,
and when a run's result gained `credential_check` (the result in the vectors carries it).
The generator is not a member of the repository's Cargo workspace.

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cd apps/web/tests/fixtures/executor/generator
CARGO_TARGET_DIR="$(git rev-parse --show-toplevel)/target/vectors" cargo build
"$(git rev-parse --show-toplevel)/target/vectors/debug/parity-executor-vectors" generate > ../vectors.json
```

Regenerate only when the crate's wire format changes, and expect the test to fail first: that
failure is the point. Everything in the file is deterministic except the sealed box (the crate
seals with a random ephemeral key), so a regenerated file differs only there.

The keys are fixed seeds (`[1; 32]`, `[2; 32]`, `[3; 32]`). They are test material and protect
nothing.

What the vectors prove, and in which direction:

| Direction | Proven by |
|---|---|
| Crate signs → TypeScript verifies (jobs, cancellations, requests, results) | `managed-wire.test.ts` |
| TypeScript signs → the same bytes as the crate (payload, key id, signature) | `managed-wire.test.ts` |
| Crate seals → TypeScript opens | `managed-wire.test.ts` |
| TypeScript signs and seals → the crate's own verifier admits the job and opens the box | `generator check`, run by `managed-e2e.test.ts` when the generator is built, and by the real `parity-executor` binary in the same test |
