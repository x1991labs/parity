"""Run from the pinned venv. Preserve full transcripts, native rows and digests."""
import argparse
import gzip
import hashlib
import json
import os
import subprocess
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path
import native
from native import record


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def invoke(binary, args, cwd):
    start = time.monotonic()
    p = subprocess.run([binary, *args], cwd=cwd, env={"HOME": str(cwd), "PATH": os.environ["PATH"], "NO_COLOR": "1"},
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90)
    return {"exit": p.returncode, "stdout": p.stdout, "stderr": p.stderr,
            "milliseconds": round(1000 * (time.monotonic() - start), 1)}


def config(file, baseline, candidate=None, importing=False):
    def side(label, app):
        return "  " + label + ":\n    url: " + json.dumps(app.origin) + "\n    allow_mutations: true\n"
    cfg = "version: 1\nenvironments:\n" + side("baseline", baseline)
    if candidate is not None:
        cfg += side("candidate", candidate)
    cfg += "execution:\n  concurrency: 1\n  mutating_concurrency: 1\n  nondeterminism_check: 'off'\n  preflight: false\n"
    if importing:
        cfg += "report:\n  include_unchanged_bodies: true\nsources:\n"
    file.write_text(cfg)


def dump(file, value):
    file.write_text(json.dumps(value, indent=2) + "\n")


def run_app(name, binary, mode, suite, repeats, har_dir, context=None):
    with tempfile.TemporaryDirectory(prefix="parity-qual-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        def instance(label, seed):
            app = suite.App(name, root / label, seed)
            stack.callback(app.close)
            return app
        har_file = har_dir / (name + ".har")
        har_dir.mkdir(parents=True, exist_ok=True)
        if not har_file.exists():
            recording = instance("recording", 103)
            dump(har_file, record(recording, suite.play_reference))
        trial = {"app": name, "arm": mode, "binary": digest(binary), "recordingSha256": digest(har_file), "runs": []}
        baseline = instance("baseline", 207)
        recipe = root / "frozen.json"
        config(root / "parity.yaml", baseline, importing=mode == "incumbent")
        if mode == "incumbent":
            prepared = invoke(binary, ["import", str(har_file), "--as", "har"], root)
        else:
            args = ["recipe", "learn", "--recording", str(har_file), "--recipe", str(recipe)]
            if context:
                args.extend(["--context", str(context)])
                trial["context"] = json.loads(context.read_bytes())
                trial["contextSha256"] = digest(context)
            prepared = invoke(binary, args, root)
        trial["preparation"] = prepared
        trial["learningSide"] = baseline.observe()
        if prepared["exit"]:
            print(name, mode, "preparation exit", prepared["exit"], prepared["stderr"][:240], flush=True)
            return trial
        if mode != "incumbent":
            trial["recipe"] = json.loads(recipe.read_text())
        candidate = instance("candidate", 409)
        if mode == "incumbent":
            old = (root / "parity.yaml").read_text()
            assert old.count("  - ") > 0, prepared
            (root / "parity.yaml").write_text(old.replace("execution:\n", "  candidate:\n    url: " + json.dumps(candidate.origin) + "\n    allow_mutations: true\nexecution:\n"))
        else:
            config(root / "parity.yaml", baseline, candidate)
        for index, condition in enumerate(["clean"] * repeats + list(suite.FAULTS[name]) + ["baseline_fault", "wrong_readback"]):
            baseline.reset(fault=suite.FAULTS[name][0] if condition == "baseline_fault" else None)
            candidate.reset(fault=condition if condition in suite.FAULTS[name] else None, negative=condition)
            args = ["compare", "--json"] if mode == "incumbent" else ["recipe", "compare", "--json", "--recipe", str(recipe)]
            result = invoke(binary, args, root)
            parsed = None
            if result["stdout"].strip():
                try:
                    parsed = json.loads(result["stdout"])
                    result.pop("stdout")
                except ValueError:
                    pass
            trial["runs"].append({"condition": condition, "index": index, "result": result, "report": parsed,
                                  "baseline": baseline.observe(), "candidate": candidate.observe()})
        assert digest(binary) == trial["binary"]
        return trial


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["incumbent", "slice", "replacement"])
    parser.add_argument("binary", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--clean", type=int, default=20)
    parser.add_argument("--app", action="append")
    parser.add_argument("--cohort", choices=(1, 2, 3), type=int, default=1)
    parser.add_argument("--recordings", type=Path)
    parser.add_argument("--contexts", type=Path, help="Separate declared-context development arm")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    suite = native
    if args.cohort == 2:
        from reserve import services as suite
    elif args.cohort == 3:
        from inventory_reserve import services as suite
    for app in args.app or suite.APPS:
        assert app in suite.APPS
        data = run_app(app, str(args.binary.resolve()), args.mode, suite, args.clean,
                       (args.recordings or args.output / "recordings").resolve(),
                       (args.contexts / (app + ".json")).resolve() if args.contexts else None)
        assert digest(args.binary) == data["binary"]
        data["enrolledCleanPairs"] = args.clean
        data["enrolledFaults"] = list(suite.FAULTS[app])
        dest = args.output / (args.mode + "-" + app + ".json.gz")
        dest.write_bytes(gzip.compress(json.dumps(data, separators=(",", ":")).encode(), mtime=0))
        print(app, args.mode, len(data["runs"]), digest(dest), flush=True)


if __name__ == "__main__":
    main()
