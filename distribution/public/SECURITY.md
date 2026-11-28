# Security

## Reporting a vulnerability

Email **security@x1991labs.com** with what you found and how to reproduce it. Please do not open a public issue for a vulnerability. You will get an acknowledgement, and we will tell you what we intend to do and when.

Parity is pre-release and has not had an independent security audit.

## Release integrity

- Every release lists the SHA-256 of each archive in `SHA256SUMS`, signed (`SHA256SUMS.sig`) with the x1991 Labs release key, ECDSA P-256. The public key is `release.pub.pem` in this repository.
- The install scripts and the GitHub Action verify the signature and then the checksum before unpacking anything, and install nothing if either fails.
- The action runs the exact version it was published with.
- Releases do not carry a Sigstore signature or a build-provenance attestation.
- The binaries are **not** notarised by Apple and **not** signed with a Windows code-signing certificate. The release signature does not replace either. See the README for what each operating system does as a result.

The private half of the release key is kept offline and is not held by GitHub or by the build system. If the key is ever replaced, the new key will be announced in this file and in the release notes, and for one release both keys will be accepted. If it is ever compromised, a security advisory here will say which releases are affected and how to check an installed binary.

## How Parity handles your data

<https://parity.x1991labs.com/docs/security>
