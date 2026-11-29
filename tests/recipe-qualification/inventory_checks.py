"""Prove incomplete views cannot certify creation in either exposed application."""
import argparse
import gzip
import json
from pathlib import Path
import tempfile
from evaluate import config, digest, invoke
from native import APPS, App

parser = argparse.ArgumentParser()
parser.add_argument("binary", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()
binary = str(args.binary.resolve())
here = Path(__file__).resolve().parent
results = []
for app in APPS:
    with tempfile.TemporaryDirectory(prefix="parity-page-check-") as tmp:
        root = Path(tmp)
        native = App(app,root/"baseline",207)
        try:
            config(root/"parity.yaml", native)
            for condition in ("partial-before", "partial-after", "missing-equals-null"):
                native.reset()
                definition = json.loads((here/"contexts"/(app+".json")).read_text())
                view = definition["complete_item_views"][0]
                if condition == "missing-equals-null":
                    view["completion"] = [{"pointer":"/q_absent_dimension","equals":None}]
                elif app == "datasette":
                    view["request"]["query"][-1][-1] = "1"
                    if condition == "partial-before":
                        native.db.execute("INSERT INTO samples(label,disposition) VALUES('QF-extra','reserved')")
                        native.db.commit()
                else:
                    view["request"]["body"]["max_results"] = 1 if condition == "partial-before" else 2
                path = root/"context.json"
                path.write_text(json.dumps(definition))
                command = invoke(binary, ["recipe","learn","--recording",str(here/"evidence"/"recordings"/(app+".har")),
                                         "--context",str(path),"--recipe","result.json"], root)
                state = native.observe()
                created = sum(e["stage"]=="create" for e in state["http"])
                results.append({"app":app,"condition":condition,"exit":command["exit"],"command":command,"state":state,"creates":created})
                assert command["exit"] != 0 and not (root/"result.json").exists(), (app, condition, command)
                assert created == (1 if condition == "partial-after" else 0), (app,condition,created)
        finally:
            native.close()
args.output.write_bytes(gzip.compress(json.dumps({"binary":digest(binary),"results":results}).encode(),mtime=0))
print([(r["app"],r["condition"],r["exit"],r["creates"]) for r in results])
