#!/usr/bin/env bash
# Resolves the `parity` binary: an explicit path, or a verified download of a pinned release.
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

# The version is pinned by the action itself: `uses: …@v1.2.3` runs the binary that release was
# tested with, not whatever is newest today. `version` overrides it with another exact version.
here="${PARITY_ACTION_PATH:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
version="${PARITY_INPUT_VERSION:-}"
if [[ -z "$version" || "$version" == "pinned" ]]; then
  if [[ ! -f "$here/VERSION" ]]; then
    echo "::error title=Parity::This copy of the action is not a release (no VERSION file). Pass parity-path."
    exit 3
  fi
  version="$(tr -d '[:space:]' < "$here/VERSION")"
fi
version="${version#v}"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.]+)?$ ]]; then
  echo "::error title=Parity::version must be an exact version such as 1.2.3 (got '$version'). 'latest' is not accepted: a check that changes its own tool between runs is not reproducible."
  exit 3
fi

dest="${RUNNER_TEMP:-/tmp}/parity-bin"
# The installer verifies the signed checksums and the archive, and installs nothing if either fails.
if ! PARITY_VERSION="$version" PARITY_INSTALL_DIR="$dest" sh "$here/scripts/install.sh"; then
  echo "::error title=Parity::Parity $version could not be installed and verified. Nothing was run."
  exit 3
fi
bin="$dest/parity"
[[ -f "$dest/parity.exe" ]] && bin="$dest/parity.exe"
echo "bin=$bin" >> "$GITHUB_OUTPUT"
