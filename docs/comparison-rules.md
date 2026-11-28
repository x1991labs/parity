---
title: Comparison rules
description: Exactly how two responses are compared — status, headers, JSON bodies, arrays, numbers, null versus missing, correlated identifiers — and what each outcome and reason code means.
section: Scenarios
order: 5
---

# Comparison rules

For every compared step Parity has two observed responses, one from each environment, and a set of rules. Comparison is a pure function of those inputs: the same pair of responses under the same rules always produces the same differences, in the same order, with the same wording. No model is involved.

Rules come from [`comparison`](./configuration.md#comparison) in `parity.yaml`, refined per source, per workflow and per step.

## Status

| `status` | Two statuses differ when |
|---|---|
| `exact` (default) | The codes are not equal. |
| `class` | The first digits are not equal (any 2xx equals any 2xx). |
| `ignore` | Never. |

When the status **class** changes and both bodies are JSON, the bodies are reported once, as a whole, instead of field by field — a success document and an error document are two different documents, not one document with many changed fields:

```text
  ✗ POST /orders · `items[0].quantity` below its minimum (0)  openapi · 1ms
      ~ Status changed from 422 Unprocessable Content to 201 Created.
      ~ The response body is a different document (422 Unprocessable Content versus 201 Created);
        compared as a whole because the status class changed.
```

## Headers

No response header is compared unless you list it in `comparison.headers`. Names are case-insensitive; a header sent more than once is compared as its values joined with `, `.

```yaml
comparison:
  headers: [content-type, cache-control]
```

A listed header can be changed, added or removed (`header_changed`, `header_added`, `header_removed`).

## Bodies

How a body is read depends on what was received:

- no bytes → **empty**;
- valid UTF-8 that parses as JSON, when the `Content-Type` mentions `json` or the text starts with `{` or `[` → **JSON**;
- other valid UTF-8 → **text**;
- anything else → **binary**, compared by length and SHA-256.

| `body` | Behaviour |
|---|---|
| `semantic` (default) | JSON is compared structurally under the rules below. Member order and whitespace do not matter. |
| `exact` | The two JSON documents must serialise identically, member order included. |
| `ignore` | Bodies are not compared. |

Text bodies must be equal; the first differing line and column are reported. If the two sides are of different kinds (JSON versus text, a body versus none) that is a difference in itself (`body_format_changed` or `body_changed`).

### Semantic comparison

The two JSON documents are walked together. At each location:

| Baseline and candidate | Result |
|---|---|
| Equal scalars | No difference. |
| Scalars of the same type with different values | `value_changed` |
| A value on one side and `null` on the other | `value_changed` |
| Different types (number versus string, object versus array, …) | `type_changed` |
| Member present on one side only | `field_added` / `field_removed` |
| Member `null` on one side and absent on the other | `null_vs_missing` (see below) |
| Two objects, two arrays | Compared recursively. |

Integers are compared exactly. Other numbers are compared numerically, so `1.0` and `1` are equal.

## Ignore paths

`comparison.ignore` lists JSONPaths that are allowed to differ. An ignored location is skipped together with everything beneath it, whether it changed, was added or was removed.

```yaml
comparison:
  ignore:
    - $.requestId          # one member at the root
    - $..created_at        # this member at any depth
    - $.items[*].etag      # in every element of an array
    - $.meta               # a whole subtree
```

### Supported JSONPath

Parity implements a deliberately small JSONPath dialect, used for ignore rules, tolerances, array rules, redaction paths, `extract` and `assert`:

| Syntax | Selects |
|---|---|
| `$` | The root. A leading `$` is optional: `data.id` means `$.data.id`. |
| `.name` or `['name']` | A member. Use the bracket form for names with dots or spaces. |
| `[0]`, `[-1]` | An array element by index; negative indices count from the end. |
| `[*]` or `.*` | Every element or member. |
| `..name` | A member at any depth. |
| `..*` | Everything beneath. |

Filters (`[?(@.price > 10)]`), slices (`[0:2]`) and unions are **not** supported, and are rejected when the configuration is loaded:

```text
error: jp.yaml: invalid JSONPath `$.items[?(@.x)]`: `[?(@.x)]` is not an index, `*` or a quoted name
```

## Numeric tolerances

`numeric_tolerance` is an absolute tolerance for every number. `tolerances` sets an absolute and/or relative tolerance for specific paths; the first matching rule wins and replaces the global tolerance at that location.

```yaml
comparison:
  numeric_tolerance: 0
  tolerances:
    - path: $..tax
      absolute: 0.005
    - path: $.metrics.p95_ms
      relative: 0.2
```

Two numbers are equal when their difference is within the absolute tolerance, **or** within the relative tolerance multiplied by the larger of their magnitudes. A reported numeric change carries its delta:

```text
      ~ `$.tax` changed from 27.7 to 27.70008403361345 (Δ +0.00008403361345088).
```

When no tolerance is configured and the delta is tiny relative to the values, the message says that it looks like floating-point noise that a tolerance would absorb. Parity does not apply one for you.

## Arrays

| Semantics | How it is chosen | Behaviour |
|---|---|---|
| Ordered | `arrays: ordered` (default) | Elements are compared by position. |
| Unordered | `arrays: unordered`, or an `array_rules` entry with `order: unordered` | Elements are matched by equality regardless of position. |
| Keyed | An `array_rules` entry with `key: <member>` | Elements are matched by the value of that member. |

```yaml
comparison:
  arrays: ordered
  array_rules:
    - path: $.tags
      order: unordered
    - path: $.line_items
      key: sku
```

The first `array_rules` entry whose path matches an array applies to it.

**Ordered arrays are aligned, not just zipped.**

- Same length, same elements, different order → a single `order_changed` difference, with a hint that the array can be compared as unordered if order is not part of the contract.
- Different lengths → the arrays are aligned on their longest common subsequence, so one inserted element is reported as one `element_added` instead of making every later element look changed.

```text
      + Element `$.items[1]` was added
        ({"id":"pay_6bfe93df4c","order_id":"ord_f7a1f55fe3","amount":129,"status":"captu…).
```

**Unordered arrays** pair up elements that are equal under the rules (ignores, tolerances and correlation included). Whatever is left over is compared pairwise, then reported as added or removed.

**Keyed arrays** pair elements whose key values match. An element whose key exists on one side only is added or removed; elements without the key are compared by position among themselves.

Alignment is bounded: for very large arrays (more than 250,000 element pairs) Parity falls back to positional comparison.

## Null versus missing

By default `{"phone": null}` and `{}` are different, and reported as `null_vs_missing`:

```text
      - `$.phone` is null in the baseline but absent from the candidate.
```

Clients in typed languages often treat the two differently, which is why this is not folded into "equal". If your API's contract says they are interchangeable, set:

```yaml
comparison:
  null_vs_missing: equivalent
```

## Identifier correlation

Two environments generate different identifiers for the same thing. In a [workflow](./workflows.md), a value captured with `extract` is recorded as a pair — `order_id` is `ord_1014` in the baseline and `ord_af278cf8fa` in the candidate — and later comparisons treat the two as the same value:

- a string that is exactly the paired value on each side is equal;
- a longer string that becomes equal once the paired values are substituted is equal (`/orders/ord_1014/items` versus `/orders/ord_af278cf8fa/items`); substitution inside longer strings only applies to values of six characters or more;
- paired numbers and booleans are equal when they appear as that exact pair;
- the same applies to compared headers and to the key of a keyed array.

Nothing is suppressed by pattern ("looks like a UUID") or by position. A difference disappears only when the two values are exactly a pair that the workflow extracted. Turn it off for one variable with `correlate: false`.

**Single requests have nothing to correlate.** A scenario generated from OpenAPI is one request; if the response contains a generated ID, it will be reported as changed. Either ignore the field for that source —

```yaml
sources:
  - openapi: ./openapi.yaml
    compare:
      ignore: [$.id]
```

— or cover the operation with a workflow.

## What is normalised by default

One thing: **each environment's own configured address.** An API that links to itself answers differently on every host it runs on, and that difference can be checked exactly against the two URLs you configured. Two strings that differ only by the baseline's address against the candidate's are equal, in a JSON value, a compared header or a text body, and are counted as *verified correspondence*. Anything else in the same string, and a link to a third place, is still compared.

Nothing else is assumed. Clocks a moment apart, secrets each environment issued for itself, creation times, the order of a list and resources that merely look alike are all reported. Where the evidence suggests a difference is not behaviour, a [rule is proposed](./rules.md), scoped to one operation and one location, and applied only after you accept it.

| `normalize` entry | Default | What it treats as equal, everywhere |
|---|---|---|
| `address` | on | Strings that differ only by each environment's own address |
| `clock` | off | Two RFC 3339 timestamps no more than `clock_skew_s` (60 s) apart |
| `secrets` | off | Two values of the same type under a member named as a secret; also the plain-text body of an endpoint whose path ends in such a name |
| `resource_times` | off | Two valid past timestamps inside a resource paired under [identity](./identity.md) with a different identifier in each environment |

Switching one on applies it to every operation, which is a broad decision; an approved rule for the locations that need it is narrower. Either way it is recorded (`comparison.normalize`, `rules`) and every value it decides is counted.

Identifiers that the same request of a scenario returns to each environment are paired, in [workflows](./workflows.md#extract), in [generated scenarios](./openapi.md#reaching-the-success-path) and in [imported recordings](./importing.md#recorded-identifiers). Resources that existed before the run are paired only by a mapping you state or a key you declare: see [resource identity](./identity.md).

## Nondeterminism detection

Some fields differ on every call: timestamps, request IDs, uptime counters. When a scenario comes out changed and it is **read-only** (every request is GET, HEAD, OPTIONS or TRACE), Parity sends the scenario to the baseline again — up to three times — and compares the baseline with itself. A difference at a location that also differs between baseline runs is marked nondeterministic.

Only the same location counts. If a list gains or loses an element between baseline runs, that says nothing about the members of the elements that stayed: a changed `price` inside it is still reported as changed. A location *above* a difference explains it only when the baseline replaced that whole value (an object that is sometimes `null`, for example).

Scenarios that make mutating requests are not replayed by default, because that would write to the baseline twice and to the candidate once. The report says so for each such scenario (`noise_check: not_run_mutating`). Set [`execution.replay_mutating`](./configuration.md#execution) to replay them against both environments. If a replay cannot be completed, the scenario records `noise_check: failed` rather than staying silent.

- If **every** difference in the scenario is nondeterministic, the scenario is **inconclusive** with reason `nondeterministic`, and the message lists the paths to ignore.
- If some differences remain, the scenario is **changed**; the nondeterministic ones stay in the report, marked.
- If differences remain, the **candidate** is then asked once more. A location where the candidate disagrees with its own earlier answer, and the baseline did not, is marked `candidate_varies`. It is still a change — the candidate became unstable there — but the two values shown are one sample of it, and the next run will show others. A read-only scenario costs one extra candidate request for this; a mutating one is checked only when `execution.replay_mutating` is set.
- **A match is checked too.** A read-only scenario whose two answers agreed is asked of the baseline once more. If the baseline's second answer differs from its first, the scenario is **inconclusive**, not unchanged: one agreeing sample of a response that varies is not evidence that behaviour is the same. This costs one extra baseline request per read-only step; `execution.nondeterminism_check: differences` turns it off.
- What this still cannot see: a response that varies slowly (a counter that moves once a minute), or a candidate that varies where the baseline does not and happened to agree this once. Two samples seconds apart show only what changes within seconds.
- When the candidate is seen to vary, the baseline is asked up to four more times before the candidate is held responsible, because an endpoint that answers at random on both sides will have agreed with itself a few times by luck. This lowers the chance of a wrong attribution; it cannot remove it. An endpoint that flips a coin (measured: a 50% failure endpoint was still reported as changed in about 7% of runs) needs an `ignore` rule or an `exclude`.

```text
  ? GET /health · valid request
      Every difference also appears between two runs of the baseline, so it cannot be attributed to
      the candidate. Add ignore rules for: $.uptime_ms.
```

Scenarios that mutate are never replayed, because replaying would change state. For those, add ignore rules yourself. Disable the check with `execution.nondeterminism_check: off`.

## What was decided is counted

Whatever made two different values equivalent is counted and classed in every run:

```text
  equivalence: 41 observed equal · 6 on verified correspondence · 3 under approved rules
  verified correspondence: 1,109 values that differ only by each environment's own address · 14 identifiers issued to each environment by the same request of a scenario
  approved rules: 9 values by 3 rules of the rules file
```

The same counts are in the report (`summary.equivalence`, `summary.normalized`, `rules`, and `normalized` on each step). Three things address normalisation deliberately does **not** do:

- **It does not equate links that differ beyond the address.** `https://staging.example/users/1/orders` against `https://preview.example/users/1/order` is a difference.
- **It does not hide a candidate that points at the baseline.** If both answers contain the *baseline's* address, they are identical strings and so not a difference, but that is exactly what a candidate deployed with the wrong base URL looks like. The run carries a warning naming the first place it happens (`summary.normalized.points_at_baseline` lists them).
- **It does not ignore redirects.** When both sides answer with a redirect, `Location` is compared whether or not you listed it under `headers`: the same path on each environment's own host is equal, anywhere else is a difference.

## "Excluded by rules"

A location is *excluded by rules* when the two sides differ there but no difference is reported because a rule says so: the path is ignored, the numbers are within tolerance, the values are a correlated pair, or `null` and missing are configured as equivalent. The comparison workspace marks these lines with `≈` so you can see what the rules are hiding; they never affect the outcome.

## Outcomes

Every scenario ends in exactly one outcome.

| Outcome | Mark | Meaning | Policy |
|---|---|---|---|
| `unchanged` | | Every compared step matched under the rules. | — |
| `changed` | `✗` | At least one deterministic difference. | `unexpected_changes` |
| `error` | `!` | An environment could not be used. Nothing can be concluded about behaviour. | `environment_errors` |
| `inconclusive` | `?` | The scenario ran but did not test what it was meant to. | `inconclusive` |
| `skipped` | `–` | Not sent. | reported as a warning |

Behavioural change, environment error and inconclusive are deliberately separate: an outage in a test environment is not a regression, and it is not a pass either.

### Reason codes

Scenarios that are not simply unchanged or changed carry a `reason` (text) and a `reason_code` in the report.

| Reason code | Outcome | When |
|---|---|---|
| `baseline_unreachable` | error | The request to the baseline failed (connection, DNS, TLS, protocol) while the candidate answered. |
| `candidate_unreachable` | error | The request to the candidate failed while the baseline answered. |
| `both_unreachable` | error | Both requests failed. |
| `timeout` | error | Every failure was a timeout. |
| `gateway_error` | error | A response had a status listed in `execution.infrastructure_statuses` (502, 503, 504 by default) that the step did not `expect`. |
| `auth_rejected` | inconclusive | **Both** environments answered 401 or 403 and the step did not `expect` it. |
| `rate_limited` | inconclusive | Either environment answered 429 and the step did not `expect` it. |
| `nondeterministic` | inconclusive | Every difference also appears between two runs of the baseline. |
| `rule_needed` | inconclusive | The only differences are of a kind two environments have without any difference in their code (a secret, a clock, a recorded time), and no approved rule says how to compare them. A [rule is proposed](./rules.md) for each. |
| `preflight_rejected` | skipped | An environment rejected the credentials in the [check made before any scenario runs](./configuration.md#execution). |
| `not_the_operation` | inconclusive | Both environments answered with a web page (`text/html`, 2xx) where the description says the operation returns JSON. The address is wrong, usually the [base path](./openapi.md#where-the-requests-are-sent); the operation was not reached. |
| `identity_unresolved` | inconclusive | The only differences are identifiers that differ between environments which generated their own, and nothing establishes whether they name the same resources. See [resource identity](./identity.md). |
| `extraction_failed` | inconclusive | An `extract` found nothing (or `null`) in one of the responses; later steps depend on it. |
| `expectation_unmet` | inconclusive | An `expect` status or an `assert` failed in **both** environments, or a setup step failed. |
| `response_too_large` | inconclusive | A response exceeded `execution.max_response_bytes`. |
| `template_error` | inconclusive | A request could not be built (an undefined variable at run time, a missing `$env` variable). |
| `mutation_blocked` | skipped | The scenario mutates and an environment is not authorised for mutations. |
| `dry_run` | skipped | The run used `--dry-run`. |
| `cancelled` | skipped | The run was cancelled or hit `execution.max_duration_s`. |

A 401 from only one environment is not `auth_rejected`: one version rejecting a request the other accepts is a behavioural difference, and is reported as a status change.

When a difference is found *and* the scenario stopped early, the outcome is `changed` and the reason explains where it stopped.

### Difference kinds

Every difference in a report has a `kind`, a `location` (`status`, `header`, `body` or `assertion`), a `path`, both values and a message.

| Kind | Meaning |
|---|---|
| `status_changed` | The status code differs under the status mode. |
| `header_changed`, `header_added`, `header_removed` | A compared header differs. |
| `value_changed` | Same location, same type, different value (or a value versus `null`). |
| `type_changed` | The JSON type at a location changed. |
| `field_added`, `field_removed` | An object member exists on one side only. |
| `null_vs_missing` | A member is `null` on one side and absent on the other. |
| `element_added`, `element_removed` | An array element exists on one side only. |
| `order_changed` | An ordered array holds the same elements in a different order. |
| `body_format_changed` | The body kinds differ (JSON versus text, …). |
| `body_changed` | Whole-body difference: text, binary, exact mode, or a changed status class. |
| `assertion_diverged` | An `assert` or `expect` holds in one environment and fails in the other. |
