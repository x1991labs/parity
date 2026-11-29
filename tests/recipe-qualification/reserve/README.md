# Second transfer cohort

Use the top-level Python harness with `--cohort 2`. Install Node.js, Python 3.12, Node-RED 4.0.9 and Grafana OSS 10.4.19. The recorded binary qualification used the macOS arm64 Grafana distribution and loopback HTTP. Both upstream services persist their own data. The judge reads the stored Node-RED flow file and the Grafana SQLite database. Candidate fault injection transforms a selected write request before it reaches the native service. All observed responses come from that service.

```sh
q=tests/recipe-qualification
out=$(mktemp -d)
export PARITY_RESERVE_TOOLS="$out/tools"
mkdir -p "$PARITY_RESERVE_TOOLS"
gzip -dc "$q/reserve/npm-lock.json.gz" > "$PARITY_RESERVE_TOOLS/package-lock.json"
printf '%s\n' '{"private":true,"dependencies":{"node-red":"4.0.9"}}' > "$PARITY_RESERVE_TOOLS/package.json"
npm ci --prefix "$PARITY_RESERVE_TOOLS" --ignore-scripts --no-audit --no-fund
curl -fsSL https://dl.grafana.com/oss/release/grafana-10.4.19.darwin-arm64.tar.gz -o "$out/grafana.tgz"
printf '%s  %s\n' bc304273b92a2d994ab6e56b0500d9980d296ac61608b59df58768055a653a74 "$out/grafana.tgz" | shasum -a 256 -c
tar -xzf "$out/grafana.tgz" -C "$PARITY_RESERVE_TOOLS"
export PYTHONDONTWRITEBYTECODE=1
python3 "$q/control.py" "$out" --cohort 2
python3 "$q/evaluate.py" incumbent "$INCUMBENT" "$out" --cohort 2 --recordings "$q/reserve/evidence/recordings"
python3 "$q/evaluate.py" slice "$SLICE" "$out" --cohort 2 --recordings "$q/reserve/evidence/recordings"
python3 "$q/evaluate.py" replacement "$REPLACEMENT" "$out" --cohort 2 --recordings "$q/reserve/evidence/recordings"
python3 "$q/score.py" "$out" "$out/measurements.json" --cohort 2 --require-all
```

The input journeys follow the released [Node-RED flow API](https://nodered.org/docs/api/admin/methods/) and [Grafana folder API](https://grafana.com/docs/grafana/v10.4/developers/http_api/folder/). Only inert comment nodes enter the Node-RED session. The Grafana diagnostic independently resends an obsolete folder version and requires HTTP 412 with unchanged database state. It is separate from the four persistence faults.

## First-contact result

Frozen revision `00fd50840fa9e29b221cdfd783f60cd3c147935b` verified neither recorded end-to-end workflow under its original allocation contract. Node-RED supplied its tab ID in both the top-level flow and a nested node's ownership field. The planner refused the trace before execution in 7.3 ms. Grafana accepted the engine's explicitly supplied fixture UID. Both sides completed the rename on the correct folder in all 20 clean comparisons, and both persistence faults produced correct title differences, but the native allocation step was unexercised on every pair. Learning took 145.1 ms, with median paired replay of 195.6 ms and 23 HTTP calls. The strict scores are 0/2 workflows, 0/40 completed clean pairs, and 0/4 qualified faults. Separated business-transition evidence is 20 quiet and verified Grafana renames and two matched title faults under the narrower client-selected ID contract.

The incumbent reached the native Node-RED update but discarded the repeated final GET during import. Both applied faults passed. It reported changed on all 20 identical Grafana controls. The two reference services completed the goals and activated each seeded fault. The [measurements](evidence/measurements.json) include both native snapshots, all frozen digests and the negative controls. No inference service was used.
