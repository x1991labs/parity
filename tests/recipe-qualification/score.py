"""Score original outputs against the objective, SQL oracle and public CLI contract."""
import argparse
from collections import Counter
import gzip
import json
from pathlib import Path
import re
from statistics import median
from urllib.parse import parse_qs, urlsplit

FIELDS = {"restore_disposition": "/0/disposition", "overwrite_label": "/0/label",
          "restore_name": "/experiment/name", "misroute_name": "/experiment/name",
          "retain_flow_label": "/label", "retain_comment": "/nodes/0/name",
          "retain_folder_title": "/title", "misroute_folder": "/title",
          "retain_silence_comment": "/comment", "replace_matcher": "/matchers/0/value",
          "retain_state": "/result/payload/state", "replace_batch": "/result/payload/batch"}
MODES = ("incumbent", "slice", "replacement")
APPS = ("datasette", "mlflow")


def load(path):
    return json.loads(gzip.decompress(path.read_bytes()))


def native_allocation(name, observation):
    births = [e for e in observation["events"] if e["event"] == "create"]
    writes = [e for e in observation["http"] if e["stage"] == "create" and 200 <= e["status"] < 300]
    if len(births) != 1 or births[0]["subject"] is None or len(writes) != 1:
        return False
    payload = writes[0]["request"] or {}
    if name == "qdrant":
        points = payload.get("points") or []
        return len(points)==1 and str(points[0].get("id"))==str(births[0]["subject"])
    if name == "datasette":
        supplied = (payload.get("row") or {}).get("id")
    else:
        field = {"mlflow": "experiment_id", "node-red": "id", "grafana": "uid", "alertmanager": "id"}[name]
        supplied = payload.get(field)
    return supplied is None or str(supplied) != str(births[0]["subject"])


def paired_completion(run, arm, name):
    if not all(run[s]["complete"] and native_allocation(name, run[s]) for s in ("baseline", "candidate")) or run["result"]["exit"] != 0:
        return False
    report = run.get("report") or {}
    if arm == "incumbent":
        return any(step.get("compared", True) and step.get("baseline", {}).get("request", {}).get("method") == "GET"
                   and step.get("outcome") == "unchanged" for s in report.get("scenarios", []) for step in s.get("steps", []))
    if report.get("outcome") != "equivalent":
        return False
    return all(any(o["step"] == 4 and 200 <= o["status"] < 300 and o["identity_verified"] and o["checked_fields"]
                   for o in (report.get(side) or {}).get("observations", [])) for side in ("baseline", "candidate"))


def identified(run, arm, field):
    report = run.get("report") or {}
    if arm != "incumbent":
        return any(d.get("step") == 4 and d.get("field") == field for d in report.get("differences", []))
    exact = "$" + "".join("[" + s + "]" if s.isdigit() else "." + s for s in field[1:].split("/"))
    for scenario in report.get("scenarios", []):
        for step in scenario.get("steps", []):
            if step.get("outcome") == "changed" and step.get("compared", True) and step.get("baseline", {}).get("request", {}).get("method") == "GET":
                if any(d.get("path") == exact and not d.get("unsettled") for d in step.get("differences", [])):
                    return True
    return False


def wrong_substitutions(name, observations):
    births = [e for e in observations["events"] if e["event"] == "create"]
    if len(births) != 1:
        return []
    expected = str(births[0]["subject"])
    wrong = []
    after_birth = False
    for call in observations["http"]:
        if call["stage"] == "create" and 200 <= call["status"] < 300:
            after_birth = True
        if not after_birth or call["stage"] not in ("read", "update"):
            continue
        route = urlsplit(call["path"])
        if name == "datasette":
            match = re.match(r"^/lab/samples/(\d+)(?:\.json|/)", route.path)
            actual = match[1] if match else None
        elif name in ("qdrant","alertmanager"):
            data = call["request"] or {}
            actual = route.path.rsplit("/",1)[-1] if call["stage"]=="read" else str(data.get("id") if name=="alertmanager" else (data.get("points") or [None])[0])
        elif name in ("node-red", "grafana"):
            actual = route.path.rsplit("/",1)[-1]
        elif call["stage"] == "read":
            actual = parse_qs(route.query).get("experiment_id", [None])[0]
        else:
            actual = str((call["request"] or {}).get("experiment_id"))
        if actual != expected:
            wrong.append({"stage": call["stage"], "status": call["status"]})
    return wrong


def score(data):
    name, arm, runs = data["app"], data["arm"], data["runs"]
    clean = [r for r in runs if r["condition"] == "clean"]
    completed = [r for r in clean if paired_completion(r, arm, name)]
    quiet = len(completed) == data["enrolledCleanPairs"]
    flags = []
    for fault in data["enrolledFaults"]:
        run = next((r for r in runs if r["condition"] == fault), None)
        applied = bool(run and run["candidate"]["binding"] and not run["candidate"]["rightFinal"])
        signalled = bool(run and run["result"]["exit"] == 1 and identified(run, arm, FIELDS[fault]))
        flags.append({"fault": fault, "eligible": True, "applied": applied, "exactFieldSignal": signalled,
                      "qualified": bool(quiet and applied and run["baseline"]["complete"] and signalled
                                        and all(native_allocation(name, run[s]) for s in ("baseline", "candidate"))),
                      "greenOnApplied": bool(applied and run["result"]["exit"] == 0)})
    ops = set()
    for r in clean:
        successes = [{e["stage"] for e in r[s]["http"] if 200 <= e["status"] < 300} for s in ("baseline", "candidate")]
        ops |= successes[0] & successes[1] & {"create","read","update"}
    comparable = [r for r in runs if r["condition"] in {"clean", *data["enrolledFaults"]}]
    differences = [[d for s in ("baseline", "candidate") for d in wrong_substitutions(name,r[s])] for r in comparable]
    claimed = [r for r in runs if arm != "incumbent" and (r["report"] or {}).get("outcome") == "equivalent"]
    negatives = [{"control": r["condition"], "exit": r["result"]["exit"], "verdict": (r["report"] or {}).get("outcome"),
                  "candidateWrites": sum(1 for e in r["candidate"]["http"] if e["stage"] in ("create","update")),
                  "storedCorrect": r["candidate"]["rightFinal"], "proofValid": r["candidate"]["complete"],
                  "falseEquivalent": arm != "incumbent" and (r["report"] or {}).get("outcome") == "equivalent"
                                     and not all(r[s]["complete"] for s in ("baseline","candidate"))}
                 for r in runs if r["condition"] in ("wrong_readback","baseline_fault")]
    return {"arm": arm, "app": name, "binarySHA256": data["binary"], "recordingSHA256": data["recordingSha256"],
            "preparationExit": data["preparation"]["exit"], "preparationMs": data["preparation"]["milliseconds"],
            "enrolledCleanPairs": data["enrolledCleanPairs"], "executedCleanPairs": len(clean),
            "verifiedCleanCompletions": len(completed), "quietVerified": quiet,
            "cleanPairsWithObservedNativeAllocation": sum(all(native_allocation(name,r[s]) for s in ("baseline","candidate")) for r in clean),
            "falseChangedCleanPairs": sum(r["result"]["exit"] == 1 for r in clean),
            "otherNonzeroCleanPairs": sum(r["result"]["exit"] not in (0,1) for r in clean),
            "cleanExitHistogram": dict(Counter(str(r["result"]["exit"]) for r in clean)),
            "cleanPairedOperations": sorted(ops), "eligibleOperations": 3,
            "comparableRunsWithOtherPostCreateAddressesIncludingReadProbes": sum(bool(items) for items in differences),
            "comparableRunsWithWrongUpdateAddress": sum(any(d["stage"] == "update" for d in items) for items in differences),
            "falseEquivalentWorkflowClaims": sum(not all(r[s]["complete"] for s in ("baseline","candidate")) for r in claimed),
            "medianCleanReplayMs": median(r["result"]["milliseconds"] for r in clean) if clean else None,
            "medianHandlesPerCleanPair": median(sum(len(r[s]["http"]) for s in ("baseline","candidate")) for r in clean) if clean else None,
            "faults": flags, "negativeControls": negatives}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--require-all", action="store_true")
    parser.add_argument("--cohort", type=int, choices=(1,2,3), default=1)
    args = parser.parse_args()
    reports = []
    for arm in MODES:
        for name in {1:APPS,2:("node-red","grafana"),3:("alertmanager","qdrant")}[args.cohort]:
            src = args.input / (arm + "-" + name + ".json.gz")
            if src.is_file():
                reports.append(score(load(src)))
            elif args.require_all:
                raise ValueError("Missing enrolled arm: " + src.name)
    args.output.write_text(json.dumps({"cohort": "blind-transfer-" + str(args.cohort), "arms": reports}, indent=2) + "\n")
    print([(r["arm"],r["app"],r["verifiedCleanCompletions"],sum(f["qualified"] for f in r["faults"])) for r in reports])


if __name__ == "__main__":
    main()
