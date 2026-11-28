---
title: Resource identity
description: How Parity establishes which resource in one environment is which in the other when each environment generated its own identifiers, what it refuses to assume, and how to declare natural keys and explicit mappings.
section: Scenarios
order: 7
---

# Resource identity

Two environments that were set up separately hold the same resources under different identifiers. The administrator is `7c1f…` in one and `e09a…` in the other. Compared value by value, every answer that mentions her differs, and none of those differences says anything about the code.

Parity does not solve this by ignoring identifiers, and it does not solve it by guessing which resource is which. It compares identifiers **through a correspondence you declared**, and where none is declared it says that it cannot tell.

| What is found | Result |
|---|---|
| The two identifiers are a declared or stated pair | Equal, as *verified correspondence*. Counted, and the pair is listed in the report |
| One of them is established as something else (the candidate's user points at a role that is not the counterpart of the baseline's) | A difference: `refers to a different resource`, naming both |
| A resource whose declared key has no counterpart in the other environment | Missing or new: a difference |
| Nothing is established about either, and the environments generated their own identifiers | Neither a match nor a change. The scenario is **inconclusive** (`identity_unresolved`) unless something else in it changed |
| Nothing is established, and the environments share identifiers (a restored copy, a common fixture) | A difference, as for any other value |

No model is involved, nothing is decided by position, and **nothing is paired because it looks alike**.

## What establishes a pair

1. **An explicit mapping** you wrote under `identity.map`.
2. **A natural key** you declared for a resource under `identity.resources`, or accepted as a proposed [`natural_key` rule](./rules.md): the members that identify it in every environment, such as an email, or a tenant and a slug. A key may include a reference to another resource (`[name, role]`): it is read through that resource's own pairing.
3. **An environment variable** of the same name with a different value in each environment (`environments.baseline.variables.tenant` and `environments.candidate.variables.tenant`): what you configured as each environment's own value for the same thing.
4. **An identifier created during the scenario**: what the same request returned to each environment, in [workflows](./workflows.md#extract), [generated scenarios](./openapi.md#reaching-the-success-path) and [imported recordings](./importing.md#recorded-identifiers).

That is the whole list. Until 28 November 2026 Parity also paired resources whose contents matched, or that shared a unique `email` or `slug`. It no longer does: matching contents are what two *different* resources also have when one was substituted for the other, and an evaluation found exactly that concealed. What used to be inferred is now **proposed**:

```text
  r-5c2e7a10  users are identified by email  resources listed by `GET /users`  (6 scenarios unresolved)
      evidence   `email` is present on all 4 resources listed in the baseline and all 4 in the candidate, is unique in both, and has the same value for 4 whose identifiers differ.
```

Accept it with `parity rules accept r-5c2e7a10`, or write the same thing under `identity.resources`.

A key that two resources share identifies neither: they are paired with nothing and the report says which they were. A value that would have to correspond to two different values is a **conflict** (a mapping you wrote that a declared key contradicts): neither claim is preferred, the identifier is paired with nothing, and scenarios that depend on it are inconclusive.

Inside a resource whose identifiers differ and are not paired, nothing says the two sides are the same resource. Whatever else differs there is reported as unsettled too, and a list of several such resources is not compared element by element: a difference between two different resources is not a change.

## Where the evidence comes from

Before any scenario is compared, and after `state` has been prepared, Parity sends read-only requests to both environments and looks at what exists:

- every request declared under `identity.resources`;
- then up to `identity.discover` (60) of the plain `GET` requests your scenarios already make, shortest address first, so lists are read before the things in them.

Only `GET` is ever sent for this. The requests are counted in the run's request total. The map is fixed before the first comparison, so the result of one scenario never depends on which other scenarios ran first.

Resources created *during* a scenario are a different matter and work as before: an identifier a request returns is paired with the one the other environment returned, in [workflows](./workflows.md#extract), in [generated scenarios](./openapi.md#reaching-the-success-path) and in [imported recordings](./importing.md#recorded-identifiers).

## Independent or shared

Whether an unpaired identifier is inconclusive or a change depends on whether the environments generated their own identifiers. That is decided **list by list**, from what was read, and then for everything else:

- **A list whose two sides have no identifier in common** holds identifiers each environment generated for itself (sessions, for instance, in an application whose other identifiers are the same everywhere). An unpaired identifier from such a list is unresolved, never a change.
- **A numeric identifier that a list holds on both sides** is in use in both environments. Another number in its place, in a member named as an identifier, is a change.
- For identifiers seen in no list, the environments as a whole are **independent** when at least one declared or stated pair has a different identifier in each environment, or when the resources found have no identifier in common, and **shared** otherwise. In shared environments an identifier that is the same string in both is known to be the same resource, and a different identifier in its place is reported as a different resource.

Set the last one yourself when you know:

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
| `discover` | `60` | The most scenario requests read to see what exists and to propose keys. `0` reads only the declared `resources` |

**Numbers** are treated as identifiers only when a declared natural key or explicit mapping pairs them, and only in members named as identifiers: `id`, `user_id`, `userId`, `ownerID`, `role_ids`, or one of `fields`. A `quantity` of 1 against 12 is a difference even when product 1 is product 12.

## Time and order are not assumed either

Two more differences usually exist between resources that each environment created for itself. Neither is set aside automatically.

- **Its own record of when.** `created_at` on a paired resource differs because each environment created its copy at its own time. It is reported as unsettled, and a [`recorded_time` rule](./rules.md) is proposed for that operation and location. Do not accept it for a time your application computes.
- **Order.** A list of paired resources is aligned by identity, so the same resource is compared with itself wherever each side lists it. If the order differs, that is reported as `order_changed`, and an `unordered` rule is proposed. Whether order is part of your contract is yours to say.

## What the report says

```text
  equivalence: 2 observed equal · 4 on verified correspondence · 0 under approved rules
  verified correspondence: 27 identifiers naming the same resource by a stated mapping or a declared key
  identity: 10 resources paired under a different identifier in each environment, 10 of them applied (such as users[email=ada@example.com], roles[name=Administrator])
```

The JSON report has an `identity` object: `environments` and the `basis` for it; every pair under `mappings`, with its `label`, both values, the `evidence` (`explicit`, `natural_key` or `variable`), the `basis` in words, the request it was `source`d from and how many compared values it was `applied` to; `proposals` for keys that would pair more; `ambiguous` groups that could not be told apart; `conflicts`; resources found `only_in_baseline` or `only_in_candidate`; and how many scenarios were left unresolved. The Markdown report lists the pairs that were applied in a table.

## What leaves the machine

Which resource is which was worked out from response bodies. The local report shows the evidence in full, because you need it to check the pairing: `users[email=ada@example.com]`.

- A member listed under [`redaction.fields`](./configuration.md#redaction) is never shown as the reason for a pair. The label reads `users[email=[REDACTED]]` and the resource is still paired.
- An [uploaded](./hosted-workspace.md) report, at the default `differences` level and at `outline`, carries how many resources were paired, of what kind and on what kind of evidence. The identifiers themselves, and the emails, names and slugs they were paired on, are not uploaded, and mapping labels inside difference messages are shortened to `users[…]`. Only `--upload-data full` sends them.

## What this does not do

- It pairs nothing you did not declare, state or have a scenario create. A first comparison of two independently initialised environments is mostly inconclusive until keys are declared; the proposals say which.
- It does not look inside lists nested in lists when looking for existing resources.
- A resource paired by a declared `email` whose other members differ is the same resource with those members reported as changed. That is the intent, and it means a wrong key produces wrong pairings: declare keys that really are unique and stable. Renaming a resource whose key is its name makes it a missing resource and a new one.
- Evidence comes from the first page of each list. A key that is unique on the first page and repeated on a later one is not noticed.
- Establishing identity costs up to `identity.discover` extra read-only requests to each environment per run.
