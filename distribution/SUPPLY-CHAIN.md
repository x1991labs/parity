# Sigstore and build provenance: evaluation

Question: should releases carry Sigstore signatures or build provenance in addition to the founder's key?

## What each mechanism proves

| | Founder's key (in place) | Sigstore keyless signature | Build provenance attestation |
|---|---|---|---|
| Statement | "The founder approved these exact files" | "A workflow with this identity produced this file" | "This file was built from this commit, by this workflow, on this runner" |
| Secret to protect | A long-lived private key, offline | None; a certificate valid for minutes, issued against the CI run's identity | None |
| Fails if | The key is stolen | The repository or its workflows are taken over | Same |
| Verified by | `openssl`, already on every machine | `cosign`, which users must install | `gh attestation verify`, or `cosign` |

They fail under **different** conditions, which is the argument for having both: a stolen key cannot produce provenance from our CI, and a compromised CI cannot produce the founder's signature. Neither says the code is free of defects.

## What stands in the way

1. **The build happens in a private repository.** Read on 28 November 2026 (docs.github.com, "Artifact attestations"): for public repositories attestations use the Sigstore public instance and are "written to an immutable transparency log that is publicly readable"; for private repositories they use GitHub's own Sigstore instance, which "does not have a transparency log and only federates with GitHub Actions". So provenance generated in `x1991labs/parity` is verifiable only by someone with access to that repository. It is useful to us as an internal record and useless to a customer. Whether attestations in a private repository are available on the current GitHub plan at all was not stated on that page and is **not confirmed**.
2. **Keyless signing from the private repository would publish its identity.** A Sigstore certificate binds the signature to the workflow's OpenID Connect identity, and signing events are logged publicly. For a GitHub Actions identity that includes the repository name, the workflow file and the commit. The contents stay private; the name `x1991labs/parity`, the workflow path and each release's commit hash would not. The exact certificate fields were not on the page read and should be confirmed in the Fulcio certificate specification before deciding.
3. **A customer cannot inspect what the provenance points at.** "Built from commit abc in a repository you cannot see" is weaker evidence than the same statement about open source. It still pins a release to one CI run we can be held to.
4. **The installers must not depend on it.** Requiring `cosign` would add a download-and-trust step before the step that establishes trust. Sigstore verification stays optional and documented; the built-in check stays the founder's key.

## Options

| Option | What customers get | Cost | Discloses |
|---|---|---|---|
| A. Founder's key only (today) | One check, no extra tools | None | Nothing |
| B. Add provenance in the private repository | Nothing they can verify; we get an internal audit trail | Possibly a plan upgrade (unconfirmed) | Nothing |
| C. Add a keyless `cosign` signature of `SHA256SUMS`, made in the private release workflow | A second, independent check tied to our CI; verifiable with `cosign verify-blob` | A few lines of workflow | The private repository's name, workflow path and release commit hashes, permanently, in a public log |
| D. Publish from a workflow in the **public** distribution repository: it downloads the private draft's assets, checks them against the founder-signed `SHA256SUMS`, attaches them, and attests them | Public, verifiable provenance for the *publication* step; nothing about the private repository in any log | A small workflow and a read-only token to the private release | Only the public repository's identity |

## Recommendation

**D, after the public repository is public; A until then.** D gives customers a second verifiable statement ("these assets were published by `x1991labs/parity-action`'s release workflow and match what the founder signed") without disclosing the private repository and without weakening the founder's control. It attests publication, not compilation; that limit should be stated wherever it is advertised. C is the stronger statement about the build and costs a permanent disclosure; it is the owner's call, not an engineering one.

Not recommended: replacing the founder's key with keyless signing. Control of releases would then rest on control of the GitHub organisation alone.

## Independent of the above, worth doing

- Pin the actions used by the release workflow to commit hashes rather than tags.
- Build with `--locked` (done) and record `rustc --version` and the `Cargo.lock` hash in `manifest.json`, so a release can be rebuilt and compared. Builds are not yet shown to be reproducible.
- Require a reviewed pull request for any change to `.github/workflows/release.yml`, `distribution/release.pub.pem` and `scripts/release/`.
