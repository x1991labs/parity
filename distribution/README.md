# Distribution

What is needed to release Parity without publishing its source. **Nothing here is published by any script in this repository**; every outward step is a manual one, after the owner approves it.

| File | What it is |
|---|---|
| `install.sh` | Installer for Linux, macOS and Git Bash. Also what the GitHub Action runs |
| `install.ps1` | Installer for Windows PowerShell |
| `homebrew/parity.rb.tmpl` | Formula for a tap (`x1991labs/homebrew-tap`) |
| `public/` | README, SECURITY, the MIT `LICENSE` and the draft `BINARY-LICENSE.md` for `x1991labs/parity-action` |
| `../action/` | The GitHub Action |
| `../scripts/release/checksums.mjs` | Writes `SHA256SUMS` (and signs it with a throwaway key in tests) |
| `../scripts/release/sign-release.sh` | The founder's offline signing step |
| `../scripts/release/third-party-notices.mjs` | The licences of the crates linked into the binary |
| `../scripts/release/stage.mjs` | Assembles the public repository tree, the `/downloads/` files and the formula into `dist/release/` |
| `../scripts/release/test-install.sh` | Runs the installers in clean containers against a locally served release |

`install.sh`, `install.ps1` and the README carry placeholders (`__PARITY_VERSION__`, `__PARITY_RELEASE_KEYS__`). `stage.mjs` fills them in. An unstaged installer refuses to run.

## The release key

Held offline by the founder; never a GitHub secret, never in this repository. Generation, storage,
backup, rotation and revocation: [`KEYS.md`](./KEYS.md). Keyless Sigstore signatures and build
provenance are prepared in the release workflow beside the key, switched off, and are not used by
the installers: [`SUPPLY-CHAIN.md`](./SUPPLY-CHAIN.md). The legal review packet (binary licence,
terms of service, privacy policy): [`LEGAL-QUESTIONS.md`](./LEGAL-QUESTIONS.md).

Until `distribution/release.pub.pem` exists, `stage.mjs` only works with `--test-key`, and what it
produces is marked as a test and must not be published.

## Licences

`public/LICENSE` (MIT) covers the Action, the install scripts and the examples. `public/BINARY-LICENSE.md`
covers the compiled programs and is a **draft, not reviewed by a lawyer and not in force**. Its
licensor is x1991 Labs, Inc., which is pending incorporation: **nothing is published under it, or
under the founder's personal name, before incorporation is confirmed** (owner, 28 November 2026).
The drafts of the terms of service and privacy policy are in `../legal/`. Every archive carries `THIRD-PARTY-NOTICES.txt`,
generated per target by `scripts/release/third-party-notices.mjs`.

## Releasing (after approval)

1. Tag `vX.Y.Z` in this repository. The release workflow builds the five targets, writes
   `SHA256SUMS`, tests the installers and Homebrew against a copy signed with a throwaway key, and
   creates an **unsigned draft** release in this private repository. If the owner has switched
   them on, it also makes Sigstore signatures or a provenance attestation, kept as a workflow
   artifact and not attached to the draft.
2. The founder runs `scripts/release/sign-release.sh vX.Y.Z --key <offline key>`.
3. `gh release download vX.Y.Z --dir assets && node scripts/release/stage.mjs --version X.Y.Z --assets assets`
   assembles `dist/release/vX.Y.Z/` and says whether it is publishable.
4. `scripts/release/test-install.sh` for a last local check.
5. Only then, by hand: push `public-repo/` to `x1991labs/parity-action`, create its release with the
   assets, copy `downloads/` into the site and deploy, push the formula to `x1991labs/homebrew-tap`.

## What is not done

- No incorporated licensor yet, and no reviewed licence, terms or privacy policy. These block publication.
- No Sigstore signature or provenance attestation is published with a release. The workflow steps exist and have never run (`SUPPLY-CHAIN.md`).
- No Apple notarisation and no Windows code signing (no certificates have been bought). The public README says what users will see as a result.
- No package for apt, dnf, winget, Scoop or npm.
- The Intel macOS binary is built and never run (no Intel runner). The Homebrew formula has not been installed with `brew`. Nothing has been downloaded through a browser on macOS or Windows, which is where Gatekeeper and SmartScreen act; what the README says about them comes from their documentation.
