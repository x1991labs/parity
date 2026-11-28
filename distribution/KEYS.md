# The release signing key

One ECDSA P-256 key signs `SHA256SUMS` for every release. The installers and the GitHub Action carry its public half and install nothing that it has not signed. **The founder holds the private half. It is never in source control, never in application configuration, never a GitHub secret, and CI never sees it.** CI builds and writes the checksums; the founder signs that exact list afterwards with `scripts/release/sign-release.sh`.

**Sigstore does not change any of this.** The release workflow can additionally make keyless Sigstore signatures and a build-provenance attestation (`SUPPLY-CHAIN.md`; both switched off by default). Those use certificates that live for minutes and are issued against the CI run's identity. They involve no long-lived key, they are not made with this key, they are not a way to sign without the founder, and the installers do not look at them. A release without the founder's `SHA256SUMS.sig` cannot be installed, whatever Sigstore says about it.

What the key protects: a release asset altered after the founder signed, on GitHub or anywhere it is mirrored. What it does not protect: a build that was already wrong when it was signed (see `SUPPLY-CHAIN.md`), and an install script fetched from a compromised website, which carries its own copy of the public key.

## Generate

On a machine you trust, offline if practical. The private key is written encrypted, straight to removable media, never to the internal disk.

```bash
# 1. Private key, encrypted with a passphrase (AES-256), on the removable volume.
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -aes-256-cbc \
  -out /Volumes/KEYS/parity-release-2026.pem

# 2. Public key, into the repository.
openssl pkey -in /Volumes/KEYS/parity-release-2026.pem -pubout -out distribution/release.pub.pem

# 3. Fingerprint. Write it down; it is printed in the public README and in SECURITY.md.
openssl pkey -pubin -in distribution/release.pub.pem -outform DER | shasum -a 256
```

Commit `distribution/release.pub.pem`. Nothing else from this procedure goes into the repository.

A hardware token is better, if one is available: a YubiKey's PIV slot holds a P-256 key that cannot be exported, and signing then needs the token and its PIN. `sign-release.sh` signs with `openssl dgst -sign <file>`; with a token, replace that one line with the PKCS#11 equivalent. Not required for the beta.

## Store

| Copy | Where | Protection |
|---|---|---|
| Working | Encrypted removable volume, disconnected except while signing | Volume passphrase and key passphrase, different from each other |
| Backup | A second encrypted volume, in a different building | Same |
| Passphrases | Password manager, plus a sealed paper copy kept with neither volume | — |

Not in iCloud Drive, Dropbox or any synced folder. Not in a password manager attachment unless that is a decision you make knowingly. Not on a CI runner.

Test the backup when you make it: sign a file with it and verify against `release.pub.pem`.

## Use

```bash
scripts/release/sign-release.sh v1.2.3 --key /Volumes/KEYS/parity-release-2026.pem
```

It downloads the draft release CI built, recomputes every checksum, shows what will be signed, asks for the tag to be typed, signs, verifies the signature against `distribution/release.pub.pem`, and uploads only `SHA256SUMS.sig`. It refuses a key file that lives inside the repository. It does not publish.

Before typing the tag: the commit the tag points at is the one you reviewed, and the release workflow for it is green. If keyless signing was switched on for that run, its `sigstore` artifact holds a signature of the same `SHA256SUMS`; the hash printed by `sign-release.sh` should equal the one in that artifact's `STATUS.txt`. That is a cross-check that CI and you are looking at the same list, not a precondition for signing.

## Rotate (planned)

Every two years, or when the holder changes.

1. Generate the new key as above.
2. Append its public key to `distribution/release.pub.pem`, so the file holds both. Installers accept a signature from either.
3. Release once, signed with the **old** key. That release's installers and Action now trust both keys.
4. From the next release, sign with the new key.
5. One release later, remove the old public key from `release.pub.pem`, and destroy the old private key and its backup.
6. Update the fingerprint in the README and announce the change in `SECURITY.md` and the release notes.

## Revoke (the key is lost, or may have been copied)

There is no certificate authority to call: the public key is built into installers people already have. Revocation is therefore a set of actions, in this order.

1. **Stop new damage.** Remove the compromised public key from `distribution/release.pub.pem`, generate a new key, redeploy `install.sh` and `install.ps1` on the website. A fresh install now trusts only the new key.
2. **Re-sign what is good.** For each release whose archives you can confirm against checksums recorded elsewhere (the CI logs, `manifest.json` in the private draft), replace `SHA256SUMS.sig` with a signature by the new key.
3. **Withdraw what cannot be trusted.** Delete the assets of any release published after the earliest possible time of compromise that you cannot confirm. An installer that cannot download fails closed.
4. **Release the Action again** under a new version with the new key, and mark the affected versions as withdrawn in the release notes. Anyone pinned to an old version of the Action still trusts the old key: they are safe only as long as the assets that old version downloads are ones you re-verified or deleted. Say so plainly in the advisory.
5. **Tell people.** A security advisory on the distribution repository, `SECURITY.md`, the website, and the new fingerprint. State the window, what could have been affected, and how to check an installed binary against the published checksums.

What revocation cannot do: reach a copy of an old installer that someone saved and runs against a mirror the attacker controls. That is the limit of a key built into a script, and the reason for the second mechanism in `SUPPLY-CHAIN.md`.

## Who

| Role | Holder |
|---|---|
| Private key and passphrases | The founder |
| Backup volume | The founder |
| May run `sign-release.sh` | The founder |
| May change `release.pub.pem` | The founder, by a reviewed commit |

Record each signing in `distribution/SIGNING-LOG.md`: date, tag, commit, SHA-256 of the signed list. A release that is in the wild and not in that log is the first sign of a stolen key.
