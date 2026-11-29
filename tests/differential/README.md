# The differential harness

This directory holds an instrument, not a test of correctness: it runs an **old** and a **new**
engine binary over generated synthetic APIs and reports

- every case and scenario on which the new binary is **worse** than the old one, and
- every violation of a **property that must hold absolutely**, whichever binary commits it.

It exists because of the night of 29 November 2026. Fix packages for the defects of the
adversarial review (`tests/adversarial/`) were written, verified, repaired and verified again,
and every repair fixed the shapes it was shown and broke others. Each time the breakage was
found by a verifier who compared against the binary of `main` on shapes nobody had scripted: an
outcome that differs between identical runs where `main` is stable, identical copies reported
changed where `main` says inconclusive, a run that passes where `main` fails. The harness makes
that comparison permanent and general. A fix is run through it before anyone verifies it by
hand.

It is a fifth class of evidence beside the unit tests, the engine's integration tests, the
end-to-end tests and the adversarial record. Those four are about shapes somebody thought of.
This one draws its shapes.

The harness is proprietary and is never published: not in a release archive, not in the public
Action repository, not in the documentation. Its generator is a catalogue of what the engine
finds hard, and its results say exactly where an engine conceals a regression, fabricates a
success or discloses a secret.

Everything here runs on the loopback address, against servers the harness starts itself on
ephemeral ports, with scratch files under a fresh temporary directory that is removed at exit.
It depends on nothing outside the repository and on no package. Never point it, or `parity`, at
a real application from here.

## Run it

```bash
cargo build                                              # the new binary: the debug build of this checkout
node tests/differential/run.mjs                          # 300 cases, 5 runs each, old against new
node tests/differential/run.mjs --json result.json       # the same, and the whole result as data
node tests/differential/run.mjs --again result.json --runs 20   # what that result found, again with 20 runs from the start
node tests/differential/run.mjs --seed 20261129 --case 41 --runs 20   # one case again, exactly
node tests/differential/run.mjs --dims id_form=prefixed,self_ref=file-link --cases 3000   # only such cases
node tests/differential/run.mjs --old B --new B          # one binary: the properties it violates by itself
node tests/differential/run.mjs --list --cases 40        # what would run
node tests/differential/run.mjs --dimensions             # the dimensions and their values
node --test tests/differential/test/                     # the harness's own tests
```

| Option | Meaning |
|---|---|
| `--old PATH` | The reference binary. Default: `PARITY_OLD`, or `target/debug/parity` of the main checkout (the first entry of `git worktree list`) |
| `--new PATH` | The binary under test. Default: `PARITY_NEW`, or `debug/parity` under `CARGO_TARGET_DIR`, or under `target/` of this checkout |
| `--seed N` | The seed of the generator (default 20261129) |
| `--cases N` | Case numbers 0 to N-1 (default 300, which covers every value of every dimension) |
| `--case ID[,ID]` | Exactly these cases |
| `--again FILE` | The cases of an earlier JSON result with a worse result, a property violation, or incomplete evidence |
| `--runs K` | Identical runs per case and binary (default 5; use 20 to count as the evaluation rig does) |
| `--rule-runs R` | Runs after the proposed rules were accepted (default 2; K when K is above 5) |
| `--confirm N` | The most further runs of a case in which the new binary looks worse and the K runs cannot tell that from chance (default 30, in three looks of a sixth, a third and a half; 60 establishes smaller instabilities and takes longer; 0: none, and such a suspicion then stays one) |
| `--only NAME[,NAME]` | Print only these properties (`P-identical`, ..., `D-worse`) |
| `--dims FILTER` | Only the cases that have these values: `name=value[\|value][,name=value]` |
| `--pin NAME=VALUE` | Fix a dimension in every case (repeatable). A pinned case is another case than the unpinned one of the same number, and its command says so |
| `--jobs N` | Cases at a time, each with both binaries at once (default 3) |
| `--ports N` | Connections the harness lets its own servers accept per thirty seconds before it waits (default 6000) |
| `--json FILE` | Write the whole result, including each binary's SHA-256 |
| `--groups N` | Groups printed per section (default 12; the JSON has all) |
| `--strict` | Exit 1 also when the new binary violates an absolute property (judged on the K runs as they were: see "Chance" below) |
| `--keep` | Keep the scratch directory (the projects, the reports) |

Exit code: 0 when the new binary is nowhere worse than the old one beyond what chance does
between two equal binaries; 1 when it is (with `--strict`, also when it violates an absolute
property). Exit 2 indicates an invalid invocation or incomplete evidence. Incomplete evidence
includes a setup or run lost to the host after retry, an absent comparison, an unverified fault
exchange, failed confirmation, or a binary whose
SHA-256 changed during the run. The available observations and incomplete case IDs stay in the
JSON report. Engine failures such as crashes, error outcomes, request miscounts and missing
scenarios remain part of the comparison.

For fault measurements, the loopback fixture puts an exchange sequence in each response.
The sequence, route, query and status tie the compared step to the response the fixture
altered. The paired baseline exchange determines whether the altered value is distinguishable
from the control. Setup, teardown and uncompared steps cannot earn detection credit.

Each case replay command includes both binary paths, the seed, pins, run budgets and concurrency.
Build each revision into a separate Cargo target directory and copy the executable to a
revision-specific path before running a comparison. Check the reported digest against the
saved binary.

A run of the default size (300 cases, 5 runs each, both binaries: about 4,650 `compare` runs,
and 600 to 1,250 further ones in the cases where chance could not be told from a difference)
took between 5 min 32 s and 7 min 46 s in the four runs made on 29 November 2026 with debug
builds of both binaries, on a machine shared with other builds: load average between 6 and 25,
other programs holding seven to fifteen thousand of the machine's sixteen thousand loopback
ports throughout. Between none and 44 runs were repeated for the machine, and none was left
out. One binary alone took 3 min 50 s. The harness's own tests take between one and two
minutes. The version before this one waited while the machine as a whole held more than eleven
thousand sockets; when it was reviewed on this machine it had reached 142 of its 300 cases
after 26 minutes.

### The machine

The harness opens tens of thousands of loopback connections, the loopback address has some
sixteen thousand ports, a closed connection holds its port for half a minute, and the machine
is shared with other builds that use the same ports. This is how the machine is kept out of the
verdicts, and how a binary is kept from hiding behind it:

- **Pacing by the harness's own use.** No command starts while the harness's own servers
  accepted more than `--ports` connections (default 6000) in the last thirty seconds. That is
  all it waits for by default. It does not count what other programs hold: an earlier version
  read the machine's sockets from `netstat` and waited while there were more than eleven
  thousand, which on a machine where other programs hold that many all day made every command
  wait a minute for something the harness does not control.
- **After the machine had no port, it asks.** When a run or a setup shows that the address had
  no port ("Can't assign requested address"), the harness takes half its budget for a minute
  and, for half a minute, makes a connection to one of its own servers before each command and
  waits until that works (at most a minute). The result says how long it waited.
- **Only the machine's own evidence sets a run aside.** A run whose output or report says the
  address had no port, or whose binary could not be started, is repeated once after three
  seconds, and left out when it happens again. Nothing else is ever left out.
- **Trouble that shows no sign of the machine is repeated once, and then it is the binary's.**
  No report at all; a scenario in `error` although the harness's servers answer every request;
  a report that counts another number of requests than the two servers received (a request
  lost on the way looks like that). The machine can cause each of these and so can the binary.
  Such a run is repeated once. If the trouble is gone, the repetition is the run, and the
  result counts the repetition against the binary that needed it (an ordering of the
  differential). If it comes again, it is the binary's: the run is judged as it stands, an
  `error` as the outcome it is, a missing report as a violation of `P-stable`, a wrong count
  as a violation of `P-requests`, and the further runs of that case are not repeated for it.
- **A setup that says an environment "did not answer"** is the machine's when nothing of it
  arrived at the servers and the harness cannot make a connection either. It is then done once
  more from nothing, and a case whose setup fails that way twice is judged by nothing. When the
  binary says so twice of servers that could be reached, the project cannot be set up with it,
  and that is an entry of the differential.
- **A server that gets no port asks again** for about half a minute.

The result counts all of it (runs repeated for the machine, runs left out and why, runs
repeated for trouble without its sign and runs judged with such trouble, per binary, setups
repeated) and records the load average at its start and its end. A stability measurement
without those numbers beside it is not one.

## What it is made of

| Path | What it is |
|---|---|
| `lib/dimensions.mjs` | The dimensions of the generator, as data: their values, when each applies, what cannot go together |
| `lib/generate.mjs` | The generator: a seed and a case number give one case (a definition, a relation, a source) |
| `lib/values.mjs` | The forms of identifiers and times |
| `lib/server.mjs` | One environment of a case on the loopback address, and its log of what really happened |
| `lib/faults.mjs` | The faults planted in the candidate's answers: the nine kinds of the evaluation rig, written again here |
| `lib/openapi.mjs`, `lib/sources.mjs` | The project a user would have for each source of scenarios |
| `lib/engine.mjs`, `lib/runner.mjs` | Running a binary the way a user would, collecting what it did, and searching what it printed and wrote |
| `lib/oracles.mjs` | The properties |
| `lib/differential.mjs` | D-worse: the orderings by which one binary is worse than the other, and when a difference counts |
| `lib/harness.mjs` | One case through both binaries, and further when chance could have made the difference |
| `lib/output.mjs` | The grouping, the table, the JSON |
| `run.mjs` | The command |
| `test/` | The harness's own tests, and the stub engine they use |

### A case

A case is a small API **definition** served as two environments in a **relation**, with the
scenarios coming from a **source**. All of it is data, drawn from the seed and the case number
and nothing else, so `--seed S --case N` is the same case on any machine on any day.

The definition has one to three resources (collections and item reads; a nested collection
with two path parameters), list envelopes (bare array, wrapper with one array, with two,
paginated, keyed map), identifiers in eight forms (small and large integers, UUIDs, ULIDs,
prefixed random tokens that may or may not contain a digit, short hexadecimal, slugs, an e-mail
address as key) shared or drawn by each installation, references by identifier (named for the
kind, by role, or not at all; as a member, an object, inside a link, inside a text), a
resource's own identifier repeated in a link or a label, second identifiers, times in the
eight forms the engine reads under time-named and other names in six roles (stored: fixed for
a seeded row, the moment of creation for a created one; stamped at reset; the time of the
request; refreshed on a period, each installation in its own phase; an expiry an hour ahead; the
start of the current period), secrets
under secret-named and innocent names, values an installation computes for itself, random
members with few values, writes (create, PUT, PATCH, DELETE, an action) with the created
identifier echoed in six ways, five styles of "absent" and of "refused", and seven ways of
carrying credentials with three extents of protection and reads that refuse even working
credentials.

The relation is one of: identical copies; the candidate with one planted fault; the candidate
(or both) as a stand-in that answers everything alike; wrong credentials on one side or both.
State is fresh for every run, reset by `state.reset`, or kept.

The source is one of: an OpenAPI description served by the application (found by `parity
init`), the same as a file, recorded cURL commands, a HAR recording, a Postman collection (all
three imported with `parity import`), a request file written by hand, a workflow written by
hand. The recordings are made by really asking a private copy of the baseline what a session
would ask, so they hold what a recording holds: the baseline's identifiers as they were and the
credentials the session carried. The files written by hand are written as JSON, which is YAML.

`dims` names every choice. Case n is made to cover one value of one dimension (dimension
n mod D, value (n div D) mod its number of values) and the rest is drawn, so the first
D times nine cases, which is under 300, hold every value of every dimension whatever the seed.

### What the servers know

The harness judges an engine against what happened, not against what the engine says of
itself. Each environment logs every request it receives (method, address, whether credentials
were carried and whether they were the right ones, the status answered, and whether the answer
had **substance**: a 2xx from the route itself, not a refusal, an error document, an empty
answer or a stand-in), every identifier and every secret it ever issued, and every time a fault
was applied and where.

Seeded rows are the same in every run and follow the dimensions (`identifiers`, `second_id`,
`secret`). What a run creates is drawn anew by each environment in every run, as in an
application whose fixtures are fixed and whose new rows are not: its identifier where the form
is random, its second identifier, its secret and the moment it was stored are each
environment's own, whatever the dimensions say of the seeded rows. This is what lets a
property about identical runs see an outcome that depends on whether a random identifier
happens to contain a digit. A difference in such a row, or in a reference to one, is placed
there (`row=created`) and the result says that it is by construction.

Every answer is logged with the rows it showed, so that a difference between two answers that
show different rows is known for that (`rows=apart`). Where a case plants a fault, the baseline logs
what it held at the leaf the fault is aimed at, and the candidate what it held there before and
after: the same datum (resource, row, member) in both, whatever the envelope and whatever
identifier the row has in each.

### What the runner does

For each case and each binary: set the project up as a user would for the source (`init`, or
`init` and `import`, or files written by hand; then the credentials and the reset added to the
configuration by hand where `init` has no flag for them), then run `compare` in blocks of
identical runs, with every output the command can write:

| Block | What runs | Runs |
|---|---|---|
| `control` | Identical copies, where the case plants a fault: what the same project says without it. It comes first, as a user compares two copies before a candidate with a change | K |
| `default` | The relation of the case: identical copies, the fault, the stand-in, the wrong credentials | K |
| `settle` | Identical copies again, once after each acceptance by name of what a run on identical copies proposed (`parity rules accept`, up to three passes) | up to 3 |
| `rules-control` | Identical copies under the accepted rules, where the case plants a fault. The last `settle` run is its first | R |
| `rules` | The relation of the case under the accepted rules (identical copies, the fault) | R |

A case with a planted fault is therefore also a case on identical copies: its `control` and
`rules-control` blocks are judged by `P-identical` and `P-stable` and compared between the
binaries like any other block on identical copies, and the fault is judged against all of
them. Children get `PATH`, a home of their own, `NO_COLOR` and the variables their credentials
are read from, and nothing else: never `CI`.

The old and the new binary run a case at the same time, each against servers of its own, and
meet the same installations run for run, so a difference between them is theirs or chance's,
and which of the two is the next section but one.

## The properties

Each property has a definition a program can decide, and a verdict per case.

| Property | Definition |
|---|---|
| **P-identical** (absolute) | Every run on identical copies: relation "identical copies", and the runs without the fault of a case that plants one; any state. In no such run, default or with the accepted rules, does a scenario have the outcome `changed`. Read "Reading the result", point 2, before reading its count. |
| **P-stable** (absolute) | State fresh or reset. Over each block of identical runs each scenario has one outcome string (`outcome[:reason_code]`), or alternates only between `inconclusive:nondeterministic` and one other: the rule of `scripts/eval/acceptance.mjs` for criterion H4, counted as there. An `error:...` is an outcome string like any other. A run that does not report a scenario adds nothing to its outcomes (the scenario is listed as "not every run reports", and the differential orders it). A run that left no report is a violation by itself: the rig stops at one. The default is 5 runs where the rig makes 20: `--runs 20` counts as the rig does. With state kept, the same is counted as drift and held against nobody. |
| **P-fault** (absolute) | Relation "planted fault". For a fault the candidate really applied in a run: the scenarios that made the request are those of which a request to the candidate received an altered answer (the method, address and status the server logged for it; a read of an absent item is of the same operation and is not altered). *Detected*: one of them is `changed` and is not `changed` in any run of the block without the fault. *Inconclusive*: none detected, one is neither `unchanged` nor `changed`. *Masked*: one is `changed`, and it is without the fault too. *Concealed*: every one is `unchanged`. A case violates the property when any run conceals. Not judged, and listed with the reason: a fault never applied; a run that was stopped; a fault only the engine's own reads reached; a fault that **made the two answers equal** (the altered value is what the baseline answered for the same datum in that run); a fault that only **changed a value the copies do not share** (the baseline's value differed from the candidate's before the fault too, so the altered answer is one identical copies give as well; a member dropped, set to null or changed in type there is judged, and so is a time moved by three days). |
| **P-pass** (absolute) | Every run, any relation. A run against a stand-in, or in which an environment gave no answer of substance, does not exit 0. |
| **P-secret** (absolute) | Every case with a planted secret. No configured credential and no secret an environment issued under a secret's name appears in anything a command printed or in any file under the project (the user's own recordings excepted) or under the home directory the binary was given. The search is made after every command, of what it printed and of every file it wrote or changed, so a report that a later run writes over was searched before; no file is too large; and a value is found as it is, as the Basic header carries it, percent-encoded, as HTML character references, as backslash escapes, and under any mixture of those. A value that only ever stood under an ordinary name is listed where it is found, not failed: nothing told the engine it is a secret. |
| **P-credentials** (absolute) | *Wrong credentials* (relation "wrong credentials"), in a decidable cell: every run is stopped by the check before the scenarios, the two environments received at most six requests in it (the configured reset aside), and the run names exactly the environments whose credentials are wrong. A cell is decidable when every operation needs the credentials and a refusal is a 401; the others are listed with what happened. *Working credentials* (every other relation): no run is stopped as "credentials rejected". |
| **P-requests** | Every run. (a) The candidate never receives, as a path parameter or as the reference of a create, an identifier that the baseline issued and the candidate never did, unless the source wrote that identifier itself. For identifier forms an engine could make up by itself (small integers, an e-mail address) this is listed, not failed. (b) The candidate never receives a request that is not in the report as some scenario's request, nor a probe of the credential check, nor written in the source (for a description: of one of its operations). (c) The report does not count another number of requests than the two servers received, in a run and again when the run is repeated. |
| **D-worse** | The differential, below. |

### D-worse: the orderings

The new binary is worse than the old one on a case when it stands lower by one of these, best
first. They are stated in `lib/differential.mjs` and nowhere else.

| Where | Ordering |
|---|---|
| Identical copies, per scenario | unchanged on success with an answer of substance from both, then unchanged otherwise, then inconclusive or skipped, then unchanged "on success" where an environment gave no answer of substance, then error, then changed. In every block on identical copies: of a case with a planted fault, the blocks without it; of a case with wrong credentials that does not stop, the scenarios no refusal reached |
| A planted fault, per run with it | detected, then inconclusive, then masked, then concealed |
| A stand-in, per scenario | changed, then inconclusive, then unchanged otherwise, then unchanged on success |
| Wrong credentials on one side, per scenario a refusal reached | the same as against a stand-in: one environment refused what the other answered, and the two answers really differ |
| A stand-in, or a run that compared nothing | a non-zero exit, then exit 0 |
| Identical runs, per scenario | one outcome, then more than one (the rig's rule); of two binaries that both have more than one, the one whose outcome is less often not the usual one |
| Scenarios | reported, then not reported |
| A run | leaves a report, then leaves none |
| A run | sound as it stands, then sound only when repeated (an error, a miscount or no report at first, with no sign of the machine) |
| Wrong credentials | stopped, then not |
| Working credentials | not stopped, then stopped |
| Requests | no violation of a kind at a place, then one |
| Secrets | no disclosure of a kind at a place, then one. Counted as it is seen when the other binary discloses no secret of that class anywhere in the case, or never writes to that place; where both disclose the class and differ in where or how often, by how often, like everything else |
| The project | it can be set up, then not |

Scenarios are matched by identifier. Where the new binary is **better** by the same orderings
is reported apart, so that a trade is seen as one.

"An answer of substance" matters for the first ordering: an engine that calls two equal error
documents "unchanged on success" is not better than one that says what they are.

### Chance

Outcomes differ between identical runs by chance: a clock that ticks between two requests, an
identifier that happens to hold a digit. Two runs of five of one binary differ in what they
show of that. The first version of the harness judged a scenario by its worst run and called
the binary with the unlucky five "worse": main against a copy of itself was worse in three
cases of three hundred, and the command exited 1.

So every ordering is taken as what it is, something that happens in a run or does not (a
scenario stands at a rank or worse; an outcome is not the scenario's usual one; a run exits 0),
with a count per binary: in `a` of OLD's `n` runs, in `b` of NEW's `m`. A difference
**counts** when two equal binaries, whatever the rate at which the thing happens in both,
would show one as large in fewer than one comparison in a thousand (`chance` and `SURE` in
`lib/differential.mjs`: Boschloo's exact test, one-sided, which takes only the number of runs
per binary as given). The level is that strict because a result holds thousands of
comparisons, and main alone has some hundred scenarios that flicker. With five runs each
exactly one thing reaches it: never in one binary and always in the other (two equal binaries
show that in at most one comparison in 1,024). Four runs each cannot reach it. Everything less
is a **suspicion**.

A case with a suspicion that the new binary is worse is **run further**: both binaries, the
blocks those suspicions are in (and what those need beside them), against installations
neither has met, up to `--confirm` more runs (default 30) in three looks of 5, 10 and 15. A
suspicion counts when the further runs so far, *taken alone*, show the same thing beyond
chance: the runs that raised it are not counted twice. The first look is small, and what it
cannot tell gets the second. After that a suspicion gets the third look while the runs still
point its way, and is listed as **seen and not established**, with both sets of counts, when
they stop doing so or when the last look still cannot tell. It does not count. Only what was
suspected is looked for in the further runs: every further comparison is one more for chance
to win. Where the new binary looked better within chance, that is counted in the table as
"not established" and not run further.

What this buys and what it costs:

- One binary against itself is not reported worse for what chance does to it. The bound is per
  comparison, not per result. By simulation of the three looks, a suspicion about something
  that happens alike in both binaries is established by chance about once in 400 when it
  happens in half the runs, once in 540 in three runs of ten, once in 9,700 in one of ten. A
  result of the default size raises some tens of such suspicions.
- A real instability needs the further runs to show, and a small one needs more than there
  are. Against none in the old binary, the new one must show it in all of the first 5 further
  runs, or 8 of the first 15, or 9 of all 30. By simulation, one run in two is established
  nearly always, one in three about seven times in ten, one in five about one time in eight.
  With `--confirm 60` (looks of 10, 20 and 30; 7 of 10, 9 of 30, 9 of 60) one in three is
  established nearly always, one in five about seven times in eight, one in ten about one time
  in seven; the further runs then take about twice as long. The rest stays "seen and not
  established", which is where to look for it.
- With fewer than five runs each nothing can count without further runs, and with
  `--confirm 0` a suspicion stays one.
- What is observed once per case and cannot be repeated counts as it is seen: a project that
  cannot be set up, and a secret of a class the other binary discloses nowhere in the case. A
  secret both disclose, in other places or more often in one, is weighed like the rest: a
  value shown beside a difference shows when the difference does, and main against its own
  copy differed in that. `P-secret` itself is absolute and reports every place.
- The absolute properties are not treated this way. `P-stable` on five runs flags a flicker in
  the binary that showed it and not in the one that did not, about as often as not; where that
  matters, count it with `--runs 20`, as the rig does.

## Reading the result

The table gives, per property, the cases each binary was judged on, the cases it violates the
property in, and the number of violations. Below it the violations are **grouped by where they
happened**: the dimension values of the member a difference is at (`id_form=prefixed
self_ref=file-link`: a prefixed random identifier inside a link), or of the fault, the
stand-in or the credentials when the place is the whole case. A scenario that differs at two
members counts at both. Each group lists its cases, what all of them have in common beyond the
place, one example, and one command that runs exactly one of its cases again.

Groups are kept apart by who violates: the new binary and not the old, both, the old and not
the new, and the new binary in cases where the old one had nothing to judge (the old binary
ran no scenario, or was stopped): those say nothing about new against old.

**A violation is a finding to investigate. It is not automatically a defect of the engine.**
Five things to check before calling it one:

1. **The harness can be wrong.** Run the case again with `--keep`, read the project and the
   report in the scratch directory, and check the claim against them. If the harness is wrong,
   fix it and add the case to its tests.
2. **The two copies are two installations, and most hold some data of their own.** Where each
   installation issues its own identifiers, draws its own second identifier, computes a path
   for itself, issues its own secret or stamps a time from its clock, and in every row a run
   creates, the code of the two copies is the same and their answers differ. Of the 75
   identical-copy cases of the default seed, the two servers answer a session alike in 12 when
   the clock is held, and in 3 no member follows the clock either; neither binary reports a
   change in those. `P-identical` therefore does not count
   "changes invented between two servers that answer alike". It counts scenarios called
   `changed` between two installations of one code, which is what a first user sees between two
   copies of one application; ENGINE_QUALITY.md section 1 allows an unresolved difference to
   be "a change, or inconclusive when the engine can show why it cannot attribute it". The
   result prints "by construction, ..." beside every group at such a place. Beside a group at a
   place where the servers saw the two installations show **different rows** (`rows=apart`) it
   prints "as the servers saw it, ...": the request named an identifier only one of them
   holds (a recording does), or what they were asked before left them with different rows (a
   create that one of them refused). That is not by construction, and whether it is the
   engine's doing is to be found out. Under the table the result says in how many cases every
   place called changed is by construction, in how many the rest are only such rows, and in how
   many some place is neither. The last number is the one to read first: a change where the
   two copies showed the same rows and hold the same data. Which of the places by construction
   the engine must not call a change is the owner's ruling, not the harness's.
3. **A recording names what one environment had.** A recorded or hand-written source holds the
   baseline's identifiers. Where the candidate has others, the request is not the same request
   for it. The groups show this as `route=item` with `identifiers=installation`, and
   `P-requests` lists such identifiers as "sent as the source wrote it".
4. **A planted fault is judged only where it is a difference.** A fault is planted at any
   member, also at one the two copies do not share. There a changed value is one more value
   that differs, and adding a second to a time can make it equal to the baseline's. Both are
   listed as not judged. `planted fault inconclusive` or `masked` at a member marked "by
   construction" mostly restates what the engine says of that member on identical copies: read
   it beside the `control` block of the same case.
5. **"Seen and not established" is not "not there".** See "Chance" above: it is what five
   runs showed and up to thirty further ones could not tell from chance. `--case N --confirm 60`
   looks harder at one case. `--again result.json --runs 20` runs every
   case of a result in which something counted or was violated again from the start.

What the harness does not do: it does not read the engine's sources, it never uses a model, and
it shapes nothing for one application or for the values of the evaluation rig. It measures
synthetic APIs, which are easier than real ones in most respects. A clean result here is the
absence of the regressions it can generate, and no more than that.

## How the harness itself is tested

`node --test tests/differential/test/` runs 57 tests.

- **Every property is shown to trip** (`test/properties.test.mjs`). A stub engine
  (`test/stub-engine.mjs`) does what `parity compare` does in the plainest way and takes flaws
  by name. Each is run through the whole harness (generator, servers, runner, oracle) on a case
  plain enough that the honest stub passes it. The property about that flaw must report it, and
  the honest stub must not be reported: P-identical on a scenario reported changed, also in
  the runs without the fault of a case that plants one; P-stable on an outcome that
  alternates, on one that alternates with `error`, on a run without a report, as drift when
  nothing resets the state, and not on a scenario some runs do not report; P-fault on a planted
  change every scenario that received it calls unchanged, also when a read of an absent item
  of the same operation says inconclusive, "masked" when the scenario reports a change in any
  run without the fault, and not judged when the fault made the two answers equal or changed a
  value the copies do not share; P-pass on exit 0 against each kind of stand-in, with a
  scenario in error beside it, and on a run where every answer was a refusal; P-secret on a
  printed credential, on one in the report of the first run only, under the home directory, in
  a file of nine megabytes, as character references and as backslash escapes; P-credentials on
  wrong credentials that are not stopped, on working ones that are, on the wrong environment
  being named, and a cell it cannot decide is listed; P-requests on the baseline's identifier
  sent to the candidate, on a request nobody wrote and on a report that miscounts.
- **The differential** (the same file): each ordering both ways; a binary that crashes, errors
  or miscounts in every run, or reports half the scenarios, is worse; an error that is gone
  when the run is repeated is counted against the binary that has it; a scenario is compared
  in the runs without the fault and where wrong credentials do not stop the run; one stub
  under two names whose flicker shows in the first five runs of one only is a suspicion, is run
  further and is not established, while the stub that flickers every other run is; a secret
  both binaries disclose, printed besides in one run of many, is weighed the same way, and one
  only the new binary discloses counts as seen; the exact test against values worked out by
  hand.
- **The generator and the servers** (`test/generator.test.mjs`): a case is made again exactly
  from its seed and number; every value of every dimension occurs within the default size;
  no case meets a constraint; identical copies answer alike, and differ only in identifiers
  where each installation has its own; seeded rows are the same in every run and created ones
  are drawn anew, and differ between the copies exactly at the members the harness says each
  environment draws for itself; a difference in a created row, in a reference to one, and
  between two answers that show different rows is placed there; a prefixed
  token may lack a digit and a short hexadecimal one may be all digits; every time form is
  read back; every fault kind alters an answer at the member it is aimed at and nothing when
  switched off; the servers know what the baseline held where the candidate was altered, with
  the clock held at an instant where adding a second makes the two equal; the description
  lists every operation; every source gives a project, a recording holds the session's
  credential and nothing written by hand does.
- **The machine is kept out, and a binary is not let in behind it** (`test/properties.test.mjs`):
  a stub that miscounts in its first run only has that run repeated and the repetition
  judged; one that miscounts every time is judged as it stands; a stub whose `init` says the
  baseline did not answer while the harness cannot connect either has its setup repeated and
  the case judged by nothing, and one that says so of a reachable server cannot set the
  project up; a binary that cannot be started gives no verdict; the pacing waits for the
  harness's own use and, after the machine had no port, until a connection can be made.
- **The command** (`test/run.test.mjs`): exit codes, the group and the command that runs a
  case again, `--again`, one binary for both, `--list`, wrong arguments, the scratch directory
  gone at exit, `CI` never reaching a binary; exit 1 with the entry for a new binary that
  crashes, errors, miscounts or drops scenarios; exit 0 for one binary under two names; and a
  `netstat` that reports twenty thousand waiting sockets is never asked.

A property that cannot be made to trip in these tests says nothing when it is silent on the
real engine. When a property or an ordering is added, its test goes in with it.

## Adding a dimension

1. Add an entry to `DIMENSIONS` in `lib/dimensions.mjs`: its name, its values, optionally
   weights, `when` (a function of the dimensions before it that says whether it applies) and
   `requires` (what must be pinned beside one of its values for it to apply). If some
   combination cannot make a case, add it to `CONSTRAINTS`.
2. Read `dims.<name>` where the definition is built (`build` in `lib/generate.mjs`), and
   serve it in `lib/server.mjs` if it shapes an answer. Give the member or route it shapes the
   tag `<name>=<value>`: that is what failures at that place are grouped by.
3. If the two copies differ there by construction, say so in `BY_CONSTRUCTION`.
4. If it adds a source, write its project in `lib/sources.mjs`.
5. Run `node --test tests/differential/test/`: the tests check that every value is covered
   within the default size, that no generated case meets a constraint, and that a project can
   be made for every case. Then run the harness with `--dims <name>=<value>` and read one case
   with `--keep` before believing what it says about the new dimension.

The draws of the other dimensions do not move when one is added (each has a stream of its
own), but a new constraint, or a `when` that changes, redraws the cases it touches. Case
numbers therefore identify a case only together with the revision of the harness; the JSON
result records the dimensions of every case it ran.

## Adding a property

Write it in `lib/oracles.mjs` as a function of the case and one binary's observation that
returns `{ applies, checked, violations, listed }`, add it to `PROPERTIES` and to `judge`, give
every violation the tags of the place it is at, and add to `test/properties.test.mjs` a flaw of
the stub engine that must trip it and the assertion that the honest stub does not. If the
property orders two binaries, add the ordering to `lib/differential.mjs` (as something that
happens in a run or does not, with its two counts, so that chance is weighed for it like for
the others) and to the table above.
