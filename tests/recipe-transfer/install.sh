#!/usr/bin/env bash
set -euo pipefail
if [[ "$(uname -s)-$(uname -m)" != "Darwin-arm64" ]]; then
  echo "The pinned Typesense executable requires macOS on Apple silicon." >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
tools=${PARITY_TRANSFER_TOOLS:-"$HOME/.cache/parity-transfer/native-tools"}
mkdir -p "$tools"
cp "$here/package.json" "$tools/package.json"
gzip -dc "$here/package-lock.json.gz" > "$tools/package-lock.json"
(cd "$tools" && npm ci --ignore-scripts --no-audit --no-fund)
archive=$(mktemp)
trap 'rm -f -- "$archive"' EXIT
curl -fsSL --retry 2 https://dl.typesense.org/releases/30.2/typesense-server-30.2-darwin-arm64.tar.gz -o "$archive"
echo "7d8d6d0c33930ad20ea23dd184250547b16615944be891b2078e8a075152fa7e  $archive" | shasum -a 256 -c -
tar -xzf "$archive" -C "$tools" typesense-server
echo "086d498fbf0afb45091f4e28b50e803a3633daac506388a5f71e5ed90407c91f  $tools/typesense-server" | shasum -a 256 -c -
