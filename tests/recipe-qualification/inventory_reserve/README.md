# Native inventory transfer reserve

Use an isolated tools directory and the [preregistered protocol](PROTOCOL.md). The loopback-only services and external checker use only Python's standard library and the downloaded upstream binaries. SHA-256 values below identify the macOS arm64 release archives used for this qualification. Alertmanager's unfiltered silence list returns all recorded silences. Qdrant's scroll response supplies a null continuation on its final page. The data owner declares each operation explicitly. [Alertmanager 0.28.1 API](https://github.com/prometheus/alertmanager/blob/v0.28.1/api/v2/openapi.yaml) · [Qdrant scroll API](https://api.qdrant.tech/v-1-13-x/api-reference/points/scroll-points)

```sh
q=tests/recipe-qualification
out=$(mktemp -d)
export PARITY_RESERVE_TOOLS="$out/tools"
mkdir -p "$PARITY_RESERVE_TOOLS/qdrant-ref"
curl -fsSL https://github.com/prometheus/alertmanager/releases/download/v0.28.1/alertmanager-0.28.1.darwin-arm64.tar.gz -o "$out/am.tgz"
curl -fsSL https://github.com/qdrant/qdrant/releases/download/v1.13.6/qdrant-aarch64-apple-darwin.tar.gz -o "$out/qdrant.tgz"
printf '%s  %s\n' 6ad077f9de99fe96843a68313f19dd2dbc1e8929135293e48bb10824bd6b4df4 "$out/am.tgz" | shasum -a 256 -c
printf '%s  %s\n' e706cea3a2fffe03549f7b9fd202a769ca31dad73f3c57cdf1ae42d538b43f86 "$out/qdrant.tgz" | shasum -a 256 -c
tar -xzf "$out/am.tgz" -C "$PARITY_RESERVE_TOOLS"
tar -xzf "$out/qdrant.tgz" -C "$PARITY_RESERVE_TOOLS/qdrant-ref"
export PYTHONDONTWRITEBYTECODE=1
python3 "$q/control.py" "$out" --cohort 3
python3 "$q/evaluate.py" incumbent "$INCUMBENT" "$out" --cohort 3 --recordings "$q/inventory_reserve/evidence/recordings"
python3 "$q/evaluate.py" replacement "$REPLACEMENT" "$out/har" --cohort 3 --recordings "$q/inventory_reserve/evidence/recordings"
python3 "$q/evaluate.py" replacement "$REPLACEMENT" "$out/inventory" --cohort 3 --recordings "$q/inventory_reserve/evidence/recordings" --contexts "$q/inventory_reserve/contexts"
```

A separate instance with its own new storage directory serves each side of every pair. The external checker reads the native list/scroll response directly, bypassing the candidate adapter. Reference controls also restart the released service against the same persisted data and recheck every state. Alertmanager may create a second silence when an update changes the original matcher. The original matching silence then retains its old comment, while the updated matcher belongs to a different identity.

## First-contact result

The frozen `00fd50840fa9e29b221cdfd783f60cd3c147935b` binary planned neither workflow. Alertmanager uses one POST for creation and modification and a separate singular item GET. Qdrant's PUT requests upsert a point identified in the submitted batch, while the acknowledgment identifies the write operation. Each original HAR included positive business readbacks. Both HAR-only and owner-declared inventory arms separately scored 0/2 verified workflows, 0/40 verified clean pairs, and 0/4 qualified faults. There were zero service calls during failed initial learning and no candidate comparisons. Refusals took 8.1 to 12.3 ms. False-positive rate, verdict stability and qualified fault detection on exercised workflows remain unmeasured. All four faults activated and persisted on independent reference clients. The incumbent reached each seeded write but lacked a qualifying passing workflow. It emitted changed on all 20 identical Qdrant pairs and was quiet on 19 of 20 Alertmanager pairs. No inference service was used.

The three populations are recorded separately in the [incumbent scores](evidence/measurements-incumbent.json), [HAR-only scores](evidence/har/measurements.json), and [declared-inventory scores](evidence/inventory/measurements.json).
