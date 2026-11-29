# Post-exposure transfer measurements

The first-contact result and protocol are under the parent qualification directory. These trials followed disclosure of the two failed workflows.

| Input to the carrier preview | Verified native workflows | Verified clean pairs | Qualified faults |
| --- | ---: | ---: | ---: |
| Original HAR only | 0/2 | 0/40 | 0/4 |
| Same HAR with one native read-only inventory declaration | 2/2 | 40/40 | 4/4 |

Each declared view identifies a native read-only inventory operation, the item identity field, and the evidence that the page is complete. Datasette must return a null continuation and mark the result untruncated. MLflow uses an HTTP POST for its read-only search and omits its continuation token on its final page. Both conditional proofs keep the original server-generated identities. The engine performed no candidate mutation when the baseline failed and returned inconclusive when the final item endpoint showed another subject. Across the 44 comparable runs, the requests sent the correct identity to each write. Auxiliary GETs intentionally use other addresses to verify that the item endpoint distinguishes different subjects.

The [raw-input runs](carriers-preview-1/har/measurements.json) and [inventory runs](carriers-preview-1/inventory/measurements.json) have different onboarding inputs. The six inventory negative controls use the same native services and are stored in the compressed inventory-negatives file. An incomplete page before creation withholds it. A page which becomes incomplete after creation withholds the update. A missing pointer does not satisfy a declaration requiring JSON null.

```sh
q=tests/recipe-qualification
out=$(mktemp -d)
py=/path/to/pinned/venv/bin/python
export PYTHONDONTWRITEBYTECODE=1
"$py" "$q/evaluate.py" replacement "$REPLACEMENT" "$out/har" --recordings "$q/evidence/recordings"
"$py" "$q/evaluate.py" replacement "$REPLACEMENT" "$out/inventory" --recordings "$q/evidence/recordings" --contexts "$q/contexts"
"$py" "$q/score.py" "$out/har" "$out/har/measurements.json"
"$py" "$q/score.py" "$out/inventory" "$out/inventory/measurements.json"
"$py" "$q/inventory_checks.py" "$REPLACEMENT" "$out/inventory-negatives.json.gz"
node "$q/carriers.mjs" "$REPLACEMENT" "$out/public-carriers.json"
```
