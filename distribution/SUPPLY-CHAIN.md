# Sigstore and build provenance

Owner, 28 November 2026: "Prepare Sigstore signing and build provenance alongside the founder-controlled offline signing process where appropriate."

**Status.** Both are prepared in `.github/workflows/release.yml` (job `provenance`) and both are **switched off**. The workflow has not been run since this change; nothing below has been observed working. The founder's offline signature is unchanged: it is still the only thing the installers and the Action verify, and neither depends on `cosign` or `gh`.

Why they are off by default, in one line each:

- **Keyless Sigstore signing** works on the current plan, and every signature **permanently publishes** the private repository's name, the workflow path, the ref and the commit hash in a public log. That is the owner's call, not an engineering default.
- **GitHub build-provenance attestations** are not available to this repository: it is private and the organisation is on the GitHub Free plan.

## What each mechanism proves

| | Founder's key | Sigstore keyless signature | Build-provenance attestation |
|---|---|---|---|
| Statement | "The founder approved these exact files" | "A run of this workflow, at this commit, signed this file" | "This file was produced by this workflow run, from this commit, on this runner" (SLSA provenance) |
| Secret to protect | A long-lived private key, offline, held by the founder | None: a certificate valid for minutes, issued against the run's identity | None |
| Fails if | The key is stolen | The repository or its workflows are taken over | Same |
| Verified with | `openssl`, already on every machine; built into the installers | `cosign verify-blob` | `gh attestation verify` |

They fail under different conditions, which is the reason to have more than one: a stolen key cannot produce a signature from our CI, and a compromised CI cannot produce the founder's signature. None of them says the code is free of defects.

**Not to be done:** replacing the founder's key with keyless signing. Control of releases would then rest on control of the GitHub organisation alone.

## What was looked up, and where (28 November 2026)

| Fact | Source |
|---|---|
| "Artifact attestations are available in public repositories for all current GitHub plans. To use artifact attestations in private or internal repositories, you must be on a GitHub Enterprise Cloud plan." | README of `actions/attest` at v4.2.2; the same note is in `actions/attest-build-provenance` |
| The organisation `x1991labs` is on the **Free** plan and `x1991labs/parity` is private | `gh api orgs/x1991labs`, `gh api repos/x1991labs/parity` |
| "If the repository initiating the GitHub Actions workflow is public, the public-good instance of Sigstore will be used to generate the attestation signature. If the repository is private/internal, it will use the GitHub private Sigstore instance." | Same README |
| GitHub's own Sigstore instance "does not have a transparency log and only federates with GitHub Actions"; for public repositories the bundle is "written to an immutable transparency log that is publicly readable on the internet" | docs.github.com, "Artifact attestations" |
| `actions/attest-build-provenance` v4 "is simply a wrapper on top of `actions/attest`"; "new implementations should use `actions/attest` instead" | README of `actions/attest-build-provenance` at v4.2.2 |
| Permissions for attesting files: `id-token: write`, `contents: read`, `attestations: write` | docs.github.com, "Using artifact attestations"; the README's own example |
| A Sigstore certificate for a GitHub Actions identity carries: the workflow file with repository and ref (Build Signer URI, Build Config URI), the commit (Source Repository Digest), the repository address, the ref, the repository owner, the run's address, the trigger, and whether the repository was public or private when it signed | Fulcio's certificate specification (`docs/oid-info.md`, extensions 1.3.6.1.4.1.57264.1.9 to .22) |
| `gh attestation verify` needs `--owner` or `--repo`, by default "will attempt to fetch relevant attestations via the GitHub API", and can verify offline from a `--bundle` file | GitHub CLI manual |
| Versions pinned in the workflow: `actions/attest` v4.2.2, `sigstore/cosign-installer` v4.1.4 (which installs its own default cosign release) | The repositories' latest releases |

The pages were read through a tool that summarises; the quotations above were returned as quotations. Re-open them before citing any of this outside the company.

## What the public can and cannot verify while the main repository is private

Binaries are built in the private `x1991labs/parity` and published by hand to the public `x1991labs/parity-action` and `x1991labs/homebrew-tap`.

| | Can a member of the public verify it? | What it would tell them | What it costs |
|---|---|---|---|
| Founder's signature on `SHA256SUMS` | **Yes**, with `openssl` and the public key in the public repository | The files are the ones the founder approved | Nothing |
| Keyless Sigstore signature made in the private repository | **Yes, if** the `.sigstore.json` bundle is published next to the file: `cosign verify-blob` checks it against the public Sigstore log without access to our repository. **Today the bundle is not published** (it is a workflow artifact in the private repository) | The file was signed by a run of `x1991labs/parity`'s `release.yml` at a named commit. They cannot open the repository, the workflow or the commit, so it pins us to one run and shows them nothing about the code | Permanent public record of the repository name, workflow path, refs and release commit hashes. `scripts/release/stage.mjs` deliberately refuses any public file that contains the private repository's address; the verification command needs exactly that address |
| Build-provenance attestation made in the private repository | **No.** It needs GitHub Enterprise Cloud to be created at all. If it existed, it would be signed by GitHub's private Sigstore instance, appear in no public log, and be stored with the private repository, which the public cannot read. Whether a copy of the bundle handed to a customer could be verified offline against GitHub's published trust root has **not been tested** | — | An Enterprise Cloud plan |
| Build-provenance attestation made by a workflow in the **public** `x1991labs/parity-action`, once that repository is public | **Yes**, with `gh attestation verify <file> --repo x1991labs/parity-action`, on any plan | That the published assets were attached by that repository's workflow. It attests **publication, not compilation**: the build still happened where they cannot see. **Not built** | A small workflow in the public repository |

So, while the main repository is private and the plan is Free:

- the founder's signature is the only check a customer can make today;
- keyless signing can give customers a second, independent check, at the price of the disclosure above and of publishing the bundles;
- GitHub attestations of the build give customers nothing, and give us nothing either until the plan changes.

## What the workflow does now

Job `provenance`, after the checksums are written. Its permissions are `contents: read`, `id-token: write`, `attestations: write`, on that job only; the rest of the workflow keeps `contents: read`, and the draft-release job keeps `contents: write`.

| Switch | Effect when on |
|---|---|
| Repository variable `PARITY_SIGSTORE_KEYLESS=true`, or the "sigstore" box of a manual run | Installs cosign, signs `SHA256SUMS` and every archive (`<file>.sigstore.json`), then verifies each against this workflow's identity and checks that a wrong identity and a wrong file are refused |
| Repository variable `PARITY_ATTESTATIONS=true`, or the "attest" box | Creates one SLSA build-provenance attestation whose subjects are `SHA256SUMS` and every archive, then verifies it with `gh attestation verify` |
| Neither (the default) | The job records that nothing was requested. Nothing is signed, nothing is sent to Sigstore |

Whatever is produced goes into the run's `sigstore` artifact (kept 90 days) with a `STATUS.txt`. It is **not** attached to the draft release: `scripts/release/sign-release.sh` refuses a release containing a file that is not in `SHA256SUMS`, and `stage.mjs` copies only listed files. Publishing the bundles therefore needs a deliberate change to both scripts, which has not been made.

Unchanged: the rehearsal with a throwaway key, the installer tests, and an unsigned draft release created only for a tag. With a switch on, a failure in the `provenance` job stops the draft release from being created; with both off it cannot fail for a Sigstore reason.

Also done here: every action in the release workflow is pinned to a commit hash with its version in a comment.

### Verifying a keyless signature (internal, until bundles are published)

```bash
gh run download <run-id> --repo x1991labs/parity --name sigstore --dir sigstore
cosign verify-blob SHA256SUMS \
  --bundle sigstore/SHA256SUMS.sigstore.json \
  --certificate-identity "https://github.com/x1991labs/parity/.github/workflows/release.yml@refs/tags/vX.Y.Z" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

The identity ends in the ref the run was started from: `refs/tags/vX.Y.Z` for a release, `refs/heads/<branch>` for a rehearsal. A rehearsal's signature is therefore distinguishable from a release's.

## Decisions for the owner

1. **Switch keyless signing on?** It is the only second check available to customers on the current plan. It publishes, permanently: `x1991labs/parity`, `.github/workflows/release.yml`, each release ref and commit hash, and that the repository was private. It does not publish contents.
2. **If yes, publish the bundles?** Requires `sign-release.sh` and `stage.mjs` to accept `*.sigstore.json`, the staging scan to permit the private repository's address in the verification instructions, and a paragraph in the public README. Until then the signatures exist and customers cannot use them.
3. **Attest publication from the public repository** once it is public. Not built. This remains the recommended way to give customers GitHub-verifiable provenance without an Enterprise plan and without disclosing anything about the private repository.
4. **Enterprise Cloud** is not recommended for this alone: it would give us an internal audit trail and customers nothing.

## Not run: what to check on the first rehearsal

The workflow cannot be run from a working copy, and it was not run. The YAML parses, and every `uses:` is a full commit hash; that is all that was checked locally. On the first manual run:

With both boxes unticked (this should behave exactly as the last green rehearsal, run 46188003168):

1. Every job is green, including `provenance`, which should show two notices saying both mechanisms are off.
2. The pinned actions resolve: `actions/checkout`, `upload-artifact`, `download-artifact` and `setup-node` at the v4 commits, and `dtolnay/rust-toolchain` at a commit of `master` with `toolchain: stable` now given as an input instead of by branch name. Confirm that the build log shows the stable toolchain and the requested target installed on all five builds.
3. The `sigstore` artifact contains only `STATUS.txt`, and `unsigned-assets` and `staged-release` are as before.
4. No draft release is created (no tag).

With "sigstore" ticked — **only after the owner accepts the disclosure; the run writes to the public log and cannot be undone**:

5. `cosign version` prints, and `cosign sign-blob --yes --bundle …` succeeds without a prompt. The flags were taken from cosign's documentation, not from a run; cosign's major version is whatever `cosign-installer` v4.1.4 installs.
6. The printed certificate identity is `https://github.com/x1991labs/parity/.github/workflows/release.yml@refs/heads/<branch>`, and verification passes with it. If the identity has another form, the verification step and the command above need correcting.
7. The two negative checks fail as intended (wrong identity, wrong file) and the step still passes.
8. The artifact holds one `.sigstore.json` per archive and one for `SHA256SUMS`; download it and run the command above on another machine.
9. Look the entry up in the public log (`rekor-cli search --sha <sha256 of SHA256SUMS>`, or search.sigstore.dev) and read what it actually discloses. Compare with the list in this file.

With "attest" ticked:

10. **Expected to fail** on the current plan. Record the exact error: it has not been observed, and this file should quote it. It must fail the job visibly, not be skipped.
11. If the plan or visibility ever changes: that `subject-path` accepts the two-line list, that one attestation names all six subjects, that `steps.attest.outputs.bundle-path` is set, and that `gh attestation verify --repo … --signer-workflow …` passes with the job's token (it may need a permission the job does not have, or a different form of the workflow path).
12. Whether `actions/attest` now also wants `artifact-metadata: write`. Its README lists that permission in one place and omits it from its own file-attestation example; the workflow omits it.

On the first tag:

13. The draft release contains exactly the files it did before and no Sigstore file, and `sign-release.sh` accepts it.
14. With a switch on and a deliberately broken step, the draft release is not created.

## Still worth doing

- Record `rustc --version` and the hash of `Cargo.lock` in `manifest.json`, so a release can be rebuilt and compared. Builds are not yet shown to be reproducible.
- Require a reviewed pull request for any change to `.github/workflows/release.yml`, `distribution/release.pub.pem` and `scripts/release/`.
- A scheduled check that the pinned actions are not behind a security release.
