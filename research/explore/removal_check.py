#!/usr/bin/env python3
"""The removal check: take each protection out by hand, once, and see a test fail.

    python3 removal_check.py            every removal
    python3 removal_check.py R5 R12     only those

For each entry the script edits one source file, runs the whole test suite, records which
tests failed, and puts the file back. A protection whose removal fails no test is not tested.
A removal that no longer applies (the text it replaces has changed) is reported as such and
counts as not checked.

The file is put back with a new modification time. Putting it back with its old one leaves
the build made without the protection looking current, and the next measurement runs on it.
"""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
env = dict(
    os.environ,
    PATH=os.path.expanduser("~/.cargo/bin") + ":" + os.environ["PATH"],
    CARGO_TARGET_DIR=os.environ.get("CARGO_TARGET_DIR", os.path.expanduser("~/.cache/parity-research-target")),
)

removals=[
 ('R1 the guard refuses any method but GET', 'src/probe.rs',
  [('''        if method != "GET" {
            return self.refuse(side, Refused::Method(method.to_string()));
        }
''',''), ('''            method: "GET".to_string(),
            url: parsed.to_string(),''','''            method: method.to_string(),
            url: parsed.to_string(),''')]),
 ('R2 the guard refuses another origin', 'src/probe.rs',
  [('''        if origin_of(&parsed) != env.origin || !parsed.username().is_empty() || parsed.password().is_some() {
            return self.refuse(side, Refused::Origin(origin_of(&parsed)));
        }
''','')]),
 ('R3 the guard refuses an address outside the base path', 'src/probe.rs',
  [('''        if !(path == env.base || path.starts_with(&format!("{}/", env.base))) {
            return self.refuse(side, Refused::BasePath(path.to_string()));
        }
        if built_path.is_some_and(|built| built != path) {
            return self.refuse(side, Refused::BasePath(path.to_string()));
        }
''','''        let _ = built_path;
''')]),
 ('R4 the guard counts a budget per side', 'src/probe.rs',
  [('''            if state.sent[index(side)] >= self.limits.budget {''','''            if false {''')]),
 ('R5 dot segments and separators are refused for a path', 'src/pool.rs',
  [('''        if form == "." || form == ".." {
            return Err(Refused::DotSegment);
        }
        if form.contains(['/', '\\\\', '?', '#']) {
            return Err(Refused::Separator);
        }
''','')]),
 ('R6a the reach predicate (any 2xx is substance)', 'src/reach.rs',
  [('''    if *promise == Promise::Empty {
        // A declared empty answer is exempt from the body rules.
        return Reach::Substance;
    }
    if status == 204''','''    if true {
        return Reach::Substance;
    }
    if status == 204''')]),
 ('R6b only the rule that an empty answer is not substance', 'src/reach.rs',
  [('''    if status == 204 || body.iter().all(|b| b.is_ascii_whitespace()) {
        return Reach::Empty;
    }''','''    if false {
        return Reach::Empty;
    }'''),('''            if is_nothing(&value) {
                return Reach::Empty;
            }''','')]),
 ('R7 with no promise, the answer must differ from an absent sibling', 'src/reach.rs',
  [('''    status != absent_status && own_shape != absent_shape''','''    let _ = (status, own_shape, absent_status, absent_shape);
    true''')]),
 ('R8 the ledger checks each claimed provenance against the transcript', 'src/ledger.rs',
  [('''                            let earlier = transcript.get(*seq).filter(|answer| {
                                *seq < exchange.seq
                                    && answer.side == exchange.side
                                    && answer.status.is_some_and(|s| (200..300).contains(&s))
                                    && answer.json().is_some_and(|json| carries(&json, Some(pointer), Some(member), &text))
                            });''','''                            let _ = (pointer, member);
                            let earlier = transcript.get(*seq);''')]),
 ('R9 the candidate is asked with its own values (a crossing injected by hand)', 'src/probe.rs',
  [('''        // The candidate is asked once, with the recipe the baseline accepted and its own values.
''','''        let crossed: Vec<Bound<OfCandidate>> = bound
            .iter()
            .map(|value| Bound {
                text: value.text.clone(),
                claim: value.claim.clone(),
                recipe: value.recipe.clone(),
                item: None,
                ordinal: 0,
                side: PhantomData,
            })
            .collect();
        let _ = self.fetch::<OfCandidate>(operation, &crossed, Purpose::Operation, &operation.id).await;
''')]),
 ('R10 corroboration: the item answer must carry the bound value', 'src/probe.rs',
  [('''    if member == KEY {
        return Corroboration::Silent;
    }''','''    if true {
        return Corroboration::Silent;
    }''')]),
 ('R11 values are taken in a run-stable order', 'src/pool.rs',
  [('''        out.sort_by(|a, b| stable_order(&a.text, &b.text));
''','')]),
 ('R12 a value equal to a sibling route name is refused', 'src/pool.rs',
  [('''    if sibling_literals.iter().any(|literal| literal.eq_ignore_ascii_case(text)) {
        return Err(Refused::SiblingRoute);
    }
''','''    let _ = sibling_literals;
''')]),
 ('R13 an answer larger than the limit is not read', 'src/probe.rs',
  [('''                if response.body.len() > self.limits.max_response_bytes {''','''                if false {''')]),
 ('R14 a 429 stops the exploration', 'src/probe.rs',
  [('''        if exchange.status == Some(429) {''','''        if false {''')]),
 ('R15 members with sensitive names are not pooled', 'src/pool.rs',
  [('''    if parity_engine::redact::is_default_sensitive_field(name) {
        return true;
    }''','''    if false {
        return true;
    }''')]),
]
only = sys.argv[1:]
unchecked = 0
for name, file, edits in removals:
    if only and not any(name.startswith(o + " ") for o in only):
        continue
    path = os.path.join(ROOT, file)
    original = open(path).read()
    changed = original
    missing = None
    for old, new in edits:
        if old not in changed:
            missing = old
            break
        changed = changed.replace(old, new, 1)
    if missing is not None:
        unchecked += 1
        print(f"{name} -> NOT CHECKED: the text to remove is no longer in {file}")
        continue
    try:
        open(path, "w").write(changed)
        run = subprocess.run(["cargo", "test", "--release", "--offline", "--no-fail-fast"], cwd=ROOT, env=env, capture_output=True, text=True)
    finally:
        open(path, "w").write(original)
        os.utime(path, None)
    out = run.stdout + run.stderr
    failed = sorted({line.split()[1] for line in out.splitlines() if line.startswith("test ") and line.rstrip().endswith("FAILED")})
    passed = sum(1 for line in out.splitlines() if line.startswith("test ") and line.rstrip().endswith("ok"))
    if "error: could not compile" in out:
        unchecked += 1
        print(f"{name} -> NOT CHECKED: the removal does not compile")
        continue
    if not failed:
        unchecked += 1
    print(f"{name} -> {len(failed)} failed, {passed} passed" + ("" if failed else "   NO TEST GUARDS THIS"))
    for test in failed:
        print(f"      {test}")
sys.exit(1 if unchecked else 0)
