# Distribution

What is needed to release Parity without publishing its source. **Nothing here is published by any script in this repository**; every outward step is a manual one, after the owner approves it.

| File | What it is |
|---|---|
| `install.sh` | Installer for Linux, macOS and Git Bash. Also what the GitHub Action runs |
| `install.ps1` | Installer for Windows PowerShell |
| `homebrew/parity.rb.tmpl` | Formula for a tap (`x1991labs/homebrew-tap`) |
| `public/` | README, SECURITY and LICENSE for the public repository `x1991labs/parity-action` |
| `../action/` | The GitHub Action |
| `../scripts/release/checksums.mjs` | Writes and signs `SHA256SUMS` |
| `../scripts/release/stage.mjs` | Assembles the public repository tree, the `/downloads/` files and the formula into `dist/release/` |
| `../scripts/release/test-install.sh` | Runs the installers in clean containers against a locally served release |

`install.sh`, `install.ps1` and the README carry placeholders (`__PARITY_VERSION__`, `__PARITY_RELEASE_KEYS__`). `stage.mjs` fills them in. An unstaged installer refuses to run.

## The release key

An ECDSA P-256 key. The private half signs `SHA256SUMS` in the release workflow and exists nowhere else; the public half is built into the installers.

Create it once, on a trusted machine, without writing the private key to disk:

```bash
openssl ecparam -name prime256v1 -genkey -noout \
  | tee >(openssl ec -pubout 2>/dev/null > distribution/release.pub.pem) \
  | gh secret set PARITY_RELEASE_SIGNING_KEY --repo x1991labs/parity
```

Commit `distribution/release.pub.pem`. Keep an offline copy of the private key if you want to be able to sign without GitHub; otherwise losing the secret means rotating the key (add the new public key next to the old one in `release.pub.pem`, release once with both accepted, then remove the old one).

Until `distribution/release.pub.pem` exists, `stage.mjs` only works with `--test-key`, and what it produces is marked as a test and must not be published.

## Releasing (after approval)

1. Tag `vX.Y.Z` in this repository. The release workflow builds the five targets, writes and signs `SHA256SUMS`, verifies its own signature, and creates a **draft** release in this private repository.
2. `node scripts/release/stage.mjs --version X.Y.Z --assets <downloaded release assets>` assembles `dist/release/vX.Y.Z/`.
3. `scripts/release/test-install.sh dist/release/vX.Y.Z` installs from it in clean containers.
4. Only then, by hand: push `public-repo/` to `x1991labs/parity-action`, create its release with the assets, copy `downloads/` into the site and deploy, push the formula to the tap.

## What is not done

- No Apple notarisation and no Windows code signing (no certificates have been bought). The public README says what users will see as a result.
- No package for apt, dnf, winget, Scoop or npm.
- The Intel macOS binary is built and never run (no Intel runner). The Homebrew formula has not been installed with `brew`. Nothing has been downloaded through a browser on macOS or Windows, which is where Gatekeeper and SmartScreen act; what the README says about them comes from their documentation.
