# Engine quality: acceptance criteria and stopping condition

Status, 28 November 2026: **proposal, awaiting the owner's approval. Nothing in the next phase
starts before it is approved or amended.**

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

## 6. Decisions needed before the next phase starts

| # | Decision | Recommendation |
|---|---|---|
| D1 | Which of today's automatic rules remain automatic | Only the environment's own address, which is verified against the two configured URLs. The 60-second clock rule, secrets compared by presence, creation-time records, content pairing and generated order all become proposals. The first run of a new project will then show more unresolved differences and one command to accept the proposals |
| D2 | Thresholds in section 3 | As written |
| D3 | Two rounds, then stop | As written |
| D4 | Six applications per round | As written. Fewer makes "5 of 6" meaningless; more costs days of rig work per round |
| D5 | Whether a proposed rule may be accepted with `--all` in one step | Yes, with every accepted rule printed. Effortless matters more here than ceremony, because the rule is on record and scoped |
