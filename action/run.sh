#!/usr/bin/env bash
# Runs `parity compare` and records the result. The job is failed by a later
# step so that the summary and the artifact are produced first.
set -uo pipefail

report_dir="${RUNNER_TEMP:-$PWD/.parity}/parity-report-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-${GITHUB_JOB:-job}"
mkdir -p "$report_dir"
echo "report_dir=$report_dir" >> "$GITHUB_OUTPUT"

args=(compare --ci --config "${PARITY_INPUT_CONFIG:-parity.yaml}"
  --output "$report_dir/report.json"
  --html "$report_dir/report.html"
  --junit "$report_dir/junit.xml"
  --outputs "$GITHUB_OUTPUT")

[[ -n "${GITHUB_STEP_SUMMARY:-}" ]]             && args+=(--summary "$GITHUB_STEP_SUMMARY")
[[ -n "${PARITY_INPUT_BASELINE:-}" ]]           && args+=(--baseline "$PARITY_INPUT_BASELINE")
[[ -n "${PARITY_INPUT_CANDIDATE:-}" ]]          && args+=(--candidate "$PARITY_INPUT_CANDIDATE")
[[ -n "${PARITY_INPUT_PULL_REQUEST:-}" ]]       && args+=(--pull-request "$PARITY_INPUT_PULL_REQUEST")
# An all-zero SHA is what GitHub reports for "no previous commit"; it is not a revision.
if [[ -n "${PARITY_INPUT_BASELINE_REVISION:-}" && ! "$PARITY_INPUT_BASELINE_REVISION" =~ ^0+$ ]]; then
  args+=(--baseline-revision "$PARITY_INPUT_BASELINE_REVISION")
fi
[[ -n "${PARITY_INPUT_CANDIDATE_REVISION:-}" ]] && args+=(--candidate-revision "$PARITY_INPUT_CANDIDATE_REVISION")

# Hosted upload is optional. Fork pull requests have no secrets, so an empty token is normal.
if [[ -n "${PARITY_TOKEN:-}" ]]; then
  echo "::add-mask::$PARITY_TOKEN"
  args+=(--upload)
else
  unset PARITY_TOKEN
fi

# Extra arguments are split like a shell would split them, but never evaluated.
# White space alone is no argument: GNU xargs runs its command once on empty input, which
# would hand Parity one empty argument.
if [[ "${PARITY_INPUT_ARGS:-}" =~ [^[:space:]] ]]; then
  # Text that cannot be split (a quote left open) stops here. Carrying on without the
  # arguments would run a different check from the one that was asked for, under its name.
  if ! printf '%s' "$PARITY_INPUT_ARGS" | xargs printf '%s\0' > /dev/null 2>&1; then
    echo '::error title=Parity::The `args` input could not be split into arguments (is a quote left open?). Nothing was run.'
    echo "exit_code=3" >> "$GITHUB_OUTPUT"
    echo "verdict=fail" >> "$GITHUB_OUTPUT"
    exit 0
  fi
  while IFS= read -r -d '' word; do
    args+=("$word")
  done < <(printf '%s' "$PARITY_INPUT_ARGS" | xargs printf '%s\0')
fi

"${PARITY_BIN:-parity}" "${args[@]}"
code=$?

# `--outputs` writes exit_code on a completed run; cover the case where Parity failed before that.
if ! grep -q '^exit_code=' "$GITHUB_OUTPUT" 2>/dev/null; then
  echo "exit_code=$code" >> "$GITHUB_OUTPUT"
  echo "verdict=fail" >> "$GITHUB_OUTPUT"
fi
exit 0
