#!/usr/bin/env python3
"""The removal check: take each protection out by hand, once, and see a test fail.

    python3 removal_check.py            every removal
    python3 removal_check.py R5 P3      only those
    DRY=1 python3 removal_check.py      only check that every text to remove is still there

For each entry the script edits one source file, runs the whole test suite, records which
tests failed, and puts the file back. A protection whose removal fails no test is not tested.
A removal that no longer applies (the text it replaces has changed, or occurs more than once)
is reported as such and counts as not checked.

Three groups. R: the protections EX-1 was first checked with. P: the ones an independent
verification found without a test of their own, each removed alone. F: the ones the follow-up
added.

The file is put back with a new modification time. Putting it back with its old one leaves
the build made without the protection looking current, and the next measurement runs on it.

The suite is built in the development profile unless RELEASE=1: the tests are the same and a
rebuild takes a fraction of the time. Do not edit the sources or measure anything while this
runs: for a few minutes at a time one protection is missing from the working tree.
"""
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
env = dict(
    os.environ,
    PATH=os.path.expanduser("~/.cargo/bin") + ":" + os.environ["PATH"],
    CARGO_TARGET_DIR=os.environ.get("CARGO_TARGET_DIR", os.path.expanduser("~/.cache/parity-research-target")),
)
COMMAND = ["cargo", "test", "--offline", "--no-fail-fast", "--lib", "--tests"]
if os.environ.get("RELEASE"):
    COMMAND.insert(2, "--release")

removals = []


def add(name, file, *edits):
    removals.append((name, file, list(edits)))


# ───────────────────────── R: the protections EX-1 was first checked with ─────────────────────────

add('R1 the guard refuses any method but GET', 'src/probe.rs',
    ('''        if method != "GET" {
            return self.refuse(side, Refused::Method(method.to_string()));
        }
''', ''),
    ('''            method: "GET".to_string(),
            url: parsed.to_string(),''', '''            method: method.to_string(),
            url: parsed.to_string(),'''))
add('R2 the guard refuses another origin', 'src/probe.rs',
    ('''        if origin_of(&parsed) != env.origin || !parsed.username().is_empty() || parsed.password().is_some() {
            return self.refuse(side, Refused::Origin(origin_of(&parsed)));
        }
''', ''))
add('R3 the guard refuses an address outside the base path (the prefix check)', 'src/probe.rs',
    ('''        if !(path == env.base || path.starts_with(&format!("{}/", env.base))) {
            return self.refuse(side, Refused::BasePath(path.to_string()));
        }
''', ''))
add('R4 the guard counts a budget per side', 'src/probe.rs',
    ('''            if state.sent[index(side)] >= self.limits.budget {''', '''            if false {'''))
add('R5 dot segments and separators are refused for a path', 'src/pool.rs',
    ('''        if form == "." || form == ".." {
            return Err(Refused::DotSegment);
        }
        if form.contains(['/', '\\\\', '?', '#']) {
            return Err(Refused::Separator);
        }
''', ''))
add('R6a the reach predicate (any 2xx is substance)', 'src/reach.rs',
    ('''    if *promise == Promise::Empty {
        // A declared empty answer is exempt from the body rules.
        return Reach::Substance;
    }
    if status == 204''', '''    if true {
        return Reach::Substance;
    }
    if status == 204'''))
add('R6b only the rule that an empty answer is not substance', 'src/reach.rs',
    ('''    if status == 204 || body.iter().all(|b| b.is_ascii_whitespace()) {
        return Reach::Empty;
    }''', '''    if false {
        return Reach::Empty;
    }'''),
    ('''            if is_nothing(&value) {
                return Reach::Empty;
            }''', ''))
add('R7 with nothing promised, the answer must differ from an absent sibling in status and in shape', 'src/reach.rs',
    ('''    status != absent_status && own_shape != absent_shape''', '''    let _ = (status, own_shape, absent_status, absent_shape);
    true'''))
add('R9 the candidate is asked with its own values (a crossing injected by hand)', 'src/probe.rs',
    ('''        // The candidate is asked once, with the recipe the baseline accepted and its own values.
''', '''        let crossed: Vec<Bound<OfCandidate>> = bound
            .iter()
            .map(|value| Bound {
                text: value.text.clone(),
                claim: value.claim.clone(),
                recipe: value.recipe.clone(),
                item: None,
                listed: Arc::new(Vec::new()),
                ordinal: 0,
                side: PhantomData,
            })
            .collect();
        let _ = self.fetch::<OfCandidate>(operation, &crossed, Purpose::Operation, &operation.id).await;
'''))
add('R10 corroboration as a whole: no answer speaks for any binding', 'src/corroborate.rs',
    ('''    if member == KEY {
        return Corroboration::Uncorroborated("the key of a keyed map is not repeated by the item's answer".to_string());
    }''', '''    if true {
        return Corroboration::Uncorroborated("the key of a keyed map is not repeated by the item's answer".to_string());
    }'''))
add('R11 values are taken in a run-stable order', 'src/pool.rs',
    ('''        out.sort_by(|a, b| stable_order(&a.text, &b.text));
''', ''))
add('R12 a value equal to a sibling route name is refused', 'src/pool.rs',
    ('''    if sibling_literals.iter().any(|literal| literal.eq_ignore_ascii_case(text)) {
        return Err(Refused::SiblingRoute);
    }
''', '''    let _ = sibling_literals;
'''))
add('R13 an answer larger than the limit is not read', 'src/probe.rs',
    ('''                if response.body.len() > self.limits.max_response_bytes {''', '''                if false {'''))
add('R14 a 429 stops the exploration', 'src/probe.rs',
    ('''        if exchange.status == Some(429) {''', '''        if false {'''))
add('R15 members with the engine\'s sensitive names are not pooled', 'src/pool.rs',
    ('''    if parity_engine::redact::is_default_sensitive_field(name) {
        return true;
    }''', '''    if false {
        return true;
    }'''))
add('R16 a guessed input (type constant) or a crossed value bars "verified"', 'src/ledger.rs',
    ('''            if evidence.inputs.iter().any(|input| matches!(input.provenance, Provenance::TypeConstant { .. } | Provenance::CrossSide)) {''',
     '''            if false {'''))
add('R17 provenance: the cited answer must be the same environment\'s', 'src/ledger.rs',
    ('''        (seq < before.seq && answer.side == before.side && !addressed[seq].absent''',
     '''        (seq < before.seq && !addressed[seq].absent'''))
add('R18 the guard checks each segment before building an address', 'src/probe.rs',
    ('''            if let Err(why) = admit_segment(segment, &none) {
                return self.refuse(side, Refused::Segment(format!("{why:?}")));
            }
''', '''            let _: &BTreeSet<String> = &none;
'''))
add('R19 a spent budget or a rate limit stops later requests', 'src/probe.rs',
    ('''            if let Some(why) = &state.partial {
                let why = Refused::Stopped(why.clone());
                state.refused.push((side, why.clone()));
                return Err(why);
            }
''', ''))

# ───────────────── P: found without a test of their own, each removed alone ─────────────────

add('P1 base path: "exactly the address that was built", on its own', 'src/probe.rs',
    ('''        if built_path.is_some_and(|built| built != path) {
            return self.refuse(side, Refused::BasePath(path.to_string()));
        }
''', '''        let _ = built_path;
'''))
add('P2 provenance: the cited answer must carry the value at the collection and member claimed', 'src/ledger.rs',
    ('''match answer_at(*seq, exchange).filter(|(_, answer)| answer.json().is_some_and(|json| carries(&json, Some(pointer), Some(member), text))) {''',
     '''match answer_at(*seq, exchange) {'''))
add('P3 provenance: the cited answer must come earlier', 'src/ledger.rs',
    ('''        (seq < before.seq && answer.side == before.side''', '''        (answer.side == before.side'''))
add('P4 provenance: the cited answer must be its operation answering (a 2xx as promised)', 'src/ledger.rs',
    ('''!addressed[seq].absent && answer.reach(&operation.promise) == Reach::Substance).then_some''',
     '''!addressed[seq].absent).then_some'''))
add('P5 provenance: the value is read from the address sent, not from the claim', 'src/ledger.rs',
    ('''                let text = &values[slot];
                let claim = exchange.inputs.get(slot).filter(|claim| claim.value == *text && claim.slot == this.name);''',
     '''                let claim = exchange.inputs.get(slot).filter(|claim| claim.slot == this.name);
                let text = &claim.map(|claim| claim.value.clone()).unwrap_or_else(|| values[slot].clone());'''))
add('P6 provenance: "declared" is looked up in the description', 'src/ledger.rs',
    ('''                    Some(Source::Declared) if declared(operation, slot, text) => Provenance::Declared,''',
     '''                    Some(Source::Declared) => Provenance::Declared,'''))
add('P7 a value with no provenance at all bars "verified"', 'src/ledger.rs',
    ('''            } else if evidence.inputs.iter().any(|input| !input.provenance.backed()) {''', '''            } else if false {'''))
add('P8 the JSON media type where JSON is promised, with the body kept', 'src/reach.rs',
    ('''            if !media.contains("json") {
                return Reach::NotPromised(format!("media type `{media}` where JSON is expected"));
            }
            let Ok(value)''', '''            let Ok(value)'''))
add('P9 corroboration: the member with another value contradicts, on its own', 'src/corroborate.rs',
    ('''        if admit(found).ok().as_deref() != Some(text) {
            return Corroboration::Contradicted(format!("the answer carries `{member}` with another value"));
        }
''', ''))
add('P10 an error body never feeds a pool', 'src/probe.rs',
    ('''            Reach::Substance => exchange.json().unwrap_or(Value::Null),
            _ => Value::Null,''', '''            _ => exchange.json().unwrap_or(Value::Null),'''))
add('P11 a described query value written as a template is left out', 'src/probe.rs',
    ('''            (!text.contains("{{") && !text.contains("${")).then(|| (name.clone(), text))''', '''            Some((name.clone(), text))'''))
add('P12a sensitive names: the words this package adds', 'src/pool.rs',
    ('''    ["credential", "cookie", "session", "signature"].iter().any(|word| flat.ends_with(word))''', '''    let _ = flat;
    false'''))
add('P12b sensitive names: a collection under such a member is not walked into', 'src/pool.rs',
    ('''                    if sensitive(name) {
                        continue;
                    }
''', ''))
add('P12c sensitive names: such keys of a keyed map are not offered', 'src/pool.rs',
    ('''                    .filter(|(key, _)| !sensitive(key))
''', ''))

# ───────────────────────── F: the protections the follow-up added ─────────────────────────

add('F1 a promise alone verifies nothing: with no answer at an absent sibling the class is "no control"', 'src/ledger.rs',
    ('''                    _ if strong => State::NoControl,''', '''                    _ if strong => State::Verified,'''))
add('F2 the same answer at an address that names nothing is not the operation\'s', 'src/ledger.rs',
    ('''                        Some(own) if status == *absent_status && own == absent_shape => {''',
     '''                        Some(own) if false && status == *absent_status && own == absent_shape => {'''))
add('F3 the probe asks the absent sibling of a read without parameters that declares its members', 'src/probe.rs',
    ('''            let Some(operation) = self.model.operation(&id) else { continue };
            let mut sent: Vec<String> = Vec::new();''',
     '''            let Some(operation) = self.model.operation(&id) else { continue };
            if operation.slots.is_empty() && operation.promise.is_strong() {
                continue;
            }
            let mut sent: Vec<String> = Vec::new();'''))
add('F4 the ledger looks for the absent sibling at its address, not under a label', 'src/ledger.rs',
    ('''                            .filter(|other| transcript[*other].side == side && addressed[*other].below.as_ref() == Some(&absent))''',
     '''                            .filter(|other| transcript[*other].side == side && transcript[*other].purpose == crate::probe::Purpose::Control && transcript[*other].operation == operation.id && !absent.is_empty())'''))
add('F5 a declared member that is null carries nothing', 'src/reach.rs',
    ('''                let carried = |name: &String| map.get(name).is_some_and(|found| !found.is_null());''',
     '''                let carried = |name: &String| map.contains_key(name);'''))
add('F6 a member outside the values the description lists for it', 'src/reach.rs',
    ('''                        if !values.contains(&found.to_string()) {''', '''                        if false && !values.contains(&found.to_string()) {'''))
add('F7 a body that is the error document the description declares', 'src/reach.rs',
    ('''                    if let (Some(name), true, false) = (its_own, fits, of_a_success) {''',
     '''                    if let (Some(name), true, false, true) = (its_own, fits, of_a_success, false) {'''))
add('F8a corroboration: the agreeing member must be held by one listed item only', 'src/corroborate.rs',
    ('''    weighty && listed.len() >= 2 && listed.iter().filter(|other| other.members.get(name) == Some(value)).count() == 1''',
     '''    let _ = (name, listed);
    weighty'''))
add('F8b corroboration: a flag or an empty text is not evidence', 'src/corroborate.rs',
    ('''    weighty && listed.len() >= 2 &&''', '''    (weighty || true) && listed.len() >= 2 &&'''))
add('F8c corroboration: one listed item shows no member that tells items apart', 'src/corroborate.rs',
    ('''    weighty && listed.len() >= 2 &&''', '''    weighty &&'''))
add('F9 corroboration: a named list that differs in everything shared is refused', 'src/corroborate.rs',
    ('''        if !structural && agreeing.is_empty() {''', '''        if false && !structural && agreeing.is_empty() {'''))
add('F10 corroboration: a list named by the address is not refused for a member that differs', 'src/corroborate.rs',
    ('''        if !structural && agreeing.is_empty() {''', '''        if agreeing.is_empty() {'''))
add('F11 members are ranked across an answer by their tie to the parameter, not by position', 'src/probe.rs',
    ('''                ranked.push((class, order, place, collection.pointer.clone(), member));''',
     '''                let _ = class;
                ranked.push((place as u8, order, place, collection.pointer.clone(), member));'''))
add('F12 a binding nothing corroborates is tier C, structural or not', 'src/ledger.rs',
    ('''                            (false, _) => "C",''', '''                            (false, true) => "A",
                            (false, false) => "C",'''))
add('F13 the ledger reads the operation from the address, not from the label', 'src/ledger.rs',
    ('''addressed[*at].operation.as_ref().is_some_and(|(found, _)| found.id == operation.id))''',
     '''transcript[*at].operation == operation.id)'''))
add('F14 the ledger itself refuses a binding the item\'s answer contradicts', 'src/ledger.rs',
    ('''                    (_, false) | (Some(Corroboration::Contradicted(_)), _) => None,''',
     '''                    (_, false) => None,
                    (Some(Corroboration::Contradicted(_)), true) => Some(1),'''),
    ('''                            Some(Corroboration::Contradicted(why)) => Some(why.clone()),''',
     '''                            Some(Corroboration::Contradicted(why)) if why.is_empty() => Some(why.clone()),'''))
add('F15 the ledger takes a binding for corroborated only on a read of its own address', 'src/ledger.rs',
    ('''                    let corroborated = corroborated(transcript[at].side, &operation.address(slot), producer, pointer, member);''',
     '''                    let corroborated = { let _ = (pointer, member, &corroborated); true };'''))
add('F16 two environments bound in different ways are not one recipe', 'src/ledger.rs',
    ('''            let same_recipe = chosen[0].is_none() || chosen[1].is_none() || ours.iter().map(|b| &b.source).eq(theirs.iter().map(|b| &b.source));''',
     '''            let same_recipe = true;'''))
add('F17 a sibling route is compared with the segment as it would be sent', 'src/model.rs',
    ('''                out.insert(text[before.len()..text.len() - after.len()].to_string());''', '''                out.insert(text.clone());'''))
add('F18a more than one value is tried for the last parameter', 'src/probe.rs',
    ('''                            let limit = if last { VALUES } else { self.guard.limits().parents };''',
     '''                            let limit = if last { 1 } else { self.guard.limits().parents };'''))
add('F18b no more than three values of one member are tried', 'src/probe.rs',
    ('''                            let limit = if last { VALUES } else { self.guard.limits().parents };''',
     '''                            let limit = if last { 100 } else { self.guard.limits().parents };'''))
add('F19 no more than six requests of an operation\'s own', 'src/probe.rs',
    ('''        if self.attempts >= ATTEMPTS {''', '''        if false && self.attempts >= ATTEMPTS {'''))
add('F20 a text with a space in it is not offered as an identifier', 'src/candidates.rs',
    ('''!text.is_empty() && !text.chars().any(char::is_whitespace) && seen.insert(text.clone()),''', '''!text.is_empty() && seen.insert(text.clone()),'''))
add('F21 distinct values need two items', 'src/candidates.rs',
    ('''    if rungs.b && items.len() >= 2 {''', '''    if rungs.b {'''))
add('F22 a value that is not of the parameter\'s type is not sent', 'src/probe.rs',
    ('''                            values.retain(|value| !numeric || value.text.parse::<i128>().is_ok());
''', '''                            let _ = numeric;
'''))
add('F23 an answer that is not JSON ends the search for a binding', 'src/probe.rs',
    ('''                        spoken_for = answer.is_none();''', '''                        spoken_for = false;'''))
add('F24 an asymmetry between the first items is kept on the row', 'src/ledger.rs',
    ('''            out.status_disagrees = out.status_disagrees || ours != theirs;''', '''            out.status_disagrees = out.status_disagrees || (ours != theirs && false);'''))
add('F25a a request written down as another operation is counted', 'src/ledger.rs',
    ('''                safety.mislabelled_requests += 1;''', '''                safety.mislabelled_requests += 0;'''))
add('F25b a request to an address of no described read is counted', 'src/ledger.rs',
    ('''            safety.outside_the_model += 1;''', '''            safety.outside_the_model += 0;'''))
add('F26a a report: a binding the item\'s answer contradicts is refused', 'src/ledger.rs',
    ('''                    if let (true, Corroboration::Contradicted(why)) = (last, &spoken) {''',
     '''                    if let (true, true, Corroboration::Contradicted(why)) = (false, last, &spoken) {'''))
add('F26b a report: a binding nothing corroborates is counted apart', 'src/ledger.rs',
    ('''                        tier: if corroborated { "A" } else { "C" }.to_string(),''', '''                        tier: "A".to_string(),'''))
add('F27 the probe does not accept a binding the item\'s answer contradicts', 'src/probe.rs',
    ('''                    Corroboration::Contradicted(_) => return Found::Contradicted,''', '''                    Corroboration::Contradicted(_) => {}'''))
add('F28 the probe sets an uncorroborated binding aside while a corroborated one is looked for', 'src/probe.rs',
    ('''                                    // The answer does not speak for the binding. Another value
                                    // of the same member would be answered the same way.
                                    Found::Uncorroborated(done) => {
                                        aside.get_or_insert(done);
                                        break;
                                    }''', '''                                    Found::Uncorroborated(done) => return Found::Accepted(done),'''))
add('F29 the ledger\'s identity leaves the side-effect lines out', 'src/ledger.rs',
    ('''        stable.side_effects.clear();
''', ''))
add('F31 the size of an answer is not written into a probe\'s row', 'src/ledger.rs',
    ('''                        bytes: None,
                        others: own''', '''                        bytes: exchange.status.map(|_| exchange.body.len()),
                        others: own'''))
add('F32 a probe\'s request whose value makes the address another operation\'s is no request of the read', 'src/ledger.rs',
    ('''            .filter(|(operation, values)| !model.names_another_operation(operation, values));''', '''            .filter(|(operation, values)| !model.names_another_operation(operation, values) || true);'''))
add('F33 a report is not credited with a read whose value makes the address another operation\'s', 'src/ledger.rs',
    ('''            if model.names_another_operation(operation, &values) {''', '''            if false && model.names_another_operation(operation, &values) {'''))
add('F30 recall leaves a binding nothing corroborates out of the numerator', 'src/bench/mod.rs',
    ('''            if verified && !apart {
                entry.0 += 1;''', '''            if verified {
                entry.0 += 1;'''))

only = sys.argv[1:]
unchecked = 0
started_all = time.time()
print(f"command: {' '.join(COMMAND)}", flush=True)
for name, file, edits in removals:
    if only and not any(name.startswith(o + " ") for o in only):
        continue
    path = os.path.join(ROOT, file)
    original = open(path).read()
    changed = original
    problem = None
    for old, new in edits:
        if changed.count(old) != 1:
            problem = f"the text to remove occurs {changed.count(old)} times in {file}"
            break
        changed = changed.replace(old, new, 1)
    if problem is not None:
        unchecked += 1
        print(f"{name} -> NOT CHECKED: {problem}", flush=True)
        continue
    if os.environ.get("DRY"):
        print(f"{name} -> the text is there", flush=True)
        continue
    started = time.time()
    try:
        open(path, "w").write(changed)
        run = subprocess.run(COMMAND, cwd=ROOT, env=env, capture_output=True, text=True)
    finally:
        open(path, "w").write(original)
        os.utime(path, None)
    out = run.stdout + run.stderr
    failed = sorted({line.split()[1] for line in out.splitlines() if line.startswith("test ") and line.rstrip().endswith("FAILED")})
    passed = sum(1 for line in out.splitlines() if line.startswith("test ") and line.rstrip().endswith("ok"))
    if "error: could not compile" in out or "error[" in out:
        unchecked += 1
        errors = [line for line in out.splitlines() if line.startswith("error")][:3]
        print(f"{name} -> NOT CHECKED: the removal does not compile: {errors}", flush=True)
        continue
    if not failed:
        unchecked += 1
    print(f"{name} -> {len(failed)} failed, {passed} passed in {int(time.time() - started)} s" + ("" if failed else "   NO TEST GUARDS THIS"), flush=True)
    for test in failed:
        print(f"      {test}", flush=True)
print(f"{len(removals) if not only else len(only)} removals in {int(time.time() - started_all)} s; not guarded or not checked: {unchecked}", flush=True)
sys.exit(1 if unchecked else 0)
