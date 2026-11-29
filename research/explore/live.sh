#!/bin/sh
# Before and after on one of the three exposed applications of round 1 that were run with reads
# only, against a pair of identical local containers that are already running.
#
#     ./live.sh mailpit http://127.0.0.1:PORT_B http://127.0.0.1:PORT_C MAILPIT_PASSWORD=...
#     ./live.sh grocy   http://127.0.0.1:PORT_B http://127.0.0.1:PORT_C GROCY_KEY_BASELINE=... GROCY_KEY_CANDIDATE=...
#     ./live.sh ctfd    http://127.0.0.1:PORT_B http://127.0.0.1:PORT_C CTFD_TOKEN_BASELINE=... CTFD_TOKEN_CANDIDATE=...
#
# The description is the one the round 1 rig saved. The previous engine and the probe are run
# against the same pair, GET only, and read by the same ledger; the probe is repeated 20 times.
# The script accepts these three names and loopback addresses only. It is not to be pointed at
# an application of a held-out selection, and it cannot be by name.
#
# It starts no container. `node live.mjs` does that, with the images of round 1 pinned by
# digest, and then calls this script; PARITY_LIVE_PHASE=before or =after runs one engine only,
# so that the caller can look at the applications in between.
set -eu
cd "$(dirname "$0")"
APP="$1"; BASELINE="$2"; CANDIDATE="$3"; shift 3
case "$APP" in mailpit|grocy|ctfd) ;; *) echo "live.sh: only mailpit, grocy or ctfd" >&2; exit 2;; esac
for address in "$BASELINE" "$CANDIDATE"; do
  case "$address" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "live.sh: $address is not a loopback address" >&2; exit 2;; esac
done
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/parity-research-target}"
PREVIOUS="${PARITY_PREVIOUS_BIN:-../../target/release/parity}"
SAVED="${PARITY_ROUND1_CACHE:-$HOME/.cache/parity-bench/round1/acceptance-1}/$APP/openapi.json"
OUT="${PARITY_EXPLORE_OUT:-results}"
cargo build --release --offline
EXPLORE="$CARGO_TARGET_DIR/release/parity-explore"

DIR="$(mktemp -d)"
cp "$SAVED" "$DIR/openapi.json"
case "$APP" in
  mailpit) B='auth: { basic: { username: admin, password: "${MAILPIT_PASSWORD}" } }'; C="$B" ;;
  grocy)   B='auth: { header: { name: GROCY-API-KEY, value: "${GROCY_KEY_BASELINE}" } }'
           C='auth: { header: { name: GROCY-API-KEY, value: "${GROCY_KEY_CANDIDATE}" } }' ;;
  ctfd)    B='auth: { header: { name: Authorization, value: "Token ${CTFD_TOKEN_BASELINE}" } }
    headers: { Content-Type: application/json }'
           C='auth: { header: { name: Authorization, value: "Token ${CTFD_TOKEN_CANDIDATE}" } }
    headers: { Content-Type: application/json }' ;;
esac
cat > "$DIR/parity.yaml" <<YAML
version: 1
environments:
  baseline:
    url: $BASELINE
    $B
  candidate:
    url: $CANDIDATE
    $C
sources:
  - openapi: ./openapi.json
generation:
  methods: [GET]
  seed: 42
report:
  include_unchanged_bodies: true
YAML
ENVIRONMENT=""
for pair in "$@"; do ENVIRONMENT="$ENVIRONMENT --env $pair"; done
PHASE="${PARITY_LIVE_PHASE:-both}"
mkdir -p "$OUT"
if [ "$PHASE" != after ]; then
  # shellcheck disable=SC2086
  "$EXPLORE" before --dir "$DIR" --name "$APP" --bin "$PREVIOUS" --out "$OUT" $ENVIRONMENT | tee "$OUT/$APP-before.txt"
fi
if [ "$PHASE" != before ]; then
  # shellcheck disable=SC2086
  "$EXPLORE" after --dir "$DIR" --name "$APP" --out "$OUT" --repeats 20 --ladder $ENVIRONMENT | tee "$OUT/$APP-after.txt"
  "$EXPLORE" summary --out "$OUT"
fi
rm -rf "$DIR"
