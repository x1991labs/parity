# Parity

Compare how two versions of an HTTP/JSON API behave, and fail the check on differences nobody intended.

This repository distributes Parity: the GitHub Action, the install scripts and the compiled command-line program as release assets. The program's source code is proprietary and is not here. Parity is pre-release software (version __PARITY_VERSION__).

Documentation: <https://parity.x1991labs.com/docs>

## Install

**Linux and macOS**

```bash
curl -fsSL https://parity.x1991labs.com/downloads/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://parity.x1991labs.com/downloads/install.ps1 | iex
```

**Homebrew**

```bash
brew install x1991labs/tap/parity
```

Each installs version __PARITY_VERSION__. To install another exact version, set `PARITY_VERSION`:

```bash
curl -fsSL https://parity.x1991labs.com/downloads/install.sh | PARITY_VERSION=__PARITY_VERSION__ sh
```

| Platform | Build |
|---|---|
| Linux x86-64, arm64 | Statically linked (musl); no system libraries needed |
| macOS Apple silicon, Intel | macOS 11 or later |
| Windows x86-64 | Windows 10 or later. Runs on arm64 under emulation |

The install scripts need `curl` or `wget`, `tar`, `openssl` and `sha256sum` or `shasum`; on Windows, PowerShell 5.1 or later and nothing else.

## GitHub Actions

```yaml
- name: Check API behaviour
  uses: x1991labs/parity-action@v__PARITY_VERSION__
  with:
    baseline: http://localhost:8080
    candidate: http://localhost:8081
```

A release of the action always runs the version of Parity it was published with. `uses: …@v__PARITY_VERSION__` today and in a year run the same program. For the strongest pin, reference the action by commit SHA.

See the [GitHub Actions guide](https://parity.x1991labs.com/docs/github-actions) for inputs, outputs and a complete workflow.

## What is verified, and what is not

Every release has a file `SHA256SUMS` listing the SHA-256 of each archive, and `SHA256SUMS.sig`, a signature of that list made with the x1991 Labs release key (ECDSA P-256). The install scripts and the action:

1. download the list and its signature, and stop unless the signature verifies against the key built into the script;
2. download the archive, and stop unless its SHA-256 is the one in the list.

Nothing is unpacked or run before both checks pass. There is no option to skip them.

To check a download yourself:

```bash
curl -fsSLO https://github.com/x1991labs/parity-action/releases/download/v__PARITY_VERSION__/SHA256SUMS
curl -fsSLO https://github.com/x1991labs/parity-action/releases/download/v__PARITY_VERSION__/SHA256SUMS.sig
openssl dgst -sha256 -verify release.pub.pem -signature SHA256SUMS.sig SHA256SUMS   # release.pub.pem is in this repository
sha256sum --check --ignore-missing SHA256SUMS
```

Release key fingerprint (SHA-256 of the public key): `__PARITY_KEY_ID__`

**What this does not give you.** The signature shows that the files are the ones x1991 Labs released and were not altered afterwards. It is not Apple notarisation and it is not Windows code signing: the binaries are **not** signed with an Apple Developer ID or a Windows code-signing certificate, the operating system does not know who published them, and it may say so. The Homebrew formula carries checksums copied from the signed list; Homebrew checks those checksums and not the signature. The key built into an install script is only as trustworthy as the place you got the script from. Releases do not carry a Sigstore signature or a build-provenance attestation.

### macOS

- Installed with the script above or with Homebrew, Parity runs without a prompt. `curl` and Homebrew do not mark what they download as quarantined, so Gatekeeper does not assess it.
- If you download an archive **with a browser**, macOS quarantines it and refuses the first run with a message that Apple could not verify the program. To allow it: System Settings → Privacy & Security → *Open Anyway*, or remove the mark with `xattr -d com.apple.quarantine ./parity`. Check the download against `SHA256SUMS` first.
- On Apple silicon the binary carries the ad-hoc signature the linker adds to every arm64 program. It identifies no one, and macOS's own assessment says so: `spctl --assess --type execute parity` answers `rejected` (checked on macOS 27). That assessment is what a quarantined copy is subjected to.
- A Mac managed by an organisation may block software that is not notarised. Nothing in the download can change that.

### Windows

- Windows may show "Windows protected your PC" (Microsoft Defender SmartScreen), most often for a file downloaded with a browser and started from Explorer. *More info* → *Run anyway* starts it. Check the download against `SHA256SUMS` first.
- **Smart App Control**, where it is switched on (some Windows 11 installations), blocks programs that are not code-signed and offers no per-program exception. Parity cannot run on such a machine until it is code-signed or Smart App Control is turned off, which Windows does not let you turn back on without reinstalling.
- Antivirus products sometimes flag new, unsigned command-line programs. Organisations that restrict software with AppLocker or App Control policies will need to allow Parity explicitly.

### Linux

No operating-system check applies. The binary is statically linked and runs on any distribution with a kernel from the last several years, including Alpine.

## Uninstall

Delete the binary: `~/.local/bin/parity`, or `%LOCALAPPDATA%\Programs\Parity` on Windows, or `brew uninstall parity`. Parity keeps nothing else on the machine apart from the `.parity/` report directory in the projects where you ran it.

## Licence

Two licences apply. The files in this repository — the Action, the install scripts, the examples — are under the [MIT licence](./LICENSE). The compiled Parity programs attached to releases are proprietary and are covered by the [binary distribution licence](./BINARY-LICENSE.md): free to install and run, not to redistribute or modify. The MIT licence does not apply to them. The source code of the programs is not published.

## Security

See [SECURITY.md](./SECURITY.md) to report a vulnerability.
