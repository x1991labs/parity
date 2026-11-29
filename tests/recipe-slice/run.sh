#!/usr/bin/env bash
set -euo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
if [[ "$(uname -s)-$(uname -m)" != "Darwin-arm64" ]]; then
  echo "The pinned native fixture requires macOS on Apple silicon." >&2
  exit 2
fi
export PATH="$HOME/.cargo/bin:$PATH"
parent=${1:-${TMPDIR:-/tmp}}
mkdir -p "$parent"
output=$(mktemp -d "$(cd "$parent" && pwd)/parity-recipe-eval.XXXXXX")
scratch=$(mktemp -d "${TMPDIR:-/tmp}/parity-recipe-build.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
echo "Saving evaluation records in $output"
baseline=0c7f6f4389ce50e8c4a664180943e916b7253509
study=3683bd2f3e2604d65686d7c418e2e93bec8110f8
for revision in "$baseline" "$study"; do
  if ! git cat-file -e "$revision^{commit}"; then
    git fetch --no-tags origin "$revision"
  fi
done
if [[ -z "${PARITY_POCKETBASE_BIN:-}" ]]; then
  curl -fsSL --retry 2 https://github.com/pocketbase/pocketbase/releases/download/v0.39.9/pocketbase_0.39.9_darwin_arm64.zip -o "$scratch/pb.zip"
  (cd "$scratch" && echo 'bf12c774649be417345b6d60e97361ea0bf2ab167b442b0ecd8cd39c6b0f5835  pb.zip' | shasum -a 256 -c - && unzip -q pb.zip pocketbase)
  export PARITY_POCKETBASE_BIN="$scratch/pocketbase"
fi

mkdir "$scratch/main"
git archive "$baseline" | tar -xf - -C "$scratch/main"
(cd "$scratch/main" && CARGO_TARGET_DIR="$scratch/old" cargo build --locked -p parity-cli)
old="$scratch/old/debug/parity"
node tests/differential/run.mjs --old "$old" --new "$old" --seed 20261129 --cases 12 --runs 5 --jobs 1 --json "$output/identical-binary.json" > "$output/identical-binary.log"
node tests/recipe-slice/evaluate.mjs generated "$old" "$output/generated.json"
node tests/recipe-slice/evaluate.mjs authored "$old" "$output/authored.json"

CARGO_TARGET_DIR="$scratch/new" cargo build --locked -p parity-cli
new="$scratch/new/debug/parity"
node tests/recipe-slice/evaluate.mjs recipe "$new" "$output/recipe.json"
node tests/recipe-slice/transfer.mjs "$new" "$output/transfer.json"
node tests/differential/run.mjs --old "$old" --new "$new" --seed 20261129 --cases 12 --runs 5 --jobs 1 --json "$output/compat.json" > "$output/compat.log"
node tests/recipe-slice/evidence.mjs "$output" "$output/evidence"
echo "Measurements, a frozen recipe and a sample report are in $output/evidence"
