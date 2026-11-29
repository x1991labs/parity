#!/bin/sh
# Every measurement of EX-1 that needs no container: round 1 restated from its saved reports,
# the synthetic suite, and the repository's fixtures on the loopback address. The raw output of
# each step is written beside the JSON it produces.
#
#     PARITY_PREVIOUS_BIN=/path/to/the/previous/engine/parity ./measure.sh [results]
#
# PARITY_PREVIOUS_CHECKOUT names the checkout that binary was built in, where it is not two
# directories above it; it is only read, for the record.
#
# It starts servers only inside its own processes and stops them when each step ends.
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/parity-research-target}"
PREVIOUS="${PARITY_PREVIOUS_BIN:-../../target/release/parity}"
CHECKOUT="${PARITY_PREVIOUS_CHECKOUT:-$(dirname "$PREVIOUS")/../..}"
OUT="${1:-results}"
mkdir -p "$OUT"

cargo build --release --offline
EXPLORE="$CARGO_TARGET_DIR/release/parity-explore"

{
  echo "date (UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "previous engine binary: $PREVIOUS"
  echo "sha256: $(shasum -a 256 "$PREVIOUS" | cut -d' ' -f1)"
  echo "version: $("$PREVIOUS" --version)"
  echo "last commit under crates/ of the checkout it was built in ($CHECKOUT): $(git -C "$CHECKOUT" log -1 --format=%h -- crates/ 2>/dev/null || echo 'not a checkout')"
  echo "this package at: $(git log -1 --format=%h) (plus uncommitted changes: $(git status --short . | wc -l | tr -d ' ') files)"
  echo "last commit under crates/ here: $(git log -1 --format=%h -- ../../crates/)"
  echo "rustc: $(rustc --version)"
  echo "node: $(node --version)"
} > "$OUT/provenance.txt"

"$EXPLORE" table --out "$OUT" > "$OUT/round1-restated.txt"
"$EXPLORE" nominate --out "$OUT" > "$OUT/the-25-nominated.txt"
"$EXPLORE" before --suite --bin "$PREVIOUS" --out "$OUT" > "$OUT/suite-before.txt"
"$EXPLORE" after --suite --out "$OUT" > "$OUT/suite-after.txt"
node measure.mjs --bin "$PREVIOUS" --explore "$EXPLORE" --out "$OUT" > "$OUT/fixtures.txt"
"$EXPLORE" summary --out "$OUT" > "$OUT/summary.txt"
cat "$OUT/summary.txt"
