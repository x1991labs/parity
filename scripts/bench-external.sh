#!/usr/bin/env bash
# Parity against software its authors did not write.
#
#   scripts/bench-external.sh [--repeats 20] [--keep]
#
# Starts third-party applications in local containers, two copies each, and does what a new
# user would: `parity init` (which looks for the API's own description), credentials where the
# application needs them, `parity import` of a few cURL commands where it has no description,
# then `parity compare`, repeatedly.
#
#   Gitea 1.22 x2      Go, Swagger 2 with 406 operations, token auth, pagination. Read-only.
#   Gitea 1.21 -> 1.22 The same, across a real release.
#   go-httpbin x2      Go, no description, Basic and bearer auth, endpoints that are random by design.
#   json-server x2     Node, no description, nested resources, pagination, writes.
#   json-server 0.17 -> 1.0 beta, a release with known breaking changes.
#
# Nothing outside this machine is contacted except the registries the images and the npm
# package come from. There are no seeded regressions here: for identical pairs the question
# is how often Parity reports a change that is not there and how much it actually exercises;
# for release pairs, what it reports is listed for a person to judge.
#
# Needs Docker with arm64 or amd64 images for: gitea/gitea, mccutchen/go-httpbin, node.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PARITY="${PARITY_BIN:-$ROOT/target/release/parity}"
REPEATS=20; KEEP=0
while [[ $# -gt 0 ]]; do case "$1" in --repeats) REPEATS="$2"; shift 2 ;; --keep) KEEP=1; shift ;; *) echo "unknown argument $1" >&2; exit 3 ;; esac; done
DNS="${PARITY_TEST_DOCKER_DNS:+--dns $PARITY_TEST_DOCKER_DNS}"
WORK="${PARITY_BENCH_DIR:-$HOME/.cache/parity-bench/run}"; rm -rf "$WORK"; mkdir -p "$WORK"
NAMES=(pbx-gitea-a pbx-gitea-b pbx-gitea-old pbx-hb-a pbx-hb-b pbx-js-a pbx-js-b pbx-js-new)
cleanup() { [[ "$KEEP" == 1 ]] || docker rm -f "${NAMES[@]}" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker rm -f "${NAMES[@]}" >/dev/null 2>&1 || true
wait_for() { for _ in $(seq 1 90); do curl -sf -o /dev/null "$1" && return 0; sleep 2; done; echo "$1 did not answer" >&2; exit 1; }

gitea() { # name, port, tag
  docker run -d --name "$1" -p "127.0.0.1:$2:3000" -e GITEA__security__INSTALL_LOCK=true -e GITEA__database__DB_TYPE=sqlite3 \
    -e "GITEA__server__ROOT_URL=http://127.0.0.1:$2/" -e GITEA__service__DISABLE_REGISTRATION=true -e GITEA__log__LEVEL=Warn "gitea/gitea:$3" >/dev/null
  wait_for "http://127.0.0.1:$2/api/v1/version"
  docker exec -u git "$1" gitea admin user create --username bench --password 'Bench-pass-12345' --email bench@example.test --admin --must-change-password=false >/dev/null
  docker exec -u git "$1" gitea admin user generate-access-token --username bench --token-name bench --scopes all --raw 2>/dev/null | tail -1
}
jsonserver() { # name, port, version
  mkdir -p "$WORK/data-$1"; cp "$ROOT/tests/external/jsonserver.db.json" "$WORK/data-$1/db.json"
  docker run -d $DNS --name "$1" -p "127.0.0.1:$2:3000" -v "$WORK/data-$1":/data -w /data node:22-alpine sh -c "npx -y json-server@$3 --host 0.0.0.0 --port 3000 db.json" >/dev/null
  wait_for "http://127.0.0.1:$2/posts"
}

echo "Starting containers…" >&2
export GITEA_A="$(gitea pbx-gitea-a 18711 1.22)" GITEA_B="$(gitea pbx-gitea-b 18712 1.22)" GITEA_OLD="$(gitea pbx-gitea-old 18713 1.21)"
docker run -d --name pbx-hb-a -p 127.0.0.1:18721:8080 mccutchen/go-httpbin >/dev/null
docker run -d --name pbx-hb-b -p 127.0.0.1:18722:8080 mccutchen/go-httpbin >/dev/null
wait_for http://127.0.0.1:18721/get; wait_for http://127.0.0.1:18722/get
jsonserver pbx-js-a 18731 0.17.4; jsonserver pbx-js-b 18732 0.17.4; jsonserver pbx-js-new 18733 1.0.0-beta.3

RESULTS="$WORK/results.jsonl"; : > "$RESULTS"
# target, description, baseline url, candidate url, repeats, setup function
measure() {
  local name="$1" what="$2" b="$3" c="$4" n="$5" setup="$6" dir="$WORK/$1"
  mkdir -p "$dir"; cd "$dir"
  local started; started=$(date +%s)
  "$PARITY" init --baseline "$b" --candidate "$c" > init.txt 2>&1 || true
  manual=0; commands="parity init"
  "$setup" "$b" "$c"
  commands="$commands; parity compare"
  local changed_runs=0
  for i in $(seq 1 "$n"); do
    "$PARITY" compare --quiet > "run-$i.txt" 2>&1 || true
    cp .parity/report.json "report-$i.json" 2>/dev/null || true
  done
  node - "$name" "$what" "$n" "$manual" "$commands" "$(( $(date +%s) - started ))" >> "$RESULTS" <<'NODE'
const fs = require('node:fs');
const [name, what, n, manual, commands, seconds] = process.argv.slice(2);
const reports = []; for (let i = 1; i <= Number(n); i++) { try { reports.push(JSON.parse(fs.readFileSync(`report-${i}.json`, 'utf8'))); } catch {} }
const first = reports[0];
const init = fs.readFileSync('init.txt', 'utf8');
const found = /Found the (.*?) description at \S+ \((\d+) operations\)/.exec(init);
const changedIn = {};
for (const r of reports) for (const s of r.scenarios) if (s.outcome === 'changed') changedIn[s.name] = (changedIn[s.name] ?? 0) + 1;
console.log(JSON.stringify({
  name, what, runs: reports.length, commands, manual_lines: Number(manual), seconds_total: Number(seconds),
  discovered: found ? `${found[1]}, ${found[2]} operations` : 'no description published',
  scenarios: first?.summary.total, matched: first?.summary.matched, inconclusive: first?.summary.inconclusive, changed_first_run: first?.summary.changed,
  runs_reporting_a_change: reports.filter((r) => r.summary.changed > 0).length, changed_scenarios: changedIn,
}));
NODE
  cd "$ROOT"
}
gitea_setup() {
  python3 - "$1" "$2" <<'PY'
import sys
b, c = sys.argv[1:]
s = open('parity.yaml').read()
tokens = {'18711': 'GITEA_A', '18712': 'GITEA_B', '18713': 'GITEA_OLD'}
for url in (b, c):
    s = s.replace(f"    url: {url}\n", f"    url: {url}\n    auth: {{ bearer: \"${{{tokens[url.rsplit(':', 1)[1]]}}}\" }}\n", 1)
s = s.replace("generation:\n", "generation:\n  methods: [GET]\n", 1)
open('parity.yaml', 'w').write(s)
PY
  manual=3
}
calls_setup() { # which calls file
  sed "s|BASE|${2#http://}|" "$ROOT/tests/external/$1.calls.sh" > calls.sh
  "$PARITY" import calls.sh > import.txt 2>&1
  manual=$(wc -l < calls.sh | tr -d ' '); commands="$commands; parity import calls.sh"
}
httpbin_setup() { calls_setup httpbin "$1"; }
jsonserver_setup() { calls_setup jsonserver "$1"; }

measure gitea-same "Gitea 1.22 against itself, read-only" http://127.0.0.1:18711 http://127.0.0.1:18712 "$REPEATS" gitea_setup
measure httpbin-same "go-httpbin against itself" http://127.0.0.1:18721 http://127.0.0.1:18722 "$REPEATS" httpbin_setup
measure jsonserver-same "json-server 0.17 against itself" http://127.0.0.1:18731 http://127.0.0.1:18732 "$REPEATS" jsonserver_setup
measure gitea-release "Gitea 1.21 against 1.22, read-only" http://127.0.0.1:18713 http://127.0.0.1:18711 1 gitea_setup
measure jsonserver-release "json-server 0.17 against 1.0 beta" http://127.0.0.1:18731 http://127.0.0.1:18733 1 jsonserver_setup

node - "$RESULTS" <<'NODE'
const rows = require('node:fs').readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l));
console.log('| Target | Description found | Commands · lines by hand | Scenarios | Unchanged: success / expected error / edge-case error / not exercised | Inconclusive | Runs reporting a change |');
console.log('|---|---|---|---:|---|---:|---|');
for (const r of rows) {
  const m = r.matched ?? {};
  console.log(`| ${r.what} | ${r.discovered} | ${r.commands.split(';').length} · ${r.manual_lines} | ${r.scenarios} | ${m.success} / ${m.expected_error} / ${m.unsettled_error ?? 0} / ${m.unexpected_error} | ${r.inconclusive} | ${r.runs_reporting_a_change} of ${r.runs}${r.runs === 1 ? ` (${r.changed_first_run} scenarios)` : ''} |`);
}
for (const r of rows.filter((r) => r.runs > 1 && r.runs_reporting_a_change > 0)) console.log(`\n${r.what}: reported as changed, by scenario: ${JSON.stringify(r.changed_scenarios)}`);
NODE
echo "Reports: $WORK" >&2
