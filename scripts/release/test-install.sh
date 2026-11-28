#!/usr/bin/env bash
# Installs Parity from a locally served release, on machines that have never seen this repository.
#
#   scripts/release/test-install.sh --linux-binary <musl binary for this machine's CPU> [--mac-binary target/release/parity]
#
# It signs a release with a throwaway key, serves it on localhost, and then
#   - installs on this Mac with an empty environment and the system's own tools (LibreSSL),
#   - installs in fresh Alpine and Debian containers and compares the packaged Shop API example,
#   - runs the PowerShell installer under PowerShell 7 in a container,
#   - runs the GitHub Action's install step the way a runner would,
#   - and checks that a modified archive, a modified checksum list, a missing signature and a
#     signature by another key are each refused, with nothing installed.
# Nothing is published and nothing outside a temporary directory is written.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' "$ROOT/Cargo.toml" | head -n 1)"
LINUX_BIN=""
MAC_BIN="$ROOT/target/release/parity"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --linux-binary) LINUX_BIN="$2"; shift 2 ;;
    --mac-binary) MAC_BIN="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 3 ;;
  esac
done

# Some Docker set-ups resolve names unreliably; PARITY_TEST_DOCKER_DNS=1.1.1.1 gives containers a resolver.
DNS="${PARITY_TEST_DOCKER_DNS:+--dns $PARITY_TEST_DOCKER_DNS}"
WORK="$(mktemp -d)"
PORT=18473
SERVER=""
cleanup() { [[ -n "$SERVER" ]] && kill "$SERVER" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

pass=0; fail=0
ok() { pass=$((pass + 1)); printf '  ok    %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf '  FAIL  %s\n' "$1"; [[ -n "${2:-}" ]] && printf '%s\n' "$2" | sed 's/^/        /'; }
expect_ok() { local name="$1"; shift; local out; if out="$("$@" 2>&1)"; then ok "$name"; else bad "$name" "$out"; fi; }
# The command must fail, say why, and leave no binary behind.
expect_refused() {
  local name="$1" why="$2" dir="$3"; shift 3
  local out
  if out="$("$@" 2>&1)"; then bad "$name (was not refused)" "$out"
  elif ! grep -q "$why" <<<"$out"; then bad "$name (refused for another reason)" "$out"
  elif [[ -e "$dir/parity" ]]; then bad "$name (a binary was installed anyway)"
  else ok "$name"
  fi
}

case "$(uname -m)" in arm64 | aarch64) cpu=aarch64 ;; *) cpu=x86_64 ;; esac
ASSETS="$WORK/assets"; mkdir -p "$ASSETS"
package() { # binary, target
  local dir="$WORK/pkg-$2"; mkdir -p "$dir"; cp "$1" "$dir/parity"; chmod 755 "$dir/parity"
  tar -czf "$ASSETS/parity-$VERSION-$2.tar.gz" -C "$dir" parity
}
[[ -x "$MAC_BIN" ]] && [[ "$(uname -s)" == Darwin ]] && package "$MAC_BIN" "$cpu-apple-darwin"
[[ -n "$LINUX_BIN" ]] && package "$LINUX_BIN" "$cpu-unknown-linux-musl"

openssl ecparam -name prime256v1 -genkey -noout -out "$WORK/test.key" 2>/dev/null
openssl ec -in "$WORK/test.key" -pubout -out "$WORK/test.pub" 2>/dev/null
openssl ecparam -name prime256v1 -genkey -noout -out "$WORK/other.key" 2>/dev/null
openssl ec -in "$WORK/other.key" -pubout -out "$WORK/other.pub" 2>/dev/null

echo "Release $VERSION, signed with a throwaway key"
node "$ROOT/scripts/release/checksums.mjs" "$ASSETS" --version "$VERSION" --key "$WORK/test.key"
node "$ROOT/scripts/release/checksums.mjs" verify "$ASSETS" --key "$WORK/test.pub"
node "$ROOT/scripts/release/stage.mjs" --version "$VERSION" --assets "$ASSETS" --out "$WORK/stage" --test-key "$WORK/test.pub" | sed 's/^/  /'
STAGE="$WORK/stage/v$VERSION"
[[ -f "$STAGE/NOT-PUBLISHABLE.txt" ]] && ok "a tree signed with a test key is marked not publishable" || bad "test tree was not marked"

# Tampered copies of the release, each served from its own directory.
SERVE="$WORK/serve"; mkdir -p "$SERVE"
cp -R "$STAGE/assets" "$SERVE/good"
for variant in archive sums nosig otherkey; do cp -R "$STAGE/assets" "$SERVE/$variant"; done
for f in "$SERVE"/archive/parity-*.tar.gz; do printf 'x' >> "$f"; done
sed -i.bak 's/^\(.\)/0\1/; s/^0\(.\{64\}\)./\1/' "$SERVE/sums/SHA256SUMS" && rm "$SERVE/sums/SHA256SUMS.bak"
rm "$SERVE/nosig/SHA256SUMS.sig"
node -e '
  const { sign, createPrivateKey } = require("node:crypto"); const fs = require("node:fs");
  const [dir, key] = process.argv.slice(1);
  fs.writeFileSync(dir + "/SHA256SUMS.sig", sign("sha256", fs.readFileSync(dir + "/SHA256SUMS"), createPrivateKey(fs.readFileSync(key))));
' "$SERVE/otherkey" "$WORK/other.key"
cp "$STAGE/downloads/install.sh" "$STAGE/downloads/install.ps1" "$SERVE/"
cp "$ROOT/apps/web/public/downloads/parity-shop-api-example-0.1.0.tar.gz" "$SERVE/shop.tar.gz"

(cd "$SERVE" && exec python3 -m http.server "$PORT" --bind 0.0.0.0 >/dev/null 2>&1) &
SERVER=$!
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$PORT/install.sh" >/dev/null 2>&1 && break; sleep 0.1; done

if [[ -f "$ASSETS/parity-$VERSION-$cpu-apple-darwin.tar.gz" ]]; then
  echo "macOS, empty environment, system tools ($(/usr/bin/openssl version))"
  clean() { env -i HOME="$1" PATH=/usr/bin:/bin PARITY_DOWNLOAD_BASE="http://127.0.0.1:$PORT/$2" sh "$SERVE/install.sh"; }
  mkdir -p "$WORK/home-good"
  expect_ok "installs and runs" clean "$WORK/home-good" good
  [[ "$("$WORK/home-good/.local/bin/parity" --version 2>/dev/null)" == "parity $VERSION" ]] && ok "the installed binary reports $VERSION" || bad "installed binary did not run"
  for case in "archive:checksum mismatch" "sums:not signed by" "nosig:could not download the signature" "otherkey:not signed by"; do
    mkdir -p "$WORK/home-${case%%:*}"
    expect_refused "refuses: ${case%%:*}" "${case#*:}" "$WORK/home-${case%%:*}/.local/bin" clean "$WORK/home-${case%%:*}" "${case%%:*}"
  done
  expect_refused "refuses a plain-HTTP download from another host" "must be an https" "$WORK/none" env -i HOME="$WORK/none" PATH=/usr/bin:/bin PARITY_DOWNLOAD_BASE="http://example.com/x" sh "$SERVE/install.sh"
  expect_refused "an unstaged installer refuses to run" "not prepared for a release" "$WORK/none" env -i HOME="$WORK/none" PATH=/usr/bin:/bin sh "$ROOT/distribution/install.sh"

  echo "GitHub Action install step"
  out="$WORK/gh-output"; : > "$out"
  expect_ok "installs the pinned version and reports the binary" env -i HOME="$WORK/home-action" PATH=/usr/bin:/bin RUNNER_TEMP="$WORK/runner" GITHUB_OUTPUT="$out" PARITY_INPUT_VERSION=pinned PARITY_ACTION_PATH="$STAGE/public-repo" PARITY_DOWNLOAD_BASE="http://127.0.0.1:$PORT/good" bash "$STAGE/public-repo/install.sh"
  grep -q "^bin=$WORK/runner/parity-bin/parity$" "$out" && ok "the step output names the installed binary" || bad "step output" "$(cat "$out")"
  expect_refused "the action refuses 'latest'" "exact version" "$WORK/none" env -i HOME="$WORK/h" PATH=/usr/bin:/bin RUNNER_TEMP="$WORK/r2" GITHUB_OUTPUT="$out" PARITY_INPUT_VERSION=latest PARITY_ACTION_PATH="$STAGE/public-repo" bash "$STAGE/public-repo/install.sh"
  expect_refused "the action refuses a tampered release" "could not be installed and verified" "$WORK/r3/parity-bin" env -i HOME="$WORK/h" PATH=/usr/bin:/bin RUNNER_TEMP="$WORK/r3" GITHUB_OUTPUT="$out" PARITY_INPUT_VERSION=pinned PARITY_ACTION_PATH="$STAGE/public-repo" PARITY_DOWNLOAD_BASE="http://127.0.0.1:$PORT/archive" bash "$STAGE/public-repo/install.sh"
fi

if [[ -n "$LINUX_BIN" ]] && command -v docker >/dev/null 2>&1; then
  HOSTBASE="http://host.docker.internal:$PORT"
  in_container() { # image, setup, variant
    docker run --rm $DNS --add-host host.docker.internal:host-gateway -e PARITY_DOWNLOAD_BASE="$HOSTBASE/$3" "$1" sh -c "$2 && wget -q -O /tmp/install.sh $HOSTBASE/install.sh && sh /tmp/install.sh && \$HOME/.local/bin/parity --version"
  }
  echo "Alpine (musl), fresh container"
  expect_ok "installs and runs" in_container alpine:3 "apk add --no-cache openssl >/dev/null" good
  expect_refused "refuses a modified archive" "checksum mismatch" /nonexistent in_container alpine:3 "apk add --no-cache openssl >/dev/null" archive
  expect_refused "refuses a modified checksum list" "not signed by" /nonexistent in_container alpine:3 "apk add --no-cache openssl >/dev/null" sums
  expect_refused "refuses without openssl rather than skipping the check" "openssl is needed" /nonexistent in_container alpine:3 "true" good

  echo "Debian (glibc), fresh container"
  expect_ok "installs and runs" in_container debian:stable-slim "apt-get update -qq >/dev/null && apt-get install -y -qq wget openssl ca-certificates >/dev/null" good

  echo "A first comparison in a fresh container: install, unpack the public example, compare"
  compare='
    apk add --no-cache openssl curl >/dev/null
    curl -fsS '"$HOSTBASE"'/install.sh | sh >/dev/null
    export PATH="$HOME/.local/bin:$PATH"
    mkdir /work && cd /work && curl -fsS '"$HOSTBASE"'/shop.tar.gz | tar -xz --strip-components=1
    node server.mjs --variant baseline --port 8080 --quiet & node server.mjs --variant baseline --port 8081 --quiet & sleep 1
    parity compare --quiet >/dev/null; same=$?
    kill %2; node server.mjs --variant candidate --port 8081 --quiet & sleep 1
    parity compare --quiet > /tmp/out.txt; changed=$?
    echo "identical=$same regressions=$changed"; grep -c "✗" /tmp/out.txt
    [ "$same" = 0 ] && [ "$changed" = 1 ]'
  expect_ok "identical versions pass (exit 0) and the seeded regressions fail (exit 1)" docker run --rm $DNS --add-host host.docker.internal:host-gateway -e PARITY_DOWNLOAD_BASE="$HOSTBASE/good" node:22-alpine sh -c "$compare"

  echo "PowerShell 7 (Linux container; not Windows)"
  ps() { docker run --rm $DNS --add-host host.docker.internal:host-gateway -e PARITY_DOWNLOAD_BASE="$HOSTBASE/$1" -e PARITY_INSTALL_DIR=/tmp/parity "${PARITY_TEST_PWSH_IMAGE:-mcr.microsoft.com/dotnet/sdk:9.0}" pwsh -NoProfile -Command "Invoke-WebRequest -UseBasicParsing $HOSTBASE/install.ps1 -OutFile /tmp/install.ps1; & /tmp/install.ps1"; }
  expect_ok "verifies the signature and installs" ps good
  expect_refused "refuses a modified archive" "checksum mismatch" /nonexistent ps archive
  expect_refused "refuses a modified checksum list" "not signed by" /nonexistent ps sums
  expect_refused "refuses a signature by another key" "not signed by" /nonexistent ps otherkey
  expect_refused "refuses a missing signature" "could not download the signature" /nonexistent ps nosig
fi

echo
echo "$pass passed, $fail failed"
[[ "$fail" == 0 ]]
