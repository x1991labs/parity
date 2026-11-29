"""Apply each fault with the known-good native workflow before any replacement measurement."""
from contextlib import ExitStack
import gzip
import json
from pathlib import Path
import argparse
from tempfile import TemporaryDirectory
import native

parser = argparse.ArgumentParser()
parser.add_argument("output", type=Path)
parser.add_argument("--cohort", type=int, choices=(1,2,3), default=1)
args = parser.parse_args()
suite = native
if args.cohort == 2:
    from reserve import services as suite
elif args.cohort == 3:
    from inventory_reserve import services as suite
out = args.output
out.mkdir(parents=True, exist_ok=True)
for name in suite.APPS:
    results = {}
    with TemporaryDirectory(prefix="parity-oracle-") as temp, ExitStack() as stack:
        app = suite.App(name, Path(temp) / name, 307)
        stack.callback(app.close)
        for condition in ("clean", *suite.FAULTS[name], "wrong_readback"):
            app.reset(fault=condition, negative=condition)
            suite.play_reference(app)
            observed = app.observe()
            assert observed["binding"], (condition, observed)
            assert observed["rightFinal"] == (condition in ("clean", "wrong_readback")), condition
            assert observed["complete"] == (condition == "clean"), condition
            if args.cohort == 3:
                observed["restartedState"] = app.restart_witness()
            results[condition] = observed
        if name == "grafana":
            app.reset()
            suite.play_reference(app)
            update = next(e for e in app.trace if e["stage"] == "update")
            before = app.snapshot()
            status, _, body, _ = suite.request(app.port, "PUT", update["path"], update["request"])
            assert status == 412 and app.snapshot() == before
            results["rejected_stale_version"] = {"status":status,"response":body}
    (out / ("oracle-" + name + ".json.gz")).write_bytes(gzip.compress(json.dumps(results).encode(), mtime=0))
    print(name, {key: (v.get("rightFinal"), v.get("complete")) for key,v in results.items()})
