#!/usr/bin/env bash
# Signs a release with the production key. Run by the key holder, on their own machine.
#
#   scripts/release/sign-release.sh v1.2.3 --key /Volumes/KEYS/parity-release.pem
#
# The private key never leaves the machine and is never given to GitHub. This script
#   1. downloads the DRAFT release that CI built (archives, SHA256SUMS, manifest.json),
#   2. recomputes every checksum and stops if any differs from the list CI wrote,
#   3. shows what is about to be signed and asks,
#   4. signs SHA256SUMS (openssl asks for the key's passphrase),
#   5. verifies the signature against distribution/release.pub.pem — the key the installers trust,
#   6. uploads SHA256SUMS.sig to the draft release.
# It does not publish the release.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TAG="${1:-}"; shift || true
KEY=""
REPO="${PARITY_RELEASE_REPO:-x1991labs/parity}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --key) KEY="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 3 ;;
  esac
done
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+ ]] || { echo "usage: sign-release.sh v1.2.3 --key <private key file>" >&2; exit 3; }
[[ -f "$KEY" ]] || { echo "the key file '$KEY' does not exist" >&2; exit 3; }
PUB="$ROOT/distribution/release.pub.pem"
[[ -f "$PUB" ]] || { echo "distribution/release.pub.pem does not exist; see distribution/KEYS.md" >&2; exit 3; }
case "$KEY" in "$ROOT"/*) echo "refusing to use a private key stored inside the repository" >&2; exit 3 ;; esac

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
gh release download "$TAG" --repo "$REPO" --dir "$WORK"
[[ -f "$WORK/SHA256SUMS" ]] || { echo "the release has no SHA256SUMS" >&2; exit 1; }
[[ ! -f "$WORK/SHA256SUMS.sig" ]] || { echo "the release is already signed; delete SHA256SUMS.sig from it first if you mean to re-sign" >&2; exit 1; }

echo "Checking every file against the list CI wrote:"
while read -r expected name; do
  actual="$(shasum -a 256 "$WORK/$name" | cut -d' ' -f1)"
  if [[ "$actual" != "$expected" ]]; then echo "  MISMATCH $name" >&2; exit 1; fi
  printf '  ok  %s  %s\n' "${expected:0:16}…" "$name"
done < "$WORK/SHA256SUMS"
extra="$(cd "$WORK" && ls | grep -v -e '^SHA256SUMS$' | while read -r f; do grep -q "  $f\$" SHA256SUMS || echo "$f"; done)"
[[ -z "$extra" ]] || { echo "the release contains files that are not in SHA256SUMS: $extra" >&2; exit 1; }

echo
echo "SHA-256 of the list to be signed: $(shasum -a 256 "$WORK/SHA256SUMS" | cut -d' ' -f1)"
read -r -p "Sign $TAG of $REPO with $(basename "$KEY")? Type the tag to confirm: " answer
[[ "$answer" == "$TAG" ]] || { echo "not signed"; exit 1; }

openssl dgst -sha256 -sign "$KEY" -out "$WORK/SHA256SUMS.sig" "$WORK/SHA256SUMS"
# The installers accept any key in release.pub.pem; the signature must verify against one of them.
verified=0
awk -v dir="$WORK" '/-----BEGIN PUBLIC KEY-----/{n+=1;f=dir "/pub-" n ".pem"} f!=""{print > f} /-----END PUBLIC KEY-----/{close(f);f=""}' "$PUB"
for pub in "$WORK"/pub-*.pem; do
  openssl dgst -sha256 -verify "$pub" -signature "$WORK/SHA256SUMS.sig" "$WORK/SHA256SUMS" >/dev/null 2>&1 && verified=1
done
[[ "$verified" == 1 ]] || { echo "the signature does not verify against distribution/release.pub.pem: wrong key. Nothing was uploaded." >&2; exit 1; }

gh release upload "$TAG" "$WORK/SHA256SUMS.sig" --repo "$REPO"
echo "Signed. The release is still a draft; publishing it is a separate, deliberate step."
