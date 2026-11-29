#!/usr/bin/env bash
set -euo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
study=tests/recipe-transfer
export PATH="$HOME/.cargo/bin:$PATH"
parent=${1:-${TMPDIR:-/tmp}}
mkdir -p "$parent"
output=$(mktemp -d "$(cd "$parent" && pwd)/parity-recording-evaluation.XXXXXX")
scratch=$(mktemp -d "${TMPDIR:-/tmp}/parity-recording-build.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
printf 'Saving native study evidence in %s\n' "$output"
bash "$study/install.sh"
build_archived() {
  local revision=$1 label=$2
  mkdir "$scratch/$label"
  git archive "$revision" | tar -xf - -C "$scratch/$label"
  (cd "$scratch/$label" && CARGO_TARGET_DIR="$scratch/build-$label" cargo build --locked -p parity-cli)
}
incumbent=${PARITY_TRANSFER_INCUMBENT:-}
if [[ -z "$incumbent" ]]; then
  build_archived 0c7f6f4389ce50e8c4a664180943e916b7253509 incumbent
  incumbent="$scratch/build-incumbent/debug/parity"
fi
prior=${PARITY_TRANSFER_PRIOR:-}
if [[ -z "$prior" ]]; then
  build_archived d0bbc6258aea2b558b8a08efc4d64aba62116367 prior
  prior="$scratch/build-prior/debug/parity"
fi
replacement=${PARITY_TRANSFER_REPLACEMENT:-}
if [[ -z "$replacement" ]]; then
  CARGO_TARGET_DIR="$scratch/build-current" cargo build --locked -p parity-cli
  replacement="$scratch/build-current/debug/parity"
fi
node "$study/evaluate.mjs" incumbent "$incumbent" "$output/runs" pouch,typesense,mountebank,graph
node "$study/evaluate.mjs" prior-recipe "$prior" "$output/runs" pouch,typesense,mountebank,graph
node "$study/evaluate.mjs" replacement "$replacement" "$output/runs" pouch,typesense,mountebank
node "$study/evaluate.mjs" replacement "$replacement" "$output/without-schema" graph
node "$study/evaluate.mjs" replacement "$replacement" "$output/runs" graph native-schema
node "$study/evidence.mjs" "$output/runs" "$output/evidence"
node "$study/evidence.mjs" "$output/runs" "$output/evidence/graph" incumbent,prior-recipe,replacement graph
node "$study/evidence.mjs" "$output/without-schema" "$output/evidence/graph/without-schema" replacement graph
printf 'Summaries and request-level evidence are in %s/evidence\n' "$output"
