#!/bin/bash
# Writes COMPARISON.md from the kept results. Run from the root of the checkout.
set -eu
D=tests/acceptance/regression-round-1-apps
columns=("round 1 (95de69f)=tests/acceptance/round-1/results-303d750.json=tests/acceptance/round-1/reports")
# In the order the engines were made.
for rev in 781b38c d6f55f4 36d52d6; do
  dir="$D/$rev/"
  results=$(ls "$dir"results-*.json 2>/dev/null | head -1 || true)
  [ -n "$results" ] && columns+=("$rev=$results=${dir}reports")
done
{
  echo "This compares regression checks on applications that have already met the engine with the round that exposed them: a before-and-after comparison, never independent validation."
  echo
  echo "# Round 1 and the later engines, side by side"
  echo
  echo "Written by \`compare.sh\` (\`compare.mjs\`) from the results and the kept reports; nothing is measured here. How the fault draws are rebuilt and checked is in \`README.md\`."
  echo
  node "$D/compare.mjs" "${columns[@]}"
} > "$D/COMPARISON.md"
