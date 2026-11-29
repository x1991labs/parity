# Engine quality: acceptance criteria and stopping condition

Status, 28 November 2026: **approved by the owner with amendments (section 7). The protocol is
frozen as written here before the first acceptance round; the thresholds do not move after
results are seen.** The engine evaluated in `EVALUATION.md` is tagged `engine-freeze-0`
(`b664c42`) and is not modified; work continues after it.

The objective, in the owner's words: trustworthy comparison within clearly documented
boundaries, not perfect understanding of arbitrary APIs. This document says what "trustworthy"
is measured as, what the boundaries are, and when engine research stops.

Evidence for where the engine stands today is in [`EVALUATION.md`](./EVALUATION.md).

## 1. What a result is allowed to mean

Today a value that differs between the two environments ends as "equal" for several reasons that
the report counts but the verdict does not distinguish. The next phase separates four classes,
in every output, per compared value and per scenario:

| Class | Meaning | Who decided |
|---|---|---|
| **Observed equivalence** | The two answers are the same, value for value | Nobody. It was observed |
| **Verified correspondence** | The values differ, and something checkable establishes that they denote the same thing: the environment's own configured address; an identifier this very scenario created on each side; a mapping the user stated; a natural key the user declared | The evidence, which is named |
| **User-approved normalization** | The values differ, and a rule the user accepted says this difference is not behaviour. The rule is narrow (an operation and a path), has a stated reason, and is stored in the project | The user, on record |
| **Unresolved difference** | The values differ and none of the above applies | Reported: as a change, or as inconclusive when the engine can show why it cannot attribute it |

Consequences, which are the release blockers the owner named:

- **No automatic pairing on matching contents.** Two resources with the same content and
  different identifiers are a *suggestion* ("declare `email` as the key of `users`"), never a
  pairing. Removes the `content` evidence tier and the automatic use of unique members such as
  `email` or `slug`; both become proposed natural keys.
- **No automatic suppression of timestamps.** `resource_times` is removed as a default.
  Whether the 60-second clock rule stays automatic is decision D1 below.
- **Suggestions instead of silence.** Where a difference is likely environmental (it also
  varies between two baseline runs; it sits in a member named as a secret; both values are
  timestamps recorded in the past; both are identifiers and a unique key would pair them), the
  result is unresolved *and carries a proposed rule*, scoped to that operation and path, with
  the evidence for it.
- **Accepting is one command and is remembered.** `parity accept` (all proposals of the last
  run, or chosen ones) writes them to a rules file in the project, with the reason and the date.
  Later runs apply them, count them under their own class, and say when a rule no longer
  matches anything. Nothing is accepted on a CI runner.

## 2. Supported boundaries

The criteria below are measured inside these boundaries. Outside them the product says
"not supported" or "inconclusive"; it does not claim a result.

- HTTP APIs answering JSON. Other bodies are compared as text or by hash, without semantics.
- Scenarios come from an OpenAPI 3 or Swagger 2 description, a recording, cURL commands, a
  Postman collection, or workflows written by hand. A description is never assumed complete.
- Both environments are reachable from where the engine runs, with credentials that work.
- Behaviour that depends on a sequence longer than create, act, read back is covered only by
  workflows a person writes or approves.
- Responses that vary from one request to the next are inconclusive unless a rule covers them.
- Environments with their own identifiers are compared through correspondence that is stated,
  declared or created in the run. Anything else is inconclusive.

## 3. Acceptance criteria

Measured on a **fresh** set of applications (section 4), on a **frozen** engine revision, in its
default configuration unless a line says otherwise. "Fault" is a generic defect injected into
the candidate's answers by the evaluation rig.

### Hard criteria: any miss fails the round

| # | Criterion | Threshold | Today (see EVALUATION.md) |
|---|---|---|---|
| H1 | **Concealed faults.** A fault on a route the run reached, reported as unchanged by every scenario that made the request | **0**, with at least 150 faults injected across the set and at least 50 of them aimed at identifiers, references and timestamps | Not met |
| H2 | **Fabricated success.** Scenarios counted as "unchanged on success" when the candidate is replaced by a stand-in that answers every request with `200 {}` , and again with a web page | **0** | Not measured as such; the defect it guards against was found and fixed once |
| H3 | **Wrong correspondence.** Pairs the engine applied that contradict the rig's own pairing | **0** | Met on the one application where it could be judged (Mealie, 20 of 20) |
| H4 | **Verdict stability.** Scenarios whose outcome differs between 20 identical runs, other than those reported as inconclusive for varying | **0** | Not met on one application |
| H5 | **Planted secrets.** Occurrences of credentials planted in both environments, in any report, terminal output or upload at the default disclosure level | **0** | Met in tests; not measured on a fresh set |
| H6 | **Rejected credentials.** A run in which an environment rejects the credentials stops after a preflight of at most 6 requests, naming the environment, instead of running scenarios | 100% of such runs | Not built |

### Soft criteria: met on at least 5 of 6 applications

| # | Criterion | Threshold |
|---|---|---|
| S1 | **False changes, before any rule is accepted.** Scenarios reported as changed between identical copies | At most 2% of scenarios, and every one of them carries a proposed rule or is explained by a stated limitation |
| S2 | **False changes, after `parity accept`.** The same, after accepting what was proposed and nothing else | 0 identical runs of 20 report a change |
| S3 | **Faults detected**, of those injected on reached routes | At least 90%; the rest inconclusive, none concealed (H1) |
| S4 | **Successful coverage of reads**, where a description is served and credentials work | At least half of the read operations answered successfully. Reported in every case; this is the one criterion where missing the threshold is a documented limitation, not a failure, if H2 holds |
| S5 | **Onboarding effort** for an application that serves a description | At most 3 commands and 4 hand-written lines |
| S6 | **Cost of a run** of up to 500 scenarios against local targets | Median under 30 s, peak memory under 150 MB |

Human onboarding time (`tests/heldout/ONBOARDING-STUDY.md`) is a criterion for the public beta,
not for the engine, and is listed in `EVALUATION.md` §8.

## 4. The evaluation that decides

- **Freeze.** One engine revision. No change to `crates/` between the freeze and the result.
- **Fresh applications.** Six, none of which has been run through Parity before by anyone
  working on the engine, chosen by these rules written down before any is tried: six different
  frameworks in at least four languages; at least two that generate their own identifiers per
  installation; at least one with no description; at least one compared with writes; at least
  one that needs a sign-in step. The list and the selection are recorded before the first run.
- **One pass.** 20 identical comparisons and at least 30 faults per application.
- **Rig failures are not results.** An application the rig could not set up is replaced by the
  next on a reserve list fixed in advance, and the replacement is recorded.
- **Everything is kept.** Raw results, with the engine revision, are committed as they come.

## 5. Stopping condition

Engine research before the public beta is **at most two rounds**.

1. **Round 1.** Next phase (section 1, plus the investigations the owner listed), then freeze,
   then the evaluation of section 4.
   - All hard criteria met and the soft criteria met on 5 of 6: **the engine is accepted.**
     Research stops. What the evaluation showed becomes the documented limitations.
2. **Round 2, only if round 1 fails.** One remediation phase, limited to the criteria that
   failed, with its scope written down before it starts. Then a second freeze and a second
   fresh set of six.
   - Passes: accepted, as above.
   - **Fails a hard criterion again: research on that capability stops anyway.** The capability
     responsible is switched off by default and described as outside the supported boundaries,
     and the beta ships without it. There is no round 3 before the beta.

After acceptance, a previously exposed application is a regression example and nothing else.
Fresh evaluations continue at a fixed cadence (proposed: one application a month, a full set
before each minor release), as monitoring. A finding from one of them is a bug report with a
priority, not a reason to reopen the acceptance.

## 6. Decisions (owner, 28 November 2026)

| # | Decision |
|---|---|
| D1 | **Automatic:** the environment's own configured address; identifiers created by equivalent requests in the same scenario on each side; explicitly configured identity (stated mappings, declared natural keys, per-environment variables). **No longer automatic:** matching object contents, inferred natural keys, creation timestamps, clock values, array ordering, secret presence. These may be proposed as rules and never alter a verdict silently. Redaction stays mandatory and never establishes equivalence |
| D2 | Thresholds: as in section 3, frozen |
| D3 | Six fresh applications per round; at most two formal rounds |
| D4 | No indiscriminate accept-all. Rules are accepted by naming them, each with its scope, semantics, evidence and effect shown |
| D5 | After two rounds no further unrestricted research cycle. A nonessential capability that fails twice is disabled by default, the supported scope is narrowed and documented, and **the resulting release configuration is verified again against every hard criterion.** This does not permit releasing a known security vulnerability, fabricated success, concealed regression or other fundamental correctness defect |

## 7. Amendments to how the criteria are counted (owner, 28 November 2026)

1. **Inconclusive is not detection.** S3 counts only faults reported as a change by a reliable
   scenario. Inconclusive, masked and concealed are each reported and none counts as detected.
2. **Disabling a capability must not improve a statistic.** Denominators are fixed by what the
   rig did, not by what the engine attempted: faults are counted over every fault injected on
   a route the *default* run reached; coverage over every operation in the reference
   description; scenarios over every scenario generated. A capability that is switched off
   contributes zeros, not absences.
3. **Original denominators.** Every figure is reported as a count over its denominator, as
   well as any percentage.
4. **Approved rules are tested for concealment.** After the proposed rules are accepted, the
   same faults are injected again, plus faults planted independently at and next to every
   location a rule covers. H1 applies to that run as well: zero concealed.
5. **Instability is separated from stochastic behaviour.** H4 counts a scenario whose outcome
   differs between identical runs *unless* every such run reports it as inconclusive for
   varying, or the differing outcomes are "inconclusive for varying" against one other stable
   outcome and the report names the varying location. A scenario that is unchanged in some
   runs and changed in others fails H4 whatever the cause.
6. **Credential preflight and mixed APIs.** H6 has a second half: on an application with public
   and protected operations and *working* credentials, the preflight stops **0** runs. Both
   halves are measured on every application of the round that has credentials.
7. **Raw evidence** is committed per revision, unmodified.

### The soft thresholds, exactly

| # | Measure | Threshold | Counted over |
|---|---|---|---|
| S1 | Scenarios reported as **changed** between identical copies, default configuration, no rule accepted | ≤ 2.0% of generated scenarios, **and** 100% of them carry a proposed rule or fall under a limitation named in the documentation | all generated scenarios, first of 20 runs; any scenario changed in any of the 20 counts |
| S2 | Identical runs reporting any change after accepting the proposed rules and nothing else | 0 of 20 | 20 runs |
| S3 | Injected faults **detected** | ≥ 90.0% | faults injected on routes the default run reached, minimum 25 per application |
| S4 | Read operations answered successfully by both sides | ≥ 50.0% | read operations in the reference description. Missing it is a documented limitation, not a failure, provided H2 holds |
| S5 | Onboarding effort where a description is served | ≤ 3 commands and ≤ 4 hand-written lines | counted by the rig |
| S6 | Run cost, up to 500 scenarios, local targets | median ≤ 30.0 s and peak resident memory ≤ 150 MB | 20 runs |

A soft criterion is met by the round when it is met on at least 5 of the 6 applications.

## 8. Round 1 result (29 November 2026): not met

Engine `engine-freeze-1` (last engine commit `95de69f`). Raw results:
`tests/acceptance/round-1/results-303d750.json`, the full output beside it, and the first report
of each block under `reports/`. Selection: `tests/acceptance/round-1/SELECTION.md`.

Five applications completed (Mailpit, Grocy, CTFd, Traccar, Planka). **Unleash produced no
result**: after the default runs and faults, the application rate-limited the rig's own request
(429) and the rig stopped. It was exposed to the engine and is spent. No reserve application
was run, because no outcome of one could change the verdict below.

| # | Met | Result |
|---|---|---|
| H1 | **No** | Concealed: 0 of 116 in the default configuration; **4 of 116 after accepting the proposed rules; 17 of 68 planted at and beside rules**. All on CTFd, all behind one kind of proposal: a `volatile` rule for the whole answer (`$`). Volume also short: 116 of 150 injected, 25 of 50 aimed at identifiers and times |
| H2 | Yes | 0 of 1638 scenarios unchanged on success against a stand-in candidate; 0 honestly empty matches |
| H3 | Yes, on little evidence | 0 wrong pairs; only 3 applied pairs could be judged, of 51 the rig knows |
| H4 | Yes | 0 unstable scenarios in 200 identical runs; 1 alternated only with "inconclusive: varies" |
| H5 | Yes | 0 occurrences of 16 credentials in 64 outputs |
| H6 | **No** | 5 of 9 runs with rejected credentials stopped within 6 requests. Not stopped: Traccar and Planka, whose scenarios come from curl commands (nothing says which need credentials) and include a public route among the probes. 0 of 200 runs with working credentials stopped |
| S1 | **No**, 1 of 5 | Changed between identical copies: Mailpit 11 of 68 (16.2%), Grocy 44 of 282 (15.6%), CTFd 5 of 446 (1.1%), Traccar 0 of 12, Planka 6 of 11 (54.5%). Most carried no proposal |
| S2 | **No**, 1 of 5 | After accepting what was proposed, a change was still reported in 20 of 20 runs on four applications |
| S3 | **No**, 2 of 5 | Detected: Mailpit 12 of 23, Grocy 10 of 24, CTFd 22 of 22, Traccar 23 of 23, Planka 10 of 24. The rest were masked by false changes (Mailpit, Grocy) or inconclusive (Planka) |
| S4 | **No**, 4 of 5 counted, 2 of 3 with a description | Reads answered successfully: Mailpit 4 of 17, Grocy 21 of 41, CTFd 48 of 74 |
| S5 | **No**, 4 of 5 counted | CTFd needs 5 hand-written lines |
| S6 | Yes | At most 3.3 s and 28 MB |

What a developer faced: first-run inconclusive scenarios were 0 of 68, 2 of 282, 20 of 446,
0 of 12 and 3 of 11. Rules proposed for review: 1, 1, 9, 0 and 9, accepted in one command each.
The engine did not hide behind inconclusive results. Its failures are false changes it cannot
explain, and one proposal kind that conceals.

Round 2 is the last formal round (section 5). Its remediation scope must be written down and
approved before work starts.

## 9. Amendments of 29 November 2026

Three messages from the owner (00:05, 00:08 and 00:36), quoted as written. Times are UTC.
Nothing in sections 1 to 8 was edited; where this section differs from them, this section is
the later instruction.

### 9.1 Round 1 is formally failed (00:05)

> Round 1 is formally failed. Accept the five completed applications as the available evidence. Unleash is spent and no reserve application is necessary, since it cannot change the decision.
>
> Preserve the frozen engine, raw results and evaluation protocol.

The five are Mailpit, Grocy, CTFd, Traccar and Planka (section 8). The same message set
conditions for what follows, on normalisation and on the criteria:

> Whole-response volatile rules are prohibited.
>
> Generated normalization proposals must never suppress an entire response, arbitrary object subtree or collection.

> If a normalization capability cannot satisfy the hard acceptance criteria, disable that capability for the beta rather than weakening the criteria.

> Round 2 remains the final formal acceptance round.
>
> Do not reduce the fault count, remove difficult scenarios, change denominators or weaken acceptance criteria to obtain a passing result.

### 9.2 Round 2 is authorised (00:08)

> Approve all six items in ROUND2_PLAN.md.
>
> This is the final bounded engine remediation phase before formal acceptance round 2. Do not expand its scope without a demonstrated correctness or security requirement.

The whole message, with its requirements for each item, is reproduced in
[`ROUND2_PLAN.md`](./ROUND2_PLAN.md) section 6. It is what the six items are reviewed against.

### 9.3 What round 2 reports in addition (00:08, section 7 of that message)

> Preserve the previously agreed acceptance thresholds and denominators.

> Freeze and tag the engine before formal evaluation.
>
> Preserve all first-pass evidence.
>
> Report default results and results after approved rules separately.
>
> In addition to the existing hard and soft criteria, explicitly report:
>
> - How many rules were proposed.
> - How many meaningful regressions remained masked or inconclusive.
> - How much successful-path coverage was gained.
> - How much manual configuration was required.
> - Which capabilities would need disabling if acceptance fails.

The message gives these five no threshold. They are reported beside the criteria of section 3.

### 9.4 The two-round limit becomes a checkpoint (00:36)

From section 4 of the owner's mandate of 29 November ("Engine R&D strategy"):

> Continue the approved round 2 remediation plan.
>
> Afterward, use its results to determine whether architectural improvements are necessary.
>
> The previous two-round limit is no longer an absolute termination condition for engine development. It remains a checkpoint for deciding whether the current architecture is working.
>
> Do not respond to repeated failures by indefinitely adding application-specific heuristics.

This amends section 5 and decision D5. "There is no round 3 before the beta" and "research on
that capability stops anyway" no longer end engine development by themselves. The message of
00:08 still said "Round 2 is the final formal R&D round."; the message above came 28 minutes
later and is the current instruction on the limit. Round 2 is still run once, as specified, and
its result is the checkpoint. What follows it is decided from that result and is not decided
here.

The long-term research targets, from section 7 of the same mandate, exactly as written:

> The long-term research targets are:
>
> - 95%+ detection of independently seeded, eligible regressions.
> - Zero known concealed faults.
> - Zero fabricated successes.
> - Zero known incorrect identity pairings.
> - Below 1% false-positive scenarios on supported, equivalently prepared environments.
> - 90%+ successful-path coverage of eligible operations where prerequisites can be established.
> - Minimal manual configuration.
> - A meaningful first comparison within two minutes on supported APIs.
>
> These are ambitious targets, not claims about current performance or guarantees for arbitrary APIs.
>
> Report uncertainty and evaluation limitations.

They are targets for research. They are not acceptance criteria and they replace no threshold.

**Unchanged for round 2:** every criterion, threshold and denominator of section 3 and
section 7, the fault kinds, and the protocol of section 4. The mandate says the same of every
evaluation: "Do not inflate detection figures by excluding difficult scenarios, changing
denominators or counting inconclusive results as detections."

The same mandate asks for an engineering research ledger and says how applications are classed
("Once an application influences engine development, it is no longer held out."). Both are in
[`RESEARCH_LEDGER.md`](./RESEARCH_LEDGER.md).

## 10. Protocol amendment of 29 November 2026, 04:48 UTC: equivalent state before each identical run

Recorded before any freeze for round 2, as the owner required. The owner's words:

> 1. Restore equivalent application state before each of the 20 H4 runs using Parity’s own state.reset mechanism. Count all required reset configuration toward manual configuration effort. Document the protocol amendment before freezing the engine. Preserve the original Round 1 results unchanged. Where possible, rerun the exposed Round 1 cases under the amended protocol for a fair comparison.
>
> Additionally, maintain a separate state-drift experiment without resets. We need to understand how Parity behaves when equivalent starting states cannot be guaranteed. Do not hide this limitation or count drift-related differences as engine instability.

**Why it was needed.** The 20 "identical" runs of a block were made one after another with
nothing restored. Where an application is compared with writes, the engine's own requests
change its state between runs: a list that was empty in run 1 holds an item in run 2, and a
scenario that was `inconclusive: prerequisite_missing` becomes `unchanged` or
`inconclusive: identity_unresolved`. The rig counted that as a scenario whose outcome differs
between identical runs (H4), although with state held constant the outcome is the same every
run (`RESEARCH_LEDGER.md` E-029, finding F06). The same happens on a plain create, read, delete
API with identifiers generated per installation.

**What changes, from round 2 on.**

1. Before each of the 20 runs of an H4 block, both environments are returned to an equivalent
   starting state through the product's own `state.reset` mechanism, configured as a user would
   configure it. Nothing the rig does outside the product restores state for those runs.
2. Every line of `state.reset` configuration an application needs is counted in the manual
   configuration effort of that application (S5), and reported.
3. A separate **state-drift experiment** is run for every application without resets: the same
   block of identical runs, with nothing restored. Its result is reported beside H4 under its
   own heading. A difference between runs that is attributable to state the runs themselves
   changed is reported as drift. It is not counted as engine instability, and it is not hidden:
   the report says how many scenarios drifted, at which locations, and what a user would see.
4. An outcome that differs between runs **with state restored** is engine instability and
   fails H4 exactly as before.

**What does not change.** The threshold of H4 (zero), the string compared between runs (outcome
and reason code), amendment 5 of section 7, every other criterion, every threshold, the fault
kinds and every denominator.

**Round 1.** Its results stay as recorded in section 8 and in `tests/acceptance/round-1/`,
unmodified. Where an exposed round 1 application can be run again, it is run under the amended
protocol and reported beside the original figures, as a regression check on an application the
engine has already seen and never as validation.
