#!/usr/bin/env bash
# Resolves the `parity` binary: an explicit path, or a verified release download.
set -euo pipefail

if [[ -n "${PARITY_INPUT_PATH:-}" ]]; then
  if [[ ! -x "$PARITY_INPUT_PATH" ]]; then
    echo "::error title=Parity::parity-path '$PARITY_INPUT_PATH' is not an executable file."
    exit 3
  fi
  bin="$(cd "$(dirname "$PARITY_INPUT_PATH")" && pwd)/$(basename "$PARITY_INPUT_PATH")"
  echo "bin=$bin" >> "$GITHUB_OUTPUT"
  "$bin" --version
  exit 0
fi

version="${PARITY_INPUT_VERSION:-latest}"
if [[ ! "$version" =~ ^(latest|v[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.]+)?)$ ]]; then
  echo "::error title=Parity::version must be 'latest' or look like v1.2.3 (got '$version')."
  exit 3
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  target="x86_64-unknown-linux-gnu" ;;
  Linux-aarch64) target="aarch64-unknown-linux-gnu" ;;
  Darwin-arm64)  target="aarch64-apple-darwin" ;;
  Darwin-x86_64) target="x86_64-apple-darwin" ;;
  *) echo "::error title=Parity::No prebuilt binary for $(uname -s)-$(uname -m). Build from source and pass parity-path."; exit 3 ;;
esac

repo="x1991labs/parity"
if [[ "$version" == "latest" ]]; then
  base="https://github.com/$repo/releases/latest/download"
else
  base="https://github.com/$repo/releases/download/$version"
fi
archive="parity-$target.tar.gz"
dest="${RUNNER_TEMP:-/tmp}/parity-bin"
mkdir -p "$dest"

curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 -o "$dest/$archive" "$base/$archive"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 -o "$dest/checksums.txt" "$base/checksums.txt"

# Refuse to run a binary whose checksum is missing or wrong.
expected="$(grep " $archive\$" "$dest/checksums.txt" | awk '{print $1}' || true)"
if [[ -z "$expected" ]]; then
  echo "::error title=Parity::No checksum published for $archive."
  exit 3
fi
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$dest/$archive" | awk '{print $1}')"
else
  actual="$(shasum -a 256 "$dest/$archive" | awk '{print $1}')"
fi
if [[ "$expected" != "$actual" ]]; then
  echo "::error title=Parity::Checksum mismatch for $archive."
  exit 3
fi

tar -xzf "$dest/$archive" -C "$dest"
chmod +x "$dest/parity"
echo "bin=$dest/parity" >> "$GITHUB_OUTPUT"
"$dest/parity" --version
