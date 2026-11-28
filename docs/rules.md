---
title: Proposed and approved rules
description: Parity assumes nothing about differences between two environments. It reports them, proposes a narrowly scoped rule where the evidence suggests the difference is not behaviour, and applies a rule only after a person has accepted it by name.
section: Scenarios
order: 6
---

# Proposed and approved rules

Two environments differ in ways that say nothing about their code: a request identifier that is new every time, a secret each environment issued for itself, two clocks a second apart. Parity does not decide on your behalf that such a difference does not matter. It reports it, says why it may not be behaviour, and **proposes a rule**. Nothing changes until you accept the rule.

## What a result can rest on

Every unchanged scenario says which of these it is (`equivalence` in the report), and every run counts them:

| | Meaning | Who decided |
|---|---|---|
| **Observed** | The two answers are the same, value for value | Nobody |
| **Verified** | Some values differ, and each difference is a correspondence that can be checked: the environment's own configured address; an identifier this scenario created on each side; a mapping you stated; a natural key you declared | The evidence, which the report names |
| **Approved** | Some values differ, and a rule you accepted says those differences are not behaviour | You, on record |

A difference that is none of these is **unresolved**: a change, or, when the evidence says it may well not be one, *unsettled*. An unsettled difference is not counted as a change and never as a match. A scenario whose only differences are unsettled is **inconclusive** (`rule_needed`, `identity_unresolved` or `nondeterministic`).

```text
  ? GET /status
      The two answers differ at $.api_key, $.deployed_at, in a way that two environments differ
      without any difference in their code (a secret, a clock, a recorded time). Nothing on record
      says how to compare those locations, so this is neither a match nor a change. A rule is
      proposed for each: `parity rules`.

  3 rules proposed, none applied. Review: parity rules
    r-41dcf382  secret at `$.api_key` in the answer to `GET /status` (1 scenario)
    r-d73e5716  clock at `$.deployed_at` in the answer to `GET /status` (1 scenario)
    r-9a0c11f2  volatile at `$.uptime_ms` in the answer to `GET /status` (1 scenario)
```

## What is proposed, and on what evidence

| Kind | Proposed when | What the rule still checks | What it could hide |
|---|---|---|---|
| `volatile` | The value also differs between two requests to the baseline alone | Both sides have a value of the same JSON type | A change in a value that is not really generated per request |
| `secret` | The member is named as a secret (`api_key`, `token`, `password`, …) and both sides hold a value of the same type | Both sides have a secret of the same type | A secret that changes format without changing type |
| `clock` | Both values are valid RFC 3339 timestamps no more than a minute apart | Both are valid timestamps no more than 60 s apart | A timestamp that is wrong by less than that |
| `recorded_time` | Both are valid past timestamps on a resource that is [established](./identity.md) to be the same one under a different identifier in each environment | Both are valid timestamps; how far apart is not compared | A wrong, well-formed time. Do not accept it for a time your application computes (an expiry, a schedule) |
| `unordered` | A list holds the same elements on both sides in a different order | The same elements are present; each is still compared | A change of order that clients rely on |
| `natural_key` | The identifiers of listed resources differ, and one member is present on all of them and unique in both environments | Identifiers are compared *through* the pairing; a reference to a different resource is still a difference | Different resources compared with each other, if the key is not really unique or stable |

A rule covers **one operation and one location**. It is not a pattern over the whole API, and a rules file that names several operations in one rule is refused.

Differences for which there is no such evidence get no proposal. A value that is stable in each environment and simply different between them (disk usage, a key derived from an installation secret) is reported as a change. If you know it is not one, write an [`ignore`](./comparison-rules.md) for it yourself.

## Reviewing and deciding

```bash
parity rules                     # in force, proposed by the last run, refused
parity rules show r-d73e5716     # one rule in full
parity rules review              # each proposal in turn: accept, refuse, skip
parity rules accept r-d73e5716 r-41dcf382
parity rules reject r-9a0c11f2   # not proposed again
parity rules remove r-d73e5716   # no longer in force
```

`show` prints everything a decision needs:

```text
  r-d73e5716  proposed, not applied
  scope      `$.deployed_at` in the answer to `GET /status`
  compares   Both sides must have a valid RFC 3339 timestamp here, no more than 60 seconds apart. Anything else is still a difference.
  evidence   Both values are valid timestamps, no more than a minute apart in this run.
  could hide A timestamp that is wrong by less than the allowance will not be reported.
  changes    1 difference in 1 scenario of the last run would no longer be reported; 0 scenarios would have nothing left to report
  example    "2026-11-28T10:00:00Z"  |  "2026-11-28T10:00:20Z"
```

- **Rules are accepted by naming them.** There is no option to accept everything. Several identifiers can be given in one command.
- **Nothing is decided on a CI runner.** With `CI` set, `accept`, `reject`, `remove` and `review` refuse to run. Decide on your own machine and commit the file.
- **A refusal is remembered**, so the same proposal is not made on every run. Refusing settles nothing: the difference stays unsettled.

## Where rules are kept

Accepted and refused rules are written to `parity.rules.yaml` beside `parity.yaml` (change the location with the top-level [`rules`](./configuration.md) key). The file is ordinary YAML in a stable order. Commit it and review changes to it like code: each entry weakens one comparison.

```yaml
version: 1
rules:
- id: r-d73e5716
  kind: clock
  operation: GET /status
  path: $.deployed_at
  seconds: 60
  evidence: Both values are valid timestamps, no more than a minute apart in this run.
  decided: 2026-11-28
```

## What a rule does on later runs

It is applied where it says, and counted every time it decides something:

```text
  equivalence: 41 observed equal · 6 on verified correspondence · 3 under approved rules
  approved rules: 9 values by 3 rules of the rules file
```

The report lists every rule in force under `rules`, with how many values it decided. A rule that decided nothing produces a warning: the operation or the location it names may no longer exist.

A rule is tested against what it must not hide. With `secret` accepted for `$.api_key`, a key that becomes `null`, disappears or changes type is still a change; with `clock` accepted, five minutes apart is still a change; and a difference at a neighbouring location is untouched.

## Switching a normalisation on everywhere

`comparison.normalize` accepts `clock`, `secrets` and `resource_times` as well as `address`. Listing one applies it to every operation and every location, which is a much broader decision than a rule. It is counted under approved rules, with its name. Only `address` is on by default.

## Redaction is separate

Values under members named as secrets are redacted from every report and upload, whatever is compared and whether or not a rule exists. Redaction never makes two values equal: two different secrets are a difference until a `secret` rule or `normalize: [secrets]` says how to compare them.
