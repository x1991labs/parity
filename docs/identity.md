---
title: Resource identity
description: How Parity establishes which resource in one environment is which in the other when each environment generated its own identifiers, what it refuses to assume, and how to declare natural keys and explicit mappings.
section: Scenarios
order: 6
---

# Resource identity

Two environments that were set up separately hold the same resources under different identifiers. The administrator is `7c1f…` in one and `e09a…` in the other. Compared value by value, every answer that mentions her differs, and none of those differences says anything about the code.

Parity does not solve this by ignoring identifiers. It establishes, from evidence it can state, which identifier corresponds to which, and then compares **through** that correspondence:

| What is found | Result |
|---|---|
| The two identifiers are an established pair | Equal. Counted, and the pair is listed in the report |
| One of them is established as something else (the candidate's user points at a role that is not the counterpart of the baseline's) | A difference: `refers to a different resource`, naming both |
| Nothing is established about either, and the environments generated their own identifiers | Neither a match nor a change. The scenario is **inconclusive** (`identity_unresolved`) unless something else in it changed |
| Nothing is established, and the environments share identifiers (a restored copy, a common fixture) | A difference, as for any other value |

No model is involved, nothing is decided by position, and no value is treated as equal because of its shape.

## What counts as evidence

Strongest first. Each pair in the report says which of these it rests on.

1. **An explicit mapping** you wrote under `identity.map`.
2. **A natural key** you declared for a resource under `identity.resources`: the members that identify it in every environment, such as an email or a tenant and a slug.
3. **A member that identifies by meaning**, when you declared nothing: `email`, `username`, `login`, `slug`, `handle`, `code`, `sku` or `key`, present on every resource in a list and unique in that list in both environments.
4. **The whole content of the resource**, when exactly one resource in the list has it in each environment. Generated values are set aside for this (other identifiers, timestamps, secrets, the environment's own address), and identifiers that are already paired are compared as their pair. So two policies both called `Default` are told apart by the role each belongs to, once the roles are paired.
5. **An environment variable** of the same name with a different value in each environment (`environments.baseline.variables.tenant` and `environments.candidate.variables.tenant`): each environment's own name for the same thing.

**One object alone does not show that identifiers are generated per environment.** A single object answering a single request, with the same content and a different identifier on each side, is paired only when something stronger (a list, a declared key, a stated mapping) has already shown that the environments have their own identifiers, or you set `identity.environments: independent`. Otherwise an identifier that simply changed in the candidate would be explained away as "the same resource under another name". Where the environments share other identifiers it is reported as a change; where nothing is known it is inconclusive.

A name is content, not a key. `name` and `title` identify a resource only under rule 4, which requires that no other resource in the list has the same content. **Two resources with the same name and nothing else to tell them apart are paired with nothing**, and the report says which they were.

A value that would have to correspond to two different values is a **conflict**: for example a mapping you wrote that the data contradicts. Neither claim is preferred. The identifier is paired with nothing, scenarios that depend on it are inconclusive, and the conflict is in the report.

## Where the evidence comes from

Before any scenario is compared, and after `state` has been prepared, Parity sends read-only requests to both environments and looks at what exists:

- every request declared under `identity.resources`;
- then up to `identity.discover` (60) of the plain `GET` requests your scenarios already make, shortest address first, so lists are read before the things in them.

Only `GET` is ever sent for this. The requests are counted in the run's request total. The map is fixed before the first comparison, so the result of one scenario never depends on which other scenarios ran first.

Resources created *during* a scenario are a different matter and work as before: an identifier a request returns is paired with the one the other environment returned, in [workflows](./workflows.md#extract), in [generated scenarios](./openapi.md#reaching-the-success-path) and in [imported recordings](./importing.md#recorded-identifiers).

## Independent or shared

Whether an unpaired identifier is inconclusive or a change depends on whether the environments generated their own identifiers. Parity decides from what it found and says how it decided:

- **independent** when at least one resource was found under a different identifier in each environment, or when the resources found have no identifier in common;
- **shared** otherwise. Then an identifier that is the same in both is known to be the same resource, and a different identifier in its place is reported as a different resource.

Set it yourself when you know:

```yaml
identity:
  environments: independent   # auto | shared | independent
```

## Declaring it

```yaml
identity:
  resources:
    - name: users
      request: GET /users        # a read-only request that lists them
      items: $.data              # where the list is; found automatically when omitted
      id: id                     # the member holding the identifier; defaults to the first of `fields`
      key: [email]               # the natural key. Several members form one key: [tenant, slug]
  map:
    - name: default workspace
      baseline: "0b0e7c1f-1111-4a6b-9c1d-000000000001"
      candidate: "9f8e7d6c-2222-4a6b-9c1d-00000000000a"
```

| Field | Default | Meaning |
|---|---|---|
| `mode` | `auto` | `off` compares identifiers as plain values and sends no discovery requests |
| `environments` | `auto` | See above |
| `fields` | `[id, _id, uuid]` | Member names that hold a resource's own identifier |
| `resources` | `[]` | Resources with a declared natural key |
| `map` | `[]` | Pairs stated outright |
| `variables` | `true` | Pair environment variables of the same name whose values differ. Variables named like secrets are never paired |
| `discover` | `60` | The most scenario requests read to look for existing resources. `0` reads only the declared `resources` |

**Numbers** are treated as identifiers only when a declared natural key or explicit mapping pairs them, and only in members named as identifiers: `id`, `user_id`, `userId`, `ownerID`, `role_ids`, or one of `fields`. A `quantity` of 1 against 12 is a difference even when product 1 is product 12.

## What follows from a pair

Two more differences exist by construction between resources that each environment created for itself. Both are applied only on the strength of an established pair, both are counted, and both can be seen in the report.

- **Its own record of when.** Inside a resource that is a pair of *different* identifiers, two valid RFC 3339 timestamps that are both in the past are equal: `created_at`, `last_login`. A timestamp in the future, a value that stopped being a timestamp, and any timestamp on a resource that has the same identifier in both environments are compared as usual. This is the `resource_times` entry of [`comparison.normalize`](./comparison-rules.md#what-is-normalised-by-default); remove it to compare them.
- **Order.** A list of paired resources is aligned by identity, so the same resource is compared with itself wherever each side lists it. If the order differs and each side is in the order of a value its environment generated (an identifier, or a creation time), the order is explained and not reported, **when the list has at least four resources**. With two or three, the same order arises by chance too often to tell that from a real change of order, so the scenario is inconclusive and says so. A list in a different order that is *not* explained this way is an `order_changed` difference as before.

## What the report says

```text
  identity: 10 resources paired under a different identifier in each environment, 10 of them applied (such as users[email=ada@example.com], roles[name=Administrator], policies[name=Full access])
  treated as equal: 27 identifiers naming the same resource under each environment's own identifier · 5 timestamps recorded when each environment created its own copy of a resource · 1 list in the order of values each environment generated for itself
```

The JSON report has an `identity` object: `environments` and the `basis` for it; every pair under `mappings`, with its `label`, both values, the `evidence`, the `basis` in words, the request it was `source`d from and how many compared values it was `applied` to; `ambiguous` groups that could not be told apart; `conflicts`; resources found `only_in_baseline` or `only_in_candidate`; and how many scenarios were left unresolved. The Markdown report lists the pairs that were applied in a table.

## What leaves the machine

Which resource is which was worked out from response bodies. The local report shows the evidence in full, because you need it to check the pairing: `users[email=ada@example.com]`.

- A member listed under [`redaction.fields`](./configuration.md#redaction) is never shown as the reason for a pair. The label reads `users[email=[REDACTED]]` and the resource is still paired.
- An [uploaded](./hosted-workspace.md) report, at the default `differences` level and at `outline`, carries how many resources were paired, of what kind and on what kind of evidence. The identifiers themselves, and the emails, names and slugs they were paired on, are not uploaded, and mapping labels inside difference messages are shortened to `users[…]`. Only `--upload-data full` sends them.

## What this does not do

- It does not pair resources that exist only inside individual answers and never in a list or a single object with an identifier member. Declare them.
- It does not look inside lists nested in lists when looking for existing resources.
- A resource paired by a unique `email` whose other members differ is the same resource with those members reported as changed. That is the intent, and it means a wrong natural key produces wrong pairings: declare keys that really are unique.
- Evidence comes from the first page of each list. A key that is unique on the first page and repeated on a later one is not noticed.
- It cannot tell a timestamp your application computes (`trial_ended_at`, in the past) from one it merely recorded. With `resource_times` on, a regression in such a value on a separately created resource is not detected.
- Establishing identity costs up to `identity.discover` extra read-only requests to each environment per run.
