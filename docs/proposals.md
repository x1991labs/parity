---
title: Proposed workflows
description: Optional, assisted proposals for stateful workflows the generator cannot infer — what is sent, what comes back, and why nothing runs until you have reviewed it.
section: Scenarios
order: 5
---

# Proposed workflows

Parity generates requests from what an API description states. Some useful tests need a guess about what it *means*: that `order_id` in a payment names an order, that the same `Idempotency-Key` sent twice must not charge twice. `parity propose` makes those guesses for you to review. It is optional, and nothing else in Parity depends on it.

```bash
parity propose
```

```text
  + .parity/proposed/payments-retried-with-the-same-idempotency-key.yaml
      payments retried with the same Idempotency-Key · 5 writing requests · 6 assumptions to check
  + .parity/proposed/order-created-from-existing-resources.yaml
      order created from existing resources · 3 writing requests · 3 assumptions to check

  2 proposed by built-in rules (no model was used)

  These files are proposals. Nothing has been run and no source includes them.
```

## What a proposal is

An ordinary [workflow](./workflows.md) file with a header that says where it came from and what it assumes:

```yaml
# PROPOSED by built-in rules (no model was used). Not reviewed, not run, not part of any comparison.
#
# It makes 5 writing requests. Parity will not send them to an environment that
# is not authorised for mutations.
#
# Assumptions beyond the API description — check each before using this:
#   - A second POST /payments with the same `Idempotency-Key` must not create a second payment.
#     The description names the header and does not say what it does.
#   - `order_id` in the body of POST /payments refers to a resource created by POST /orders (matched by name).
```

To use one, read it, correct it, and move it into a directory your `sources` include. From then on it is a file like any other: the same requests on every run, compared by the engine, judged by your policy.

## What cannot happen

- **Nothing is run.** `propose` sends no request to either environment.
- **Nothing is enabled.** Proposals are written to `.parity/proposed/`, which no source reads. A directory inside a workflow source is refused.
- **Nothing is trusted.** Every proposal is parsed by the real workflow parser. One that uses a method and path that are not in your description or your existing requests, sets a credential header, refers to a variable nothing defines, or has no compared step is rejected and not written, with the reason.
- **Nothing that proposes a workflow sees a result.** A provider is given a description, not a report, and has no part in the verdict. Whether behaviour changed is decided by the comparison and your policy, as always.
- **Mutating requests still need authorisation.** A proposal cannot grant it. See [the mutation guard](./security.md#the-mutation-guard).

## Providers

| `--provider` | What it is | Leaves your machine |
|---|---|---|
| `rules` (default) | Built-in conventions: a body member named `x_id` refers to what `POST /xs` creates; an idempotency header sent twice; a resource read after it is deleted. Each proposal says which convention it applied | Nothing |
| `anthropic` | A language model. Needs `ANTHROPIC_API_KEY` and `--allow-external` | The digest described below |
| `recorded` | An answer saved earlier with `--save-response`, replayed with `--from` | Nothing |

The rule-based provider is deliberately modest. It is there so the feature is useful with no account and no data leaving the machine, and so that everything downstream of a provider can be tested without one.

## What a model provider is sent

`parity propose --show-request` prints it exactly, and sends nothing.

| Sent | Not sent |
|---|---|
| Methods, paths, parameter names and schemas from the API description | Credentials, tokens, environment URLs |
| For requests the project already has (recorded, imported or hand-written): method, path, header **names**, and the **shape** of the body, with every value replaced by its type | The values of those requests; header values |
| With `--report`: the names of operations no scenario exercised successfully | Anything else from a report: no response data, no differences |
| With `--examples`: `example` and `default` values from the description | Those values, unless you pass `--examples` |

Without `--allow-external` the command stops and tells you how much it would send. The provider's own terms govern what it does with what it receives; decide whether your API description may be shared before you allow it.

A description can itself contain something sensitive (an internal host name in a summary, a real value in an enum). Read `--show-request` once before the first external call.

## Options

| Flag | Meaning |
|---|---|
| `--provider rules\|anthropic\|recorded` | Where proposals come from. Default `rules`. |
| `--report <file>` | Give priority to operations this report shows were not exercised successfully. |
| `--show-request` | Print what would be sent, and stop. |
| `--allow-external` | Permit sending the digest to an external provider. |
| `--examples` | Include example and default values from the description. |
| `--model <id>` | The model to ask. |
| `--save-response <file>` / `--from <file>` | Save a provider's answer; replay a saved one. |
| `--dir <dir>` | Where to write proposals. Default `.parity/proposed`. Must not be inside a source. |

When a model provider answers, the command prints the number of tokens used and the cost at the provider's list price.

## Limits

- A proposal is a guess. The list of assumptions is the provider's own account of what it guessed, and a model can leave one out. Read the requests, not only the list.
- The mechanical checks establish that a file is a valid workflow within your description. They do not establish that it is a good test.
- The rule-based provider knows a handful of naming conventions and nothing about your domain.
