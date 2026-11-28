#!/bin/sh
# Parity installer for Linux, macOS and Git Bash on Windows.
#
#   curl -fsSL https://parity.x1991labs.com/downloads/install.sh | sh
#
# Installs one pinned version. Before anything is unpacked it checks that
#   1. the list of checksums for that version carries a valid signature from the
#      x1991 Labs release key embedded below, and
#   2. the downloaded archive has exactly the checksum that list gives.
# If either check cannot be made, nothing is installed.
#
#   PARITY_VERSION       version to install (default: the version this script was published with)
#   PARITY_INSTALL_DIR   where to put the binary (default: ~/.local/bin)
#   PARITY_DOWNLOAD_BASE where release files are fetched from (default: the GitHub release)
#
# The signature says the files are the ones x1991 Labs released. It is not Apple
# notarisation or Windows code signing, and the operating system does not treat it as such.
set -eu

VERSION="${PARITY_VERSION:-__PARITY_VERSION__}"
VERSION="${VERSION#v}"
INSTALL_DIR="${PARITY_INSTALL_DIR:-$HOME/.local/bin}"
BASE="${PARITY_DOWNLOAD_BASE:-https://github.com/x1991labs/parity-action/releases/download/v$VERSION}"
BASE="${BASE%/}"

# Release signing keys (ECDSA P-256, PEM). More than one during a rotation; any one may verify.
release_keys() {
cat <<'KEYS'
__PARITY_RELEASE_KEYS__
KEYS
}

say() { printf '%s\n' "$*"; }
fail() { printf 'parity install: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

case "$VERSION" in
  __PARITY*) fail "this copy of the installer was not prepared for a release; set PARITY_VERSION" ;;
  *[!0-9A-Za-z.+-]* | "") fail "PARITY_VERSION must look like 1.2.3 (got '$VERSION')" ;;
esac

# Plain HTTP is accepted from this machine only, for testing a release before it is published.
case "$BASE" in
  https://*) insecure=0 ;;
  http://127.0.0.1:* | http://127.0.0.1/* | http://localhost:* | http://localhost/* | http://host.docker.internal:*) insecure=1 ;;
  *) fail "PARITY_DOWNLOAD_BASE must be an https:// address (got '$BASE')" ;;
esac

os="$(uname -s)"
arch="$(uname -m)"
ext="tar.gz"
exe="parity"
case "$os" in
  Linux)
    case "$arch" in
      x86_64 | amd64) target="x86_64-unknown-linux-musl" ;;
      aarch64 | arm64) target="aarch64-unknown-linux-musl" ;;
      *) fail "no prebuilt binary for Linux on $arch" ;;
    esac ;;
  Darwin)
    case "$arch" in
      arm64 | aarch64) target="aarch64-apple-darwin" ;;
      x86_64) target="x86_64-apple-darwin" ;;
      *) fail "no prebuilt binary for macOS on $arch" ;;
    esac ;;
  MINGW* | MSYS* | CYGWIN*)
    case "$arch" in
      x86_64 | amd64) target="x86_64-pc-windows-msvc"; ext="zip"; exe="parity.exe" ;;
      *) fail "no prebuilt binary for Windows on $arch" ;;
    esac ;;
  *) fail "no prebuilt binary for $os" ;;
esac
asset="parity-$VERSION-$target.$ext"

have openssl || fail "openssl is needed to verify the release signature and was not found; install it and run again"
if have sha256sum; then sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif have shasum; then sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else fail "sha256sum or shasum is needed to verify the download and neither was found"
fi
if [ "$ext" = "zip" ]; then have unzip || fail "unzip was not found"; else have tar || fail "tar was not found"; fi

fetch() { # url, destination
  if have curl; then
    if [ "$insecure" = 1 ]; then curl --fail --silent --show-error --location --retry 2 -o "$2" "$1"
    else curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 2 -o "$2" "$1"
    fi
  elif have wget; then
    if [ "$insecure" = 1 ]; then wget -q -O "$2" "$1"; else wget -q --https-only -O "$2" "$1"; fi
  else
    fail "curl or wget is needed and neither was found"
  fi
}

tmp="$(mktemp -d 2>/dev/null || mktemp -d -t parity)"
trap 'rm -rf "$tmp"' EXIT INT TERM

say "Parity $VERSION for $target"
fetch "$BASE/SHA256SUMS" "$tmp/SHA256SUMS" || fail "could not download the checksums for version $VERSION from $BASE"
fetch "$BASE/SHA256SUMS.sig" "$tmp/SHA256SUMS.sig" || fail "could not download the signature of the checksums; refusing to install"

# 1. The checksum list is signed by a release key.
release_keys | awk -v dir="$tmp" '
  /-----BEGIN PUBLIC KEY-----/ { n += 1; file = dir "/key-" n ".pem" }
  file != "" { print > file }
  /-----END PUBLIC KEY-----/ { close(file); file = "" }'
signed=0
for key in "$tmp"/key-*.pem; do
  [ -f "$key" ] || continue
  if openssl dgst -sha256 -verify "$key" -signature "$tmp/SHA256SUMS.sig" "$tmp/SHA256SUMS" >/dev/null 2>&1; then
    signed=1
    break
  fi
done
[ "$signed" = 1 ] || fail "the checksums for version $VERSION are not signed by an x1991 Labs release key; refusing to install"

# 2. The archive is the one the signed list describes.
expected="$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS" | head -n 1)"
[ -n "$expected" ] || fail "version $VERSION has no build for $target"
fetch "$BASE/$asset" "$tmp/$asset" || fail "could not download $asset"
actual="$(sha256 "$tmp/$asset")"
[ "$actual" = "$expected" ] || fail "checksum mismatch for $asset (expected $expected, got $actual); refusing to install"

mkdir -p "$tmp/unpacked"
if [ "$ext" = "zip" ]; then unzip -q "$tmp/$asset" -d "$tmp/unpacked"; else tar -xzf "$tmp/$asset" -C "$tmp/unpacked"; fi
[ -f "$tmp/unpacked/$exe" ] || fail "$asset does not contain $exe"

mkdir -p "$INSTALL_DIR"
chmod 755 "$tmp/unpacked/$exe"
mv -f "$tmp/unpacked/$exe" "$INSTALL_DIR/$exe"

say "Verified: signed checksums, matching archive."
say "Installed $("$INSTALL_DIR/$exe" --version) to $INSTALL_DIR/$exe"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) say "Add it to your PATH:  export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
