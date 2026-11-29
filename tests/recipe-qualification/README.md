# Independent transfer qualification

The [preregistered protocol](PROTOCOL.md) fixes the native applications, ordinary journeys, controls, faults and scoring criteria. The harness starts the installed upstream services on loopback, observes their HTTP requests, and queries their real SQLite databases after each run. No external service or credentials are required. The native endpoints are described in the [Datasette write API](https://docs.datasette.io/en/1.0a19/json_api.html) and [MLflow tracking API](https://mlflow.org/docs/2.22.2/api_reference/rest-api.html).

## Frozen result

The first-contact engine at `3a848c16624b155e2e15adf2b95ba04571266b47` rejected both recordings without making an HTTP request. Each contained a successful create, item read, update and item read. Datasette uses an insert operation, a filename suffix on its item route and a separate update action. MLflow sends the lookup key in a query and the update target in a JSON body. The planner reported that the journeys needed item GETs before and after the change. That diagnosis did not identify the actual route-binding limitation.

| Cohort 1 metric | Incumbent | PocketBase slice | Frozen recording engine |
| --- | ---: | ---: | ---: |
| Verified application workflows | 0/2 | 0/2 | 0/2 |
| Successful paired create, item read and update operation types | 2/6 | 0/6 | 0/6 |
| Executed clean comparisons | 40/40 | 0/40 | 0/40 |
| Verified clean completions | 0/40 | 0/40 | 0/40 |
| Clean comparisons reported changed | 40/40 executed | No comparisons | No comparisons |
| Qualified seeded detections | 0/4 | 0/4 | 0/4 |
| Independently applied faults during engine replay | 0/4 | 0/4 | 0/4 |

All four independently planted faults altered native persistence under the reference client. The incumbent created the intended row on both sides, then used the identifier from the original recording for its subsequent requests. Its 20 clean replays per application used a median eight API requests per pair, with median CLI elapsed times of 19.8 ms on Datasette and 24.3 ms on MLflow. The recording engine returned exit 4 in 377.7 ms and 11.2 ms respectively. Customer time to a meaningful result, candidate binding correctness, clean-run quietness, verdict stability, negative controls and seeded-fault detection could not be established for this frozen engine because neither journey compiled. Inference calls and observed service charges were zero. The existing slice accepts schema-and-goal input only. The user supplied one four-exchange session and disposable baseline/candidate addresses per app. This cohort failed the preregistered transfer criterion.

The [scored measurements](evidence/measurements.json) include per-application coverage and all binary and recording digests. The compressed evidence in that directory contains the exact command output, independent oracle snapshots and HTTP receipts. Later measurements on these two now-exposed applications are development results.

## Reproduce

Use Python 3.12 and Node.js from the repository development environment. Set `INCUMBENT`, `SLICE` and `REPLACEMENT` to absolute paths of immutable binaries. The incumbent version is `0c7f6f4` and the PocketBase slice is `d0bbc62`. Run these from the repository root.

```sh
q=tests/recipe-qualification
out=$(mktemp -d)
python3.12 -m venv "$out/venv"
"$out/venv/bin/pip" install -r "$q/requirements.lock"
py="$out/venv/bin/python"
export PYTHONDONTWRITEBYTECODE=1
"$py" "$q/control.py" "$out"
"$py" "$q/evaluate.py" incumbent "$INCUMBENT" "$out" --recordings "$q/evidence/recordings"
"$py" "$q/evaluate.py" slice "$SLICE" "$out" --recordings "$q/evidence/recordings"
"$py" "$q/evaluate.py" replacement "$REPLACEMENT" "$out" --recordings "$q/evidence/recordings"
"$py" "$q/score.py" "$out" "$out/measurements.json" --require-all
node "$q/corpus.mjs" "$REPLACEMENT" "$out/corpus.json"
```

Each arm gets identical recording bytes. Omit `--recordings` to record fresh native sessions into the output directory. Restore the external binaries by building each revision from its source with Cargo. The scorer computes its results from the archived complete HTTP receipts, SQL rows, trigger history and CLI outputs. A failed learn stays in every enrollment denominator, and has no executed comparison or proven coverage. A nonzero inconclusive outcome is distinct from a changed finding.

The measured elapsed times cover individual CLI subprocesses on a local machine, excluding environment preparation and service startup. There is one supplied successful journey per service and no model call. This measures transfer from demonstrated operations. It does not measure autonomous discovery, customer recording effort or completeness across the application's API.

The separate synthetic corpus command uses the permanent generator and its HTTP fixture. It checks a wrong final identifier, a hollow 200, a business count set to the local identifier, reuse of an existing subject, loss of another member during creation, and a per-read timestamp on a clean collection. Generated opaque, predicted integer and client-supplied addresses have separate cases. Each opaque case runs once with its HAR alone and again with a complete-inventory declaration justified by the fixture. Corpus counts stay separate from native qualification.
